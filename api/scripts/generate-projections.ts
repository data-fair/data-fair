// Generates the projections registry from the EPSG database shipped with PROJ, in two files read lazily
// by api/src/projections/registry.ts: api/contract/projections-index.json (codes, titles, aliases, what
// produced them) and api/contract/projections-proj4.json (the proj4 definitions, needed only to convert).
//
// Usage: node api/scripts/generate-projections.ts
// Requires the PROJ command line tools (projinfo, cs2cs) on the PATH.
//
// The registry keeps the non-deprecated EPSG projected and geographic 2D CRSs that proj4js can
// convert to WGS 84 within 5 m of what PROJ does:
// - no grid (+nadgrids other than @null, +geoidgrids): proj4js would need the grid files,
// - an explicit +towgs84, or a datum compatible with WGS 84,
// - a transformation to WGS 84 accurate to 5 m or better (unknown accuracy is refused, except on
//   WGS 84 itself): with +towgs84, the PROJ operation doing the same Helmert, else PROJ's default,
// - a round trip over 5 points of the area of use: PROJ projects them, proj4js projects them back,
//   the difference stays under 5 m.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { writeFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { availableParallelism } from 'node:os'
import proj4 from 'proj4'

const exec = promisify(execFile)

// remote grids must never change the results of a run
const env = { ...process.env, PROJ_NETWORK: 'OFF' }

const maxErrorMeters = 5
const indexPath = path.resolve(import.meta.dirname, '../contract/projections-index.json')
const proj4Path = path.resolve(import.meta.dirname, '../contract/projections-proj4.json')
const aliases: Record<string, string[]> = { 'EPSG:4326': ['OGC:1.3:CRS84'] }

type Bbox = { south_latitude: number, west_longitude: number, north_latitude: number, east_longitude: number }
type Entry = { title: string, proj4: string, aliases?: string[] }
type Result = { code: string, entry?: Entry, dropped?: string }

const run = async (cmd: string, args: string[], input?: string): Promise<string> => {
  if (input === undefined) return (await exec(cmd, args, { maxBuffer: 64 * 1024 * 1024, env })).stdout
  return await new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, env }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout)
    })
    child.stdin?.end(input)
  })
}

// "Rel. 9.4.0, March 1st, 2024" on the first line of cs2cs without arguments
const projVersion = async (): Promise<string> => {
  const out = await new Promise<string>((resolve) => {
    execFile('cs2cs', [], { env }, (_err, stdout, stderr) => resolve(stdout + stderr))
  })
  const match = out.match(/Rel\.\s+([0-9][^\s,]*)/)
  if (!match) throw new Error('PROJ version not found in the output of cs2cs')
  return match[1]
}

const gridExtensions = new Set(['.gsb', '.gtx', '.tif', '.tiff', '.gsa', '.byn', '.ct2', '.los', '.las', '.bin', '.isg', '.gtb'])

// names of the grid files found in the PROJ search paths, to compare two runs
const listGrids = async (): Promise<string[]> => {
  const searchPaths = (await run('projinfo', ['--searchpaths'])).split('\n').filter(Boolean)
  const grids = new Set<string>()
  const walk = (dir: string) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name))
      else if (gridExtensions.has(path.extname(entry.name).toLowerCase())) grids.add(entry.name)
    }
  }
  for (const dir of searchPaths) walk(dir)
  return [...grids].sort()
}

const epsgVersion = async (): Promise<string> => {
  const searchPaths = (await run('projinfo', ['--searchpaths'])).split('\n').filter(Boolean)
  for (const dir of searchPaths) {
    try {
      const db = new DatabaseSync(path.join(dir, 'proj.db'), { readOnly: true })
      const row = db.prepare("SELECT value FROM metadata WHERE key = 'EPSG.VERSION'").get() as { value: string } | undefined
      db.close()
      if (row) return row.value
    } catch {
      // no proj.db in this search path
    }
  }
  throw new Error('EPSG version not found in any proj.db')
}

const listCrs = async (): Promise<{ code: string, title: string }[]> => {
  const out = await run('projinfo', ['--list-crs', 'projected,geodetic', '--authority', 'EPSG'])
  const list: { code: string, title: string }[] = []
  for (const line of out.split('\n')) {
    const match = line.match(/^(EPSG:\d+) "(.*)"$/)
    if (match) list.push({ code: match[1], title: match[2] })
  }
  return list
}

const hasGrid = (proj: string) => /\+geoidgrids=/.test(proj) || /\+nadgrids=(?!@null(\s|$))/.test(proj)

// +towgs84 is explicit; WGS 84 and NAD83 are null shifts (proj4js knows NAD83 as towgs84=0,0,0);
// a bare GRS80 or WGS84 ellipsoid is treated as WGS 84 by proj4js, the round trip checks PROJ agrees;
// 3857's sphere is declared on WGS 84 through +nadgrids=@null.
const isWgs84Compatible = (proj: string) =>
  /\+towgs84=/.test(proj) ||
  /\+datum=(WGS84|NAD83)(\s|$)/.test(proj) ||
  (!/\+datum=/.test(proj) && /\+ellps=(GRS80|WGS84)(\s|$)/.test(proj)) ||
  (/\+a=6378137 \+b=6378137(\s|$)/.test(proj) && /\+nadgrids=@null/.test(proj))

const isNullShift = (proj: string) =>
  /\+datum=WGS84(\s|$)/.test(proj) || (/\+a=6378137 \+b=6378137(\s|$)/.test(proj) && /\+nadgrids=@null/.test(proj))

type Operation = { accuracy?: number, steps: Record<string, string>[] }

const parseAccuracy = (line: string | undefined) => {
  const match = line?.match(/, (\d+(?:\.\d+)?) m, /)
  return match ? Number(match[1]) : undefined
}

// the candidate operations from the CRS to WGS 84, in PROJ's order, with their pipeline steps
const listOperations = async (code: string): Promise<Operation[]> => {
  const out = await run('projinfo', ['-s', code, '-t', 'EPSG:4326', '--spatial-test', 'intersects', '-o', 'PROJ'])
  return out.split(/^Operation No\. \d+:$/m).slice(1).map(block => {
    const [header, pipeline = ''] = block.split(/^PROJ string:$/m)
    const accuracy = parseAccuracy(header.split('\n').find(line => line.trim()))
    const steps = pipeline.replace(/\s+/g, ' ').split('+step').slice(1).map(step => {
      const params: Record<string, string> = {}
      for (const token of step.trim().split(' ')) {
        const [key, ...value] = token.replace(/^\+/, '').split('=')
        if (key) params[key] = value.join('=')
      }
      return params
    })
    return { accuracy, steps }
  })
}

const towgs84Of = (proj: string): number[] | undefined => {
  const match = proj.match(/\+towgs84=([^\s]+)/)
  if (!match) return undefined
  const values = match[1].split(',').map(Number)
  while (values.length < 7) values.push(0)
  return values
}

const close = (a: number, b: number) => Math.abs(a - b) < 1e-4

// the operation that does what proj4js does with +towgs84: a single Helmert (position vector
// convention, as +towgs84) with the same parameters and no grid, or no shift at all for a zero +towgs84
const matchesTowgs84 = (operation: Operation, towgs84: number[]) => {
  if (operation.steps.some(step => 'grids' in step || step.proj === 'molobadekas')) return false
  const helmerts = operation.steps.filter(step => step.proj === 'helmert')
  if (towgs84.every(v => v === 0)) return helmerts.length === 0
  if (helmerts.length !== 1) return false
  const helmert = helmerts[0]
  const sign = helmert.convention === 'coordinate_frame' ? -1 : 1
  const params = ['x', 'y', 'z', 'rx', 'ry', 'rz', 's'].map((key, i) => {
    const value = Number(helmert[key] ?? 0)
    return i >= 3 && i <= 5 ? value * sign : value
  })
  return params.every((value, i) => close(value, towgs84[i]))
}

// accuracy of the operation proj4js reproduces: the one matching +towgs84 when there is one,
// otherwise PROJ's default (first) operation, the round trip then checks proj4js agrees with it
const operationAccuracy = async (code: string, proj: string): Promise<{ accuracy?: number, noMatch?: boolean }> => {
  const operations = await listOperations(code)
  const towgs84 = towgs84Of(proj)
  if (!towgs84) return { accuracy: operations[0]?.accuracy }
  const operation = operations.find(operation => matchesTowgs84(operation, towgs84))
  if (!operation) return { noMatch: true }
  return { accuracy: operation.accuracy }
}

const samplePoints = (bbox: Bbox): [number, number][] => {
  const west = bbox.west_longitude
  let east = bbox.east_longitude
  if (east < west) east += 360 // area crossing the antimeridian
  const lon = (f: number) => { const l = west + (east - west) * f; return l > 180 ? l - 360 : l }
  const lat = (f: number) => bbox.south_latitude + (bbox.north_latitude - bbox.south_latitude) * f
  return [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].map(([fx, fy]) => [lon(fx), lat(fy)])
}

const distanceMeters = ([lon1, lat1]: number[], [lon2, lat2]: number[]) => {
  let dLon = Math.abs(lon1 - lon2)
  if (dLon > 180) dLon = 360 - dLon
  const dx = dLon * 111320 * Math.cos((lat1 + lat2) / 2 * Math.PI / 180)
  const dy = (lat1 - lat2) * 110574
  return Math.sqrt(dx * dx + dy * dy)
}

// PROJ projects the points (WGS 84 -> CRS, in the CRS's axis order), proj4js projects them back
const roundTrip = async (code: string, proj: string, bbox: Bbox, northFirst: boolean): Promise<string | undefined> => {
  const points = samplePoints(bbox)
  const out = await run('cs2cs', ['-f', '%.12f', 'EPSG:4326', code], points.map(([lon, lat]) => `${lat} ${lon}`).join('\n') + '\n')
  const lines = out.split('\n').filter(Boolean)
  let compared = 0
  for (let i = 0; i < points.length; i++) {
    const [a, b] = (lines[i] ?? '').split(/\s+/).map(Number)
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue // outside the projection's domain for PROJ
    const xy = northFirst ? [b, a] : [a, b]
    let back: number[]
    try {
      back = proj4(proj, 'WGS84', xy)
    } catch {
      return 'proj4js'
    }
    if (!back.every(Number.isFinite)) return 'roundtrip'
    if (distanceMeters(back, points[i]) > maxErrorMeters) return 'roundtrip'
    compared++
  }
  if (compared < 3) return 'roundtrip-domain'
  return undefined
}

const processCrs = async ({ code, title }: { code: string, title: string }): Promise<Result> => {
  const json = JSON.parse(await run('projinfo', [code, '-o', 'PROJJSON', '-q']))
  if (!['GeographicCRS', 'ProjectedCRS'].includes(json.type) || json.coordinate_system?.axis?.length !== 2) {
    return { code, dropped: 'not-2d' }
  }
  const bbox: Bbox | undefined = json.bbox ?? json.usages?.[0]?.bbox
  if (!bbox) return { code, dropped: 'no-area' }
  const proj = (await run('projinfo', [code, '-o', 'PROJ', '-q'])).trim()
  if (!proj.startsWith('+')) return { code, dropped: 'no-proj-string' }
  if (hasGrid(proj)) return { code, dropped: 'grid' }
  if (!isWgs84Compatible(proj)) return { code, dropped: 'datum' }
  if (!isNullShift(proj)) {
    const { accuracy, noMatch } = await operationAccuracy(code, proj)
    if (noMatch) return { code, dropped: 'no-matching-helmert' }
    if (accuracy === undefined) return { code, dropped: 'accuracy-unknown' }
    if (accuracy > maxErrorMeters) return { code, dropped: 'accuracy' }
  }
  const northFirst = ['north', 'south'].includes(json.coordinate_system.axis[0].direction)
  const roundTripError = await roundTrip(code, proj, bbox, northFirst)
  if (roundTripError) return { code, dropped: roundTripError }
  const entry: Entry = { title, proj4: proj }
  if (aliases[code]) entry.aliases = aliases[code]
  return { code, entry }
}

const pool = async <T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: size }, worker))
  return results
}

const main = async () => {
  const version = await epsgVersion()
  const proj = await projVersion()
  const grids = await listGrids()
  const list = await listCrs()
  console.log(`PROJ ${proj}, grids: ${grids.join(', ') || 'none'}`)
  console.log(`EPSG ${version}: ${list.length} CRSs listed`)
  let done = 0
  const results = await pool(list, availableParallelism(), async (crs) => {
    let result: Result
    try {
      result = await processCrs(crs)
    } catch {
      result = { code: crs.code, dropped: 'proj-error' }
    }
    if (++done % 500 === 0) console.log(`${done}/${list.length}`)
    return result
  })

  const projections: Record<string, Omit<Entry, 'proj4'>> = {}
  const definitions: Record<string, string> = {}
  const dropped: Record<string, number> = {}
  const sorted = results.sort((a, b) => Number(a.code.split(':')[1]) - Number(b.code.split(':')[1]))
  for (const result of sorted) {
    if (result.entry) {
      const { proj4: definition, ...indexEntry } = result.entry
      projections[result.code] = indexEntry
      definitions[result.code] = definition
    } else dropped[result.dropped!] = (dropped[result.dropped!] ?? 0) + 1
  }
  writeFileSync(indexPath, JSON.stringify({ epsgVersion: version, projVersion: proj, grids, projections }, null, 1) + '\n')
  writeFileSync(proj4Path, JSON.stringify(definitions, null, 1) + '\n')
  console.log(`kept: ${Object.keys(projections).length}`)
  for (const [reason, count] of Object.entries(dropped).sort((a, b) => b[1] - a[1])) console.log(`dropped (${reason}): ${count}`)
  console.log(`written to ${indexPath} and ${proj4Path}`)
}

await main()

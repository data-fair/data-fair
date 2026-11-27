// Generates api/contract/projections-registry.json from the EPSG database shipped with PROJ.
//
// Usage: node api/scripts/generate-projections.ts
// Requires the PROJ command line tools (projinfo, cs2cs) on the PATH.
//
// The registry keeps the non-deprecated EPSG projected and geographic 2D CRSs that proj4js can
// convert to WGS 84 within 5 m of what PROJ does:
// - no grid (+nadgrids other than @null, +geoidgrids): proj4js would need the grid files,
// - an explicit +towgs84, or a datum compatible with WGS 84,
// - a default transformation to WGS 84 accurate to 5 m or better (unknown accuracy is refused,
//   except on WGS 84 itself),
// - a round trip over 5 points of the area of use: PROJ projects them, proj4js projects them back,
//   the difference stays under 5 m.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { availableParallelism } from 'node:os'
import proj4 from 'proj4'

const exec = promisify(execFile)

const maxErrorMeters = 5
const outputPath = path.resolve(import.meta.dirname, '../contract/projections-registry.json')
const aliases: Record<string, string[]> = { 'EPSG:4326': ['OGC:1.3:CRS84'] }

type Bbox = { south_latitude: number, west_longitude: number, north_latitude: number, east_longitude: number }
type Entry = { title: string, proj4: string, aliases?: string[] }
type Result = { code: string, entry?: Entry, dropped?: string }

const run = async (cmd: string, args: string[], input?: string): Promise<string> => {
  if (input === undefined) return (await exec(cmd, args, { maxBuffer: 64 * 1024 * 1024 })).stdout
  return await new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout)
    })
    child.stdin?.end(input)
  })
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

const defaultAccuracy = async (code: string): Promise<number | undefined> => {
  const out = await run('projinfo', ['-s', code, '-t', 'EPSG:4326', '--spatial-test', 'intersects', '--summary'])
  const first = out.split('\n').find(line => line && !line.startsWith('Candidate operations found'))
  const match = first?.match(/, (\d+(?:\.\d+)?) m, /)
  return match ? Number(match[1]) : undefined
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
    const accuracy = await defaultAccuracy(code)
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
  const list = await listCrs()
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

  const projections: Record<string, Entry> = {}
  const dropped: Record<string, number> = {}
  const sorted = results.sort((a, b) => Number(a.code.split(':')[1]) - Number(b.code.split(':')[1]))
  for (const result of sorted) {
    if (result.entry) projections[result.code] = result.entry
    else dropped[result.dropped!] = (dropped[result.dropped!] ?? 0) + 1
  }
  writeFileSync(outputPath, JSON.stringify({ epsgVersion: version, projections }, null, 1) + '\n')
  console.log(`kept: ${Object.keys(projections).length}`)
  for (const [reason, count] of Object.entries(dropped).sort((a, b) => b[1] - a[1])) console.log(`dropped (${reason}): ${count}`)
  console.log(`written to ${outputPath}`)
}

await main()

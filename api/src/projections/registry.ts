// The EPSG projections data-fair can convert to WGS 84 with proj4js.
// The registry is generated from PROJ by api/scripts/generate-projections.ts.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { httpError } from '@data-fair/lib-utils/http-errors.js'

export type Projection = { code: string, title: string }

type IndexFile = {
  epsgVersion: string
  projVersion: string
  grids: string[]
  projections: Record<string, { title: string, aliases?: string[] }>
}

const readContract = (name: string) => JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../contract', name), 'utf8'))

// Both files are read on first use: most processes (a worker indexing a dataset without projection)
// never need them. The index serves lookups and search, the proj4 definitions only conversions.
let index: { epsgVersion: string, byCode: Map<string, Projection>, byAlias: Map<string, Projection> } | undefined
const getIndex = () => {
  if (!index) {
    const file: IndexFile = readContract('projections-index.json')
    const byCode = new Map<string, Projection>()
    const byAlias = new Map<string, Projection>()
    for (const [code, entry] of Object.entries(file.projections)) {
      const projection = { code, title: entry.title }
      byCode.set(code, projection)
      for (const alias of entry.aliases ?? []) byAlias.set(alias, projection)
    }
    index = { epsgVersion: file.epsgVersion, byCode, byAlias }
  }
  return index
}

let definitions: Record<string, string> | undefined

export const getRegistryVersion = (): string => getIndex().epsgVersion

export const getProjection = (code: string): Projection | undefined => getIndex().byCode.get(code)

// the proj4 definition of a registry code, to convert its coordinates to WGS 84
export const getProj4 = (code: string): string | undefined => {
  definitions ??= readContract('projections-proj4.json') as Record<string, string>
  return Object.hasOwn(definitions, code) ? definitions[code] : undefined
}

// URN and URI forms found in GeoJSON "crs" members and OGC services
const normalizeRef = (ref: string): string => {
  const trimmed = ref.trim()
  let match = trimmed.match(/^urn:ogc:def:crs:EPSG:[^:]*:(\d+)$/i)
  if (match) return `EPSG:${match[1]}`
  match = trimmed.match(/^https?:\/\/www\.opengis\.net\/def\/crs\/EPSG\/[^/]+\/(\d+)$/i)
  if (match) return `EPSG:${match[1]}`
  match = trimmed.match(/^urn:ogc:def:crs:OGC:([^:]*):CRS84$/i)
  if (match) return `OGC:${match[1] || '1.3'}:CRS84`
  match = trimmed.match(/^https?:\/\/www\.opengis\.net\/def\/crs\/OGC\/[^/]+\/CRS84$/i)
  if (match) return 'OGC:1.3:CRS84'
  match = trimmed.match(/^epsg:(\d+)$/i)
  if (match) return `EPSG:${match[1]}`
  return trimmed
}

export const findProjection = (ref: string): Projection | undefined => {
  const normalized = normalizeRef(ref)
  const { byCode, byAlias } = getIndex()
  return byCode.get(normalized) ?? byAlias.get(normalized)
}

export const searchProjections = (q: string, size: number): { code: string, title: string }[] => {
  const query = q.trim().toLowerCase()
  const exact: Projection[] = []
  const titleStart: Projection[] = []
  const rest: Projection[] = []
  for (const projection of getIndex().byCode.values()) {
    const code = projection.code.toLowerCase()
    const title = projection.title.toLowerCase()
    if (code === query || code === `epsg:${query}`) exact.push(projection)
    else if (title.startsWith(query)) titleStart.push(projection)
    else if (code.includes(query) || title.includes(query)) rest.push(projection)
  }
  return [...exact, ...titleStart, ...rest].slice(0, size).map(({ code, title }) => ({ code, title }))
}

// the deployment default list is configuration: a code the registry does not know fails the startup
export const assertDefaultProjections = (codes: string[]): void => {
  for (const code of codes) {
    if (!getProjection(code)) throw new Error(`Unknown projection in DEFAULT_PROJECTIONS: ${code}`)
  }
}

// validates a projection written on a dataset and fills its title from the registry
export const assertKnownProjection = (projection: { code?: string, title?: string } | null | undefined): void => {
  if (!projection) return
  if (!projection.code) throw httpError(400, 'A projection must have a code.')
  const known = getProjection(projection.code)
  if (!known) throw httpError(400, `The projection ${projection.code} is not in the EPSG registry.`)
  projection.title = known.title
}

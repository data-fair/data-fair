// The EPSG projections data-fair can convert to WGS 84 with proj4js.
// The registry is generated from PROJ by api/scripts/generate-projections.ts.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { httpError } from '@data-fair/lib-utils/http-errors.js'

export type Projection = { code: string, title: string, proj4: string, aliases?: string[] }

type RegistryFile = {
  epsgVersion: string
  projections: Record<string, { title: string, proj4: string, aliases?: string[] }>
}

const registryFile: RegistryFile = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../contract/projections-registry.json'), 'utf8'))

export const registryVersion: string = registryFile.epsgVersion

const projections: Projection[] = Object.entries(registryFile.projections).map(([code, entry]) => ({ code, ...entry }))
const byCode = new Map<string, Projection>(projections.map(p => [p.code, p]))
const byAlias = new Map<string, Projection>()
for (const projection of projections) {
  for (const alias of projection.aliases ?? []) byAlias.set(alias, projection)
}

export const getProjection = (code: string): Projection | undefined => byCode.get(code)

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
  return byCode.get(normalized) ?? byAlias.get(normalized)
}

export const searchProjections = (q: string, size: number): { code: string, title: string }[] => {
  const query = q.trim().toLowerCase()
  const exact: Projection[] = []
  const titleStart: Projection[] = []
  const rest: Projection[] = []
  for (const projection of projections) {
    const code = projection.code.toLowerCase()
    const title = projection.title.toLowerCase()
    if (code === query || code === `epsg:${query}`) exact.push(projection)
    else if (title.startsWith(query)) titleStart.push(projection)
    else if (code.includes(query) || title.includes(query)) rest.push(projection)
  }
  return [...exact, ...titleStart, ...rest].slice(0, size).map(({ code, title }) => ({ code, title }))
}

// the projections offered by default in the editor, until an organization chooses its own list
export const defaultProjectionCodes: string[] = [
  'EPSG:27572', 'EPSG:2154', 'EPSG:5490', 'EPSG:3857', 'EPSG:4326', 'EPSG:32620',
  'EPSG:3942', 'EPSG:3943', 'EPSG:3944', 'EPSG:3945', 'EPSG:3946', 'EPSG:3947', 'EPSG:3948', 'EPSG:3949', 'EPSG:3950',
  'EPSG:2972', 'EPSG:2975', 'EPSG:4471'
]

export const assertKnownProjection = (projection: { code?: string } | null | undefined): void => {
  if (!projection) return
  if (!projection.code || !getProjection(projection.code)) {
    throw httpError(400, `The projection ${projection.code} is not in the EPSG registry.`)
  }
}

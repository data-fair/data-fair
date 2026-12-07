// Deterministic wide rows (a ~40 column open-data dataset plus a polygon geometry)
// of a target JSON size, and the matching index mapping.

const WORDS = ['donnée', 'commune', 'région', 'budget', 'transport', 'énergie', 'population', 'service', 'public', 'annuel',
  'territoire', 'habitat', 'emploi', 'culture', 'santé', 'école', 'réseau', 'mobilité', 'déchet', 'eau']

const KEYWORD_COLS = 12
const NUMBER_COLS = 10
const DATE_COLS = 6
const TEXT_COLS = 4
const BASE_DATE = Date.UTC(2020, 0, 1)

function mulberry32 (seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function sentence (rand: () => number, length: number) {
  let s = ''
  while (s.length < length) s += WORDS[Math.floor(rand() * WORDS.length)] + ' '
  return s.slice(0, length).trim()
}

function polygon (rand: () => number, points: number) {
  const cx = rand() * 8 - 1
  const cy = 42 + rand() * 8
  const ring: number[][] = []
  for (let k = 0; k < points; k++) {
    const angle = (2 * Math.PI * k) / points
    const r = 0.05 + rand() * 0.02
    ring.push([+(cx + r * Math.cos(angle)).toFixed(6), +(cy + r * Math.sin(angle)).toFixed(6)])
  }
  ring.push(ring[0])
  return JSON.stringify({ type: 'Polygon', coordinates: [ring] })
}

function baseRow (i: number, rand: () => number) {
  const row: Record<string, unknown> = {}
  for (let c = 0; c < KEYWORD_COLS; c++) row[`kw${c}`] = `${WORDS[Math.floor(rand() * WORDS.length)]}-${Math.floor(rand() * 500)}`
  for (let c = 0; c < NUMBER_COLS; c++) row[`num${c}`] = c % 2 ? Math.floor(rand() * 1e6) : +(rand() * 1000).toFixed(3)
  for (let c = 0; c < DATE_COLS; c++) row[`date${c}`] = new Date(BASE_DATE + Math.floor(rand() * 5 * 365) * 86400000).toISOString().slice(0, 10)
  for (let c = 0; c < TEXT_COLS; c++) row[`text${c}`] = sentence(rand, 50 + Math.floor(rand() * 151))
  row._i = i
  row._rand = Math.floor(rand() * 1e9)
  row._updatedAt = new Date(BASE_DATE + i * 1000).toISOString()
  return row
}

const geometryRand = (i: number) => mulberry32(i * 2 + 1)

export function generateRow (i: number, rowBytes: number): Record<string, unknown> {
  const build = (points: number) => {
    const row = baseRow(i, mulberry32(i * 2 + 2))
    row.geometry = polygon(geometryRand(i), points)
    return row
  }
  // size is monotonic in the point count: measure a small polygon, then scale
  const size = (r: Record<string, unknown>) => Buffer.byteLength(JSON.stringify(r))
  const small = build(10)
  const perPoint = (size(build(110)) - size(small)) / 100
  let points = Math.max(4, Math.round(10 + (rowBytes - size(small)) / perPoint))
  let row = build(points)
  // one refinement step to absorb coordinate length variance
  points = Math.max(4, Math.round(points + (rowBytes - size(row)) / perPoint))
  row = build(points)
  return row
}

export function indexName (rowBytes: number): string {
  return `lp-${Math.round(rowBytes / 1000)}k`
}

export function indexMapping (): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  for (let c = 0; c < KEYWORD_COLS; c++) properties[`kw${c}`] = { type: 'keyword' }
  for (let c = 0; c < NUMBER_COLS; c++) properties[`num${c}`] = { type: c % 2 ? 'long' : 'double' }
  for (let c = 0; c < DATE_COLS; c++) properties[`date${c}`] = { type: 'date', format: 'yyyy-MM-dd' }
  for (let c = 0; c < TEXT_COLS; c++) properties[`text${c}`] = { type: 'keyword', fields: { text: { type: 'text' } } }
  properties.geometry = { type: 'keyword', index: false, doc_values: false }
  properties._i = { type: 'long' }
  properties._rand = { type: 'integer' }
  properties._updatedAt = { type: 'date' }
  return { properties }
}

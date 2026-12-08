// Micro-benchmark: the render of a vector tile from a raw Elasticsearch page, as the geojson2pbf worker
// does it for features not prepared at index time (no server, no ES). Stage by stage, with vt-pbf as the
// reference of the encoding stage: the bytes must be the same.
//
// Run from the repo root:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning benchmark/src/micro/tile-render.bench.ts
//
// With a directory as argument, the pages are read from it and not generated: for each page
// <name>.es.json (the raw ES response) and <name>.meta.json ({ xyz: [x, y, z], dataset: { id, finalizedAt, schema } }).

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import GeoJSONVT from 'geojson-vt'
import vtpbf from 'vt-pbf'
import { rawEsBuffer2geojson } from '../../../api/src/datasets/utils/geo-features.ts'
import { encodeTile } from '../../../api/src/datasets/utils/mvt-encode.ts'

type Page = { name: string, raw: Buffer, xyz: number[], dataset: any }

const TOLERANCE = 4 // config.tiles.geojsonvtTolerance
const FULL_DETAIL_ZOOM = 14 // as in the worker

// tile 5/16/11 covers lon 0..11.25, lat 40.98..48.92
const syntheticDataset = (fieldCount: number) => ({
  id: 'micro-bench',
  finalizedAt: '2024-01-01T00:00:00.000Z',
  schema: [{ key: '_id', type: 'string' }, ...Array.from({ length: fieldCount }, (_, f) => ({ key: `field${f}`, type: f % 3 === 2 ? 'number' : 'string' }))]
})
const syntheticSource = (i: number, fieldCount: number) => {
  const _source: Record<string, any> = {}
  // a third of numbers, a third of repeated categories, a third of values specific to the line
  for (let f = 0; f < fieldCount; f++) _source[`field${f}`] = f % 3 === 2 ? i % 1000 : f % 3 === 1 ? `category-${(i * (f + 1)) % 20}` : `value-${i}-${f}`
  return _source
}
const asPage = (name: string, hits: any[], fieldCount: number): Page => ({
  name,
  raw: Buffer.from(JSON.stringify({ took: 1, timed_out: false, hits: { total: { value: hits.length, relation: 'eq' }, max_score: null, hits } })),
  xyz: [16, 11, 5],
  dataset: syntheticDataset(fieldCount)
})
const syntheticPages = (): Page[] => {
  const points = Array.from({ length: 10000 }, (_, i) => ({
    _id: `id-${i}`,
    _score: null,
    _source: { ...syntheticSource(i, 30), _geopoint: `${41.5 + (i % 100) * 0.07},${0.5 + Math.floor(i / 100) * 0.1}` }
  }))
  const polygons = Array.from({ length: 2000 }, (_, i) => {
    const lon = 0.5 + (i % 50) * 0.2
    const lat = 41.5 + Math.floor(i / 50) * 0.15
    const ring = Array.from({ length: 60 }, (_, v) => [lon + 0.08 * Math.cos(v * Math.PI / 30), lat + 0.05 * Math.sin(v * Math.PI / 30)])
    ring.push(ring[0])
    return { _id: `id-${i}`, _score: null, _source: { ...syntheticSource(i, 10), _geoshape: { type: 'Polygon', coordinates: [ring] } } }
  })
  return [asPage('10000 points, 30 fields', points, 30), asPage('2000 polygons of 60 vertices, 10 fields', polygons, 10)]
}

const readPages = (dir: string): Page[] => readdirSync(dir).filter(f => f.endsWith('.es.json')).sort().map(f => {
  const name = f.slice(0, -'.es.json'.length)
  const meta = JSON.parse(readFileSync(path.join(dir, `${name}.meta.json`), 'utf8'))
  return { name, raw: readFileSync(path.join(dir, f)), xyz: meta.xyz, dataset: meta.dataset }
})

const median = (times: number[]) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)]

const RUNS = 15
const pages = process.argv[2] ? readPages(process.argv[2]) : syntheticPages()

for (const page of pages) {
  const [x, y, z] = page.xyz
  const stages = { parse: [] as number[], index: [] as number[], vtpbf: [] as number[], encodeTile: [] as number[] }
  let features = 0
  let bytes = 0
  for (let r = 0; r < RUNS + 3; r++) {
    // the worker owns the bytes it parses: a copy for each run
    const raw = [[new Uint8Array(page.raw)]]
    const t0 = performance.now()
    const { geojson } = rawEsBuffer2geojson(raw, page.dataset)
    const t1 = performance.now()
    const index: any = new GeoJSONVT(geojson, { indexMaxZoom: 0, tolerance: TOLERANCE, maxZoom: z < FULL_DETAIL_ZOOM ? z + 1 : z })
    const rawTile = index.getTileRaw(z, x, y)
    const t2 = performance.now()
    const tile = index.getTile(z, x, y)
    const expected = Buffer.from(vtpbf.fromGeojsonVt(tile ? { results: tile } : {}, { version: 2 }))
    const t4 = performance.now()
    const actual = Buffer.from(encodeTile(rawTile))
    const t5 = performance.now()
    if (!actual.equals(expected)) throw new Error(`${page.name}: encodeTile and vt-pbf give different bytes`)
    features = rawTile?.features.length ?? 0
    bytes = actual.length
    if (r < 3) continue // warmup (JIT)
    stages.parse.push(t1 - t0)
    stages.index.push(t2 - t1)
    stages.vtpbf.push(t4 - t2) // with the materialization of the tile that vt-pbf reads
    stages.encodeTile.push(t5 - t4)
  }
  const parse = median(stages.parse)
  const index = median(stages.index)
  const reference = median(stages.vtpbf)
  const encode = median(stages.encodeTile)
  console.log(`\n--- ${page.name}: tile ${z}/${x}/${y}, ${features} features, ${(page.raw.length / 1e6).toFixed(1)} MB in, ${(bytes / 1e3).toFixed(0)} kB out ---`)
  console.log(`${'parse + features'.padEnd(34)} ${parse.toFixed(1)}ms`)
  console.log(`${'geojson-vt index + tile'.padEnd(34)} ${index.toFixed(1)}ms`)
  console.log(`${'encode, vt-pbf'.padEnd(34)} ${reference.toFixed(1)}ms`)
  console.log(`${'encode, encodeTile'.padEnd(34)} ${encode.toFixed(1)}ms  (×${(reference / encode).toFixed(1)})`)
  console.log(`${'whole render'.padEnd(34)} ${(parse + index + reference).toFixed(1)}ms -> ${(parse + index + encode).toFixed(1)}ms`)
}

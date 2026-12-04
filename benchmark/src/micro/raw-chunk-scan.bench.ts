// Micro-benchmark: the main-thread cost of the raw formats' chunk reading (xlsx/ods, shp, wkt, tiles), per
// 16 MiB chunk of 25 KB rows: collecting the decoded response (readWhole) and scanning it for the chained
// read's stats (the hit splitter counts the hits, the last hit is parsed for its sort).
//
// Run from the repo root:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning benchmark/src/micro/raw-chunk-scan.bench.ts

import { Readable } from 'node:stream'
import { createHitSplitter } from '../../../api/src/datasets/es/hits-splitter.ts'
import { readWhole } from '../../../api/src/datasets/es/chunked-source.ts'

const ROW_BYTES = 25 * 1024
const rows = Math.floor(16 * 1024 * 1024 / ROW_BYTES)
const text = (n: number) => 'lorem ipsum dolor sit amet, "quoted" \\ consectetur '.repeat(Math.ceil(n / 52)).slice(0, n)
const response = Buffer.from(JSON.stringify({
  took: 3,
  timed_out: false,
  hits: {
    total: { value: 20000, relation: 'eq' },
    hits: Array.from({ length: rows }, (_, i) => ({
      _index: 'dataset-bench-1',
      _id: `id-${i}`,
      _score: null,
      sort: [i],
      _source: Object.fromEntries(Array.from({ length: 20 }, (_, f) => [`field${f}`, text(ROW_BYTES / 20)]))
    }))
  }
}))

const scan = (buf: Buffer) => {
  let n = 0
  let last: Buffer | undefined
  const splitter = createHitSplitter(hit => { n++; last = hit })
  splitter.write(buf)
  splitter.end()
  return { n, sort: last && JSON.parse(last.toString()).sort }
}
const collect = async (buf: Buffer) => readWhole(Readable.from((function * () { for (let i = 0; i < buf.length; i += 65536) yield buf.subarray(i, i + 65536) })()))
const parse = (buf: Buffer) => JSON.parse(buf.toString()).hits.hits.length

const time = async (fn: () => unknown) => {
  await fn()
  const ts: number[] = []
  for (let r = 0; r < 9; r++) { const t0 = performance.now(); await fn(); ts.push(performance.now() - t0) }
  return ts.sort((a, b) => a - b)[4]
}

console.log(`chunk: ${(response.length / 1024 / 1024).toFixed(1)} MiB, ${rows} hits of ${ROW_BYTES / 1024} KB`)
console.log(`readWhole (64 KB parts → one buffer): ${(await time(() => collect(response))).toFixed(1)} ms`)
console.log(`splitter scan + last hit's sort:      ${(await time(() => scan(response))).toFixed(1)} ms`)
console.log(`for scale, JSON.parse of the chunk:   ${(await time(() => parse(response))).toFixed(1)} ms`)

// Micro-benchmark: the render workers' parse of a large page (parseRawEsResponses), one raw response
// for the whole page against the same hits in 16 MiB chunks, 25 KB rows, 10,000 rows (about 250 MB).
//
// Run from the repo root:
//   node --expose-gc --experimental-strip-types --disable-warning=ExperimentalWarning benchmark/src/micro/raw-chunks-parse.bench.ts

import { PerformanceObserver } from 'node:perf_hooks'
import { parseRawEsResponses } from '../../../api/src/datasets/utils/geo-features.ts'

const ROW_BYTES = 25 * 1024
const ROWS = 10000
const PER_CHUNK = Math.floor(16 * 1024 * 1024 / ROW_BYTES)
const text = (n: number) => 'lorem ipsum dolor sit amet, "quoted" \\ consectetur '.repeat(Math.ceil(n / 52)).slice(0, n)
const hit = (i: number) => ({
  _index: 'dataset-bench-1',
  _id: `id-${i}`,
  _score: null,
  sort: [i],
  _source: Object.fromEntries(Array.from({ length: 20 }, (_, f) => [`field${f}`, `${i}-${text(ROW_BYTES / 20)}`]))
})
const response = (from: number, to: number) => {
  const hits = []
  for (let i = from; i < to; i++) hits.push(hit(i))
  const buf = Buffer.from(JSON.stringify({ took: 3, timed_out: false, hits: { total: { value: ROWS, relation: 'eq' }, hits } }))
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

const whole = [response(0, ROWS)]
const chunks: Uint8Array[] = []
for (let i = 0; i < ROWS; i += PER_CHUNK) chunks.push(response(i, Math.min(ROWS, i + PER_CHUNK)))

let gcMs = 0
new PerformanceObserver(list => { for (const e of list.getEntries()) gcMs += e.duration }).observe({ entryTypes: ['gc'] })

const run = (label: string, responses: Uint8Array[]) => {
  const raw = responses.map(r => [r]) // each response in one part
  const times: number[] = []; const gcs: number[] = []
  for (let r = 0; r < 6; r++) {
    (globalThis as any).gc()
    gcMs = 0
    const t0 = performance.now()
    const res = parseRawEsResponses(raw)
    // hold the page while the sheet would be built: a full GC with the page alive
    ;(globalThis as any).gc()
    times.push(performance.now() - t0); gcs.push(gcMs)
    if (res.hits.hits.length !== ROWS) throw new Error('wrong count')
  }
  const med = (xs: number[]) => xs.slice(1).sort((a, b) => a - b)[2]
  console.log(`${label.padEnd(26)} parse+gc ${med(times).toFixed(0).padStart(5)} ms  of which gc ${med(gcs).toFixed(0).padStart(5)} ms`)
}

console.log(`page ${(whole[0].byteLength / 1024 / 1024).toFixed(0)} MiB, ${chunks.length} chunks`)
run('one response', whole)
run(`${chunks.length} chunks`, chunks)
run('one response', whole)
run(`${chunks.length} chunks`, chunks)

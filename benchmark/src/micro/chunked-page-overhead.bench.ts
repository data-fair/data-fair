// Micro-benchmark: the fixed cost a /lines page pays for the bounded reads, in isolation (no server, no
// ES): one in-memory ES response read as the base did (streamToSource, one request) against the same
// response read through the chunked path (createChunkedSource: page deadline with AbortSignal.any and a
// timer, the async generator chain, the first-chunk estimate) with its page budget (admit, add, release
// on the response's close). Pages that fit one chunk, so both arms do one "request".
//
// Run from the repo root (read-budget.ts loads the config):
//   NODE_CONFIG_DIR=api/config NODE_ENV=benchmark node --expose-gc --experimental-strip-types \
//     --disable-warning=ExperimentalWarning benchmark/src/micro/chunked-page-overhead.bench.ts

import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { streamToSource } from '../../../api/src/datasets/es/hits-stream.ts'
import { createChunkedSource, type OpenChunk } from '../../../api/src/datasets/es/chunked-source.ts'
import { estimateHitBytes, firstChunkRows } from '../../../api/src/datasets/es/chunk-plan.ts'
import { ReadBudget } from '../../../api/src/datasets/es/read-budget.ts'

const CHUNK_BYTES = 16 * 1024 * 1024
const KEYS = ['_id', '_i', '_rand', 'name', 'code', 'city', 'value', 'date']

const response = (rows: number) => Buffer.from(JSON.stringify({
  took: 3,
  timed_out: false,
  _shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
  hits: {
    total: { value: 100000, relation: 'eq' },
    max_score: null,
    hits: Array.from({ length: rows }, (_, i) => ({
      _index: 'dataset-bench-1',
      _id: `id-${i}`,
      _score: null,
      sort: [i],
      _source: { _id: `id-${i}`, _i: i, _rand: 12345, name: `name ${i}`, code: `C${i}`, city: 'Vannes', value: i * 1.5, date: '2026-12-04' }
    }))
  }
}))

const drain = async (src: { hits: AsyncIterable<any[]>, tail: () => Promise<any> }) => {
  let n = 0
  for await (const bulk of src.hits) n += bulk.length
  await src.tail()
  return n
}

const base = async (buf: Buffer) => drain(streamToSource(Readable.from([buf])))

const budget = new ReadBudget(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
const mapError = async (err: unknown): Promise<never> => { throw err }
const branch = async (buf: Buffer, rows: number) => {
  const res = new EventEmitter() // the express response: the page leaves the budget on its close
  const request = new AbortController() // the request's abort context, one per http request
  const page = budget.page(() => {})
  res.once('close', page.release)
  page.admit()
  const esQuery = { size: rows, from: 0, sort: ['_i'], _source: KEYS, track_total_hits: true }
  const hitBytes = estimateHitBytes(40 * 1000 * 1000, 1000 * 1000, esQuery._source)
  const open: OpenChunk = async () => Readable.from([buf])
  const src = await createChunkedSource(open, esQuery, {
    chunkBytes: CHUNK_BYTES,
    firstRows: firstChunkRows(rows, CHUNK_BYTES, hitBytes),
    timeoutMs: 45000,
    signal: request.signal,
    mapError,
    onChunk: page.add,
    onDone: () => {},
    timed: fn => fn()
  })
  const n = await drain(src)
  res.emit('close')
  return n
}

const clockOnly = async () => {
  const request = new AbortController()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 45000)
  const signal = AbortSignal.any([controller.signal, request.signal])
  clearTimeout(timer)
  return signal.aborted ? 0 : 1
}

const time = async (iterations: number, fn: () => Promise<number>) => {
  const t0 = process.hrtime.bigint()
  for (let i = 0; i < iterations; i++) await fn()
  return Number(process.hrtime.bigint() - t0) / iterations / 1000 // µs per page
}

const median = (xs: number[]) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const heapMb = () => { (globalThis as any).gc?.(); return process.memoryUsage().heapUsed / 1024 / 1024 }

for (const rows of [20, 1000, 10000]) {
  const buf = response(rows)
  const iterations = rows === 20 ? 20000 : rows === 1000 ? 1000 : 100
  // warmup both arms, then interleaved rounds so drift hits both alike
  await time(iterations, () => base(buf)); await time(iterations, () => branch(buf, rows))
  const b: number[] = []; const c: number[] = []
  for (let r = 0; r < 7; r++) {
    b.push(await time(iterations, () => base(buf)))
    c.push(await time(iterations, () => branch(buf, rows)))
  }
  const mb = median(b); const mc = median(c)
  console.log(`size=${String(rows).padEnd(6)} ${(buf.length / 1024).toFixed(0).padStart(5)} KB  base ${mb.toFixed(1).padStart(8)} µs  chunked ${mc.toFixed(1).padStart(8)} µs  Δ ${(mc - mb).toFixed(1).padStart(6)} µs (${((mc / mb - 1) * 100).toFixed(1)} %)`)
}

const clock: number[] = []
for (let r = 0; r < 7; r++) clock.push(await time(50000, clockOnly))
console.log(`page clock alone (AbortController, timer, AbortSignal.any): ${median(clock).toFixed(2)} µs`)

// leak check: the chunked path over many pages must not grow the heap
const buf20 = response(20)
const before = heapMb()
for (let i = 0; i < 100000; i++) await branch(buf20, 20)
const after = heapMb()
console.log(`heap after 100k chunked pages: ${before.toFixed(1)} → ${after.toFixed(1)} MB, budget held ${budget.held}`)

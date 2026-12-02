import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diffMetrics, e2eOutcome, kEstimates, modelConnections, parseMetrics } from './e2e.ts'
import type { E2ePage } from './e2e.ts'

const MB = 1024 ** 2
const ok: E2ePage = { status: 200, bytes: 250e6, ms: 3000 }
const t504: E2ePage = { status: 504, bytes: 100, ms: 45000 }
const r429: E2ePage = { status: 429, bytes: 100, ms: 5 }
const s503: E2ePage = { status: 503, bytes: 100, ms: 5 }

test('the model gives 19 connections for one process on the benchmark cluster (18 in decimal units)', () => {
  assert.equal(modelConnections({ coordHeapBytes: 1024 ** 3, budgetShare: 0.6, k: 2, chunkBytes: 16 * MB, processes: 1 }), 19)
})

test('k from the breaker and the heap', () => {
  assert.deepEqual(kEstimates({ requestBreakerPeak: 320 * MB, heapBase: 200 * MB, heapPeak: 840 * MB, runningPeak: 10, chunkBytes: 16 * MB }), { breaker: 2, heap: 4 })
})

test('outcome precedence', () => {
  assert.equal(e2eOutcome([ok], false, true), 'ok')
  assert.equal(e2eOutcome([ok, t504], false, true), 'timeouts')
  assert.equal(e2eOutcome([ok, t504, r429], false, true), 'refusals')
  assert.equal(e2eOutcome([ok, { status: 0, bytes: 0, ms: 5, error: 'ECONNRESET' }], false, true), 'errors')
  assert.equal(e2eOutcome([ok, { status: 500, bytes: 10, ms: 5 }, r429], false, true), 'errors')
  assert.equal(e2eOutcome([ok, t504, s503], false, true), 'shed')
  assert.equal(e2eOutcome([ok, r429, s503], false, true), 'refusals')
  assert.equal(e2eOutcome([ok], false, false), 'df-oom')
  assert.equal(e2eOutcome([ok], true, false), 'OOM')
})

const fixture = `# HELP df_es_pool_peak peak
# TYPE df_es_pool_peak gauge
df_es_pool_peak{node="http://localhost:29271/",state="running"} 12
df_es_pool_peak{node="http://localhost:29271/",state="queued"} 0
df_es_pool_peak{node="http://other:9200/",state="running"} 3
df_es_pool_peak{node="http://other:9200/",state="queued"} 5
# TYPE df_es_errors_total counter
df_es_errors_total{status="504"} 3
df_es_errors_total{status="other"} 1
# TYPE df_lines_chunks histogram
df_lines_chunks_bucket{le="1"} 1
df_lines_chunks_bucket{le="+Inf"} 4
df_lines_chunks_sum 40
df_lines_chunks_count 4
df_read_bytes_held 1048576
df_read_bytes_refused_total{reason="budget"} 2
df_read_bytes_refused_total{reason="page"} 1
process_cpu_seconds_total 12.5
nodejs_eventloop_lag_p99_seconds 0.042
`

test('parseMetrics reads the pool peaks, errors, chunks, bytes, CPU and event-loop lag', () => {
  assert.deepEqual(parseMetrics(fixture), {
    poolPeak: { 'http://localhost:29271/': { running: 12, queued: 0 }, 'http://other:9200/': { running: 3, queued: 5 } },
    errors: { 504: 3, other: 1 },
    chunksSum: 40,
    chunksCount: 4,
    bytesHeld: 1048576,
    bytesRefused: 3,
    cpuSeconds: 12.5,
    eventLoopLagP99: 0.042
  })
})

test('parseMetrics reads a process without the df_ families as zeros (the base commit)', () => {
  const m = parseMetrics('process_cpu_seconds_total 3\nnodejs_eventloop_lag_p99_seconds 0.01\n')
  assert.deepEqual(m, { poolPeak: {}, errors: {}, chunksSum: 0, chunksCount: 0, bytesHeld: 0, bytesRefused: 0, cpuSeconds: 3, eventLoopLagP99: 0.01 })
})

test('diffMetrics subtracts the counters and keeps the pool peak and gauges of after', () => {
  const before = parseMetrics('df_es_errors_total{status="504"} 1\ndf_lines_chunks_sum 10\ndf_lines_chunks_count 2\nprocess_cpu_seconds_total 2\ndf_read_bytes_refused_total{reason="budget"} 1\n')
  const after = parseMetrics(fixture)
  assert.deepEqual(diffMetrics(before, after), { ...after, errors: { 504: 2, other: 1 }, chunksSum: 30, chunksCount: 2, cpuSeconds: 10.5, bytesRefused: 2 })
})

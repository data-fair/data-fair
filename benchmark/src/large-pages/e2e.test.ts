import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { diffMetrics, e2eDatasetId, e2eOutcome, e2eRunRecord, e2eSchema, fetchE2ePage, kEstimates, modelConnections, parseMetrics, processAlive, stripInternal } from './e2e.ts'
import type { E2ePage } from './e2e.ts'
import { generateRow } from './rows.ts'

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
  // the data node dead: its own outcome, never a data-fair death
  assert.equal(e2eOutcome([{ status: 500, bytes: 10, ms: 5 }], false, true, true), 'data-node')
  assert.equal(e2eOutcome([ok], true, true, true), 'OOM')
})

test('processAlive: any HTTP answer is a live process, a refused connection is not', async () => {
  const server = createServer((req, res) => { res.statusCode = 500; res.end('es down') })
  await new Promise<void>(resolve => server.listen(0, resolve))
  const base = `http://localhost:${(server.address() as AddressInfo).port}`
  assert.equal(await processAlive(base), true)
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  assert.equal(await processAlive(base), false)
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

test('e2eSchema has the 33 columns of a row, one geometry, no internal key', () => {
  const schema = e2eSchema(25000)
  assert.equal(schema.length, 33)
  assert.equal(schema.filter(p => p['x-refersTo'] === 'https://purl.org/geojson/vocab#geometry').length, 1)
  assert.equal(schema.filter(p => p.key.startsWith('_')).length, 0)
  assert.deepEqual(schema.find(p => p.key === 'num1'), { key: 'num1', type: 'integer' })
  assert.deepEqual(schema.find(p => p.key === 'num0'), { key: 'num0', type: 'number' })
  assert.deepEqual(schema.find(p => p.key === 'date0'), { key: 'date0', type: 'string', format: 'date' })
})

test('stripInternal drops the _ keys and keeps the geometry', () => {
  const row = stripInternal(generateRow(3, 6000))
  assert.equal(Object.keys(row).filter(k => k.startsWith('_')).length, 0)
  assert.equal(typeof row.geometry, 'string')
  assert.equal(Object.keys(row).length, 33)
})

test('fetchE2ePage counts the body, keeps the status, sends the cookie, reports timeouts and refusals', async () => {
  const seen: string[] = []
  const server = createServer((req, res) => {
    seen.push(req.headers.cookie ?? '')
    if (req.url === '/slow') return setTimeout(() => res.end('late'), 2000)
    res.statusCode = req.url === '/busy' ? 503 : 200
    res.end(Buffer.alloc(req.url === '/busy' ? 10 : 300_000))
  })
  await new Promise<void>(resolve => server.listen(0, resolve))
  const base = `http://localhost:${(server.address() as AddressInfo).port}`
  try {
    const page = await fetchE2ePage(`${base}/ok`, 'id_token=abc', 5000)
    assert.equal(page.status, 200)
    assert.equal(page.bytes, 300_000)
    assert.equal(page.error, undefined)
    assert.equal(seen[0], 'id_token=abc')
    assert.deepEqual({ ...(await fetchE2ePage(`${base}/busy`, '', 5000)), ms: 0 }, { status: 503, bytes: 10, ms: 0 })
    const slow = await fetchE2ePage(`${base}/slow`, '', 200)
    assert.equal(slow.status, 0)
    assert.equal(slow.error, 'timeout')
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
  // the port of the closed server refuses connections
  const refused = await fetchE2ePage(`${base}/ok`, '', 2000)
  assert.equal(refused.status, 0)
  assert.equal(refused.error, 'ECONNREFUSED')
})

const node = { heapBase: 200 * MB, heapPeak: 840 * MB, requestPeak: 320 * MB, inflightPeak: 0, parentPeak: 0, trips: 0, youngGc: 0, oldGc: 0, dead: false, pollErrors: 0, samples: 40, maxGapMs: 60 }
const metrics = (running: number, queued: number) => ({ ...parseMetrics(''), poolPeak: { 'http://localhost:29271/': { running, queued } }, chunksSum: 32, chunksCount: 2, cpuSeconds: 9.4, eventLoopLagP99: 0.035 })

test('e2eRunRecord summarizes the pages, the pool, the chunks, the node and k below the cap', () => {
  const pages: E2ePage[] = [...Array.from({ length: 18 }, (_, i) => ({ status: 200, bytes: 1, ms: 1000 + i * 100 })), t504, { status: 0, bytes: 0, ms: 5, error: 'ECONNRESET' }]
  const r = e2eRunRecord({ pages, metrics: metrics(10, 0), node, coordCpuMs: 4200, coordDead: false, dfAlive: true, chunkBytes: 16 * MB })
  assert.equal(r.outcome, 'errors')
  assert.deepEqual(r.statuses, { 200: 18, 504: 1, 0: 1 })
  assert.equal(r.msMedian, 1850)
  assert.equal(r.msP95, 2700)
  assert.deepEqual([r.runningPeak, r.queuedPeak, r.chunksPerPage, r.heapPeakMb, r.requestPeakMb], [10, 0, 16, 840, 320])
  assert.deepEqual(r.k, { breaker: 2, heap: 4 })
  assert.deepEqual([r.dfCpuS, r.loopLagMs, r.coordCpuS], [9.4, 35, 4.2])
  assert.equal(r.note, 'ECONNRESET x1')
})

test('e2eRunRecord notes the failed polls of the sampler', () => {
  const r = e2eRunRecord({ pages: [ok], metrics: metrics(1, 0), node: { ...node, pollErrors: 3 }, coordCpuMs: 0, coordDead: false, dfAlive: true, chunkBytes: 16 * MB })
  assert.equal(r.note, 'sampler poll errors x3')
})

test('e2eRunRecord notes why a node died, so an OOM is told from another exit', () => {
  const r = e2eRunRecord({ pages: [{ status: 500, bytes: 10, ms: 5 }], metrics: metrics(64, 0), node, coordCpuMs: 0, coordDead: true, dfAlive: true, chunkBytes: 16 * MB, deathCause: 'exit 127, OutOfMemoryError in logs, data node: running' })
  assert.equal(r.outcome, 'OOM')
  assert.equal(r.note, 'death: exit 127, OutOfMemoryError in logs, data node: running')
})

test('e2eRunRecord gives no k once requests queue', () => {
  assert.equal(e2eRunRecord({ pages: [ok], metrics: metrics(18, 4), node, coordCpuMs: 0, coordDead: false, dfAlive: true, chunkBytes: 16 * MB }).k, undefined)
})

test('e2eDatasetId names the datasets by row size', () => {
  assert.equal(e2eDatasetId(25000), 'lp-e2e-25k')
  assert.equal(e2eDatasetId(6000), 'lp-e2e-6k')
  assert.equal(e2eDatasetId(500), 'lp-e2e-500')
})

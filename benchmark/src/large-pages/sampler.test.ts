import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { startSampler, summarize } from './sampler.ts'

test('summarize: peaks, baseline from the first sample, deltas of counters', () => {
  const s = summarize([
    { t: 0, heapUsed: 100, request: 0, inflight: 0, parent: 100, tripped: 2, youngGc: 10, oldGc: 1 },
    { t: 50, heapUsed: 900, request: 500, inflight: 500, parent: 950, tripped: 3, youngGc: 14, oldGc: 1 },
    { t: 100, heapUsed: 300, request: 0, inflight: 0, parent: 300, tripped: 3, youngGc: 15, oldGc: 2 }
  ])
  assert.deepEqual(s, { heapBase: 100, heapPeak: 900, requestPeak: 500, inflightPeak: 500, parentPeak: 950, trips: 1, youngGc: 5, oldGc: 1, dead: false, pollErrors: 0, samples: 3, maxGapMs: 50 })
})

test('summarize: a dead sample marks the run dead', () => {
  assert.equal(summarize([{ t: 0, heapUsed: 1, request: 0, inflight: 0, parent: 1, tripped: 0, youngGc: 0, oldGc: 0 }, { t: 50, dead: true }]).dead, true)
})

test('summarize: an error sample is counted, ignored for peaks, and does not mark dead', () => {
  const s = summarize([
    { t: 0, heapUsed: 100, request: 0, inflight: 0, parent: 100, tripped: 0, youngGc: 0, oldGc: 0 },
    { t: 50, error: 'GET -> 429' },
    { t: 100, heapUsed: 200, request: 0, inflight: 0, parent: 200, tripped: 0, youngGc: 1, oldGc: 0 }
  ])
  assert.equal(s.pollErrors, 1)
  assert.equal(s.dead, false)
  assert.equal(s.heapPeak, 200)
})

test('sampler: a refused connection marks the node dead and stop() returns', async () => {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, resolve))
  const port = (server.address() as { port: number }).port
  await new Promise(resolve => server.close(resolve))
  const sampler = startSampler(`http://127.0.0.1:${port}`, 'x', 10)
  await new Promise(resolve => setTimeout(resolve, 100))
  const samples = await sampler.stop()
  assert.equal(samples.length, 1)
  assert.equal('dead' in samples[0], true)
})

test('sampler: an error status or a stalled poll records an error and stop() returns', async () => {
  const server = createServer((req, res) => {
    if (req.url?.includes('stalled')) return // never answers
    res.statusCode = 429
    res.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const busy = startSampler(base, 'busy', 10)
    await new Promise(resolve => setTimeout(resolve, 100))
    const busySamples = await busy.stop()
    assert.ok(busySamples.length > 1)
    assert.ok(busySamples.every(s => 'error' in s))
    const stalled = startSampler(base, 'stalled', 10)
    await new Promise(resolve => setTimeout(resolve, 50))
    const stalledSamples = await stalled.stop()
    assert.equal(stalledSamples.length, 1)
    assert.ok('error' in stalledSamples[0])
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('summarize: samples count and largest gap', () => {
  const s = summarize([
    { t: 0, heapUsed: 1, request: 0, inflight: 0, parent: 1, tripped: 0, youngGc: 0, oldGc: 0 },
    { t: 60, error: 'x' },
    { t: 400, heapUsed: 1, request: 0, inflight: 0, parent: 1, tripped: 0, youngGc: 0, oldGc: 0 }
  ])
  assert.equal(s.samples, 3)
  assert.equal(s.maxGapMs, 340)
})

// the breaker names of ES 7.17 and 8.x node stats (`in_flight_requests`, not `inflight_requests`)
test('sampler: a missing breaker key is an error sample, not a zero', async () => {
  const node = (id: string, breakers: Record<string, unknown>) => ({ nodes: { [id]: { jvm: { mem: { heap_used_in_bytes: 5 }, gc: { collectors: { young: { collection_count: 1 }, old: { collection_count: 0 } } } }, breakers } } })
  const b = { estimated_size_in_bytes: 7, tripped: 0 }
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.url?.includes('/n/') ? node('n', { request: b, parent: b, in_flight_requests: b }) : node('n2', { request: b, parent: b })))
  })
  await new Promise<void>(resolve => server.listen(0, resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const good = startSampler(base, 'n', 10)
    await new Promise(resolve => setTimeout(resolve, 60))
    const goodSamples = await good.stop()
    assert.ok(goodSamples.every(s => 'heapUsed' in s && s.inflight === 7))
    const bad = startSampler(base, 'n2', 10)
    await new Promise(resolve => setTimeout(resolve, 60))
    const badSamples = await bad.stop()
    assert.ok(badSamples.length > 0)
    assert.ok(badSamples.every(s => 'error' in s && /in_flight_requests/.test(s.error)))
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

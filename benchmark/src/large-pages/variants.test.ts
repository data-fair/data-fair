import test from 'node:test'
import assert from 'node:assert/strict'
import { chunkPlan, pageBody, fetchPage } from './variants.ts'
import type { SearchBytesResult } from './es-http.ts'

const ok = (hits: number, sort: unknown[] | null = [hits]): SearchBytesResult => ({ status: 200, bytes: 100, hits, lastSort: sort })

function stubOf (results: SearchBytesResult[]) {
  const stub = Object.assign(async (_b: string, _i: string, body: Record<string, unknown>) => {
    stub.bodies.push(body)
    return results[stub.calls++]
  }, { calls: 0, bodies: [] as Record<string, unknown>[] })
  return stub
}

test('single is one request', () => { assert.deepEqual(chunkPlan('single', 10000, 6000), [10000]) })
test('fixed chunks', () => { assert.deepEqual(chunkPlan('chunks-2000', 10000, 6000), [2000, 2000, 2000, 2000, 2000]) })
test('chunks-bytes from the estimate', () => { assert.deepEqual(chunkPlan('chunks-bytes', 10000, 2000), [8000, 2000]) })
test('chunks-bytes falls back to 1000 rows without an estimate', () => { assert.equal(chunkPlan('chunks-bytes', 10000, 0)[0], 1000) })
test('chunks-bytes is clamped to the page', () => { assert.deepEqual(chunkPlan('chunks-bytes', 10000, 1), [10000]) })
test('pageBody', () => {
  const b = pageBody(1000, [5], false)
  assert.deepEqual(b.sort, ['_i']); assert.deepEqual(b.search_after, [5]); assert.equal(b.track_total_hits, false)
  assert.equal(pageBody(1000, null, true).track_total_hits, true)
  assert.equal('search_after' in pageBody(1000, null, true), false)
})
test('fetchPage stops at the first 429', async () => {
  const stub = stubOf([ok(1000), { status: 429, bytes: 10, hits: 0, lastSort: null, errorType: 'es_rejected_execution_exception' }])
  const r = await fetchPage('', 'idx', 'chunks-1000', null, 6000, { search: stub })
  assert.equal(r.outcome, '429'); assert.equal(stub.calls, 2)
  assert.deepEqual(r.chunkBytes, [100, 10])
  assert.equal(r.chunks.length, 10)
})
test('fetchPage chains search_after and succeeds', async () => {
  const stub = stubOf([ok(10000, [10000])])
  const r = await fetchPage('', 'idx', 'chunks-bytes', [1], 1600, { search: stub })
  // 16_000_000 / 1600 = 10000 -> a single chunk
  assert.equal(r.outcome, 'ok'); assert.equal(stub.calls, 1)
  const stub2 = stubOf([ok(10000, [10000])])
  const r2 = await fetchPage('', 'idx', 'single', null, 6000, { search: stub2 })
  assert.equal(r2.outcome, 'ok')
  const s3 = stubOf([ok(2000, [2]), ok(2000, [4]), ok(2000, [6]), ok(2000, [8]), ok(2000, [10])])
  const r3 = await fetchPage('', 'idx', 'chunks-2000', null, 6000, { search: s3 })
  assert.equal(r3.outcome, 'ok'); assert.equal(r3.bytes, 500)
  assert.equal(s3.bodies[0].track_total_hits, true); assert.equal(s3.bodies[1].track_total_hits, false)
  assert.deepEqual(s3.bodies[1].search_after, [2]); assert.equal('search_after' in s3.bodies[0], false)
})
test('exact count only on a page without search_after', async () => {
  const a = stubOf(Array.from({ length: 10 }, () => ok(1000)))
  await fetchPage('', 'idx', 'chunks-1000', null, 6000, { search: a })
  assert.equal(a.bodies[0].track_total_hits, true); assert.equal(a.bodies[1].track_total_hits, false)
  const b = stubOf([ok(10000)])
  await fetchPage('', 'idx', 'single', [123], 6000, { search: b })
  assert.deepEqual(b.bodies[0].search_after, [123]); assert.equal(b.bodies[0].track_total_hits, false)
})
test('fetchPage errors on a short last chunk and on a short single page', async () => {
  const a = await fetchPage('', 'idx', 'chunks-2000', null, 6000, { search: stubOf([ok(2000), ok(2000), ok(2000), ok(2000), ok(1500)]) })
  assert.equal(a.outcome, 'error'); assert.equal(a.errorType, 'short-page')
  const b = await fetchPage('', 'idx', 'single', null, 6000, { search: stubOf([ok(9000)]) })
  assert.equal(b.outcome, 'error'); assert.equal(b.errorType, 'short-page')
  const c = await fetchPage('', 'idx', 'single', null, 6000, { search: stubOf([ok(10000, null)]) })
  assert.equal(c.outcome, 'ok')
})
test('fetchPage errors on a missing sort or short chunk, and on other statuses', async () => {
  const a = await fetchPage('', 'idx', 'chunks-1000', null, 6000, { search: stubOf([ok(1000, null)]) })
  assert.equal(a.outcome, 'error')
  const b = await fetchPage('', 'idx', 'chunks-1000', null, 6000, { search: stubOf([ok(900, [1])]) })
  assert.equal(b.outcome, 'error')
  const c = await fetchPage('', 'idx', 'single', null, 6000, { search: stubOf([{ status: 503, bytes: 5, hits: 0, lastSort: null, errorType: 'x' }]) })
  assert.equal(c.outcome, 'error'); assert.equal(c.errorType, 'x')
})
test('fetchPage turns a rejected request into an error page', async () => {
  const dies = async () => { throw new TypeError('fetch failed') }
  const r = await fetchPage('', 'idx', 'single', null, 6000, { search: dies })
  assert.equal(r.outcome, 'error'); assert.equal(r.errorType, 'connection')
  const stuck = async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }
  const r2 = await fetchPage('', 'idx', 'single', null, 6000, { search: stuck })
  assert.equal(r2.errorType, 'timeout')
})

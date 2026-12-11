import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { getEventListeners } from 'node:events'
import { Readable } from 'node:stream'
import { streamToSource } from '../../../api/src/datasets/es/hits-stream.ts'

// search-stream.ts imports `#config` (validated at import): point node-config at the real api/config dir
// before the dynamic import (same pattern as read-budget.unit.spec.ts)
process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')
const { openEsSearch } = await import('../../../api/src/datasets/es/search-stream.ts')

// Same envelope shape as the hits-splitter fuzz test (Task 1): a realistic ES `_search` response body.
const envelope = (hits: any[], aggs?: any) => Buffer.from(JSON.stringify({ took: 3, timed_out: false, _shards: { total: 1, successful: 1 }, hits: { total: { value: hits.length, relation: 'eq' }, max_score: null, hits }, ...(aggs ? { aggregations: aggs } : {}) }))

// A Node Readable that emits the buffer in fixed-size chunks (drives the splitter across boundaries).
const chunked = (buf: Buffer, size: number) => Readable.from((function * () { for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size) })())

// Hits deliberately contain characters that would break a naive splitter: braces/brackets/quotes/newlines.
const genHits = (n: number) => Array.from({ length: n }, (_, i) => ({ _id: `id-${i}`, _score: null, sort: [i], _source: { a: { b: `d "${i}" }{`, c: i }, tags: [`t${i % 3}`, 'x]y', 'q\\z'], label: `l\n★ ${i}`, n: i * 3 } }))

test.describe('search-stream: streamToSource', () => {
  test('hits in order, tail envelope with total — across tiny chunk sizes', async () => {
    const hits = genHits(9)
    const aggs = { totalCollapse: { value: 9 } }
    const buf = envelope(hits, aggs)
    for (const size of [1, 2, 3, 5, 13, 64, buf.length]) {
      const src = streamToSource(chunked(buf, size))
      const got: any[] = []
      for await (const bulk of src.hits) got.push(...bulk)
      assert.deepEqual(got, hits, `hits in order (chunk ${size})`)
      const env = await src.tail()
      assert.deepEqual(env.aggregations, aggs, `tail aggregations (chunk ${size})`)
      assert.equal(env.hits.total.value, 9, `tail total (chunk ${size})`)
      assert.deepEqual(env.hits.hits, [], `tail empties hits (chunk ${size})`)
    }
  })

  test('empty hits: no hits, tail envelope with total 0', async () => {
    const buf = envelope([], undefined)
    const src = streamToSource(chunked(buf, 4))
    const got: any[] = []
    for await (const bulk of src.hits) got.push(...bulk)
    assert.deepEqual(got, [])
    const env = await src.tail()
    assert.equal(env.hits.total.value, 0)
    assert.deepEqual(env.hits.hits, [])
  })

  test('tail() alone (without draining hits) still consumes stream and returns envelope', async () => {
    const hits = genHits(5)
    const buf = envelope(hits, { g: { value: 5 } })
    const src = streamToSource(chunked(buf, 7))
    const env = await src.tail()
    assert.deepEqual(env.aggregations, { g: { value: 5 } })
    assert.equal(env.hits.total.value, 5)
  })

  test('destroy() destroys the underlying ES stream (releases the transport connection)', async () => {
    const buf = envelope(genHits(2))
    const stream = chunked(buf, 16)
    const src = streamToSource(stream)
    src.destroy!()
    assert.ok(stream.destroyed)
  })

  test('no hits.total (track_total_hits:false, i.e. after= pages / count=false): no pre-pump, hits stay incremental', async () => {
    const hits = Array.from({ length: 500 }, (_, i) => ({ _id: 'h' + i, _source: { n: i, pad: 'x'.repeat(100) } }))
    // same envelope as ES emits with track_total_hits:false — NO hits.total at all
    const body = Buffer.from(JSON.stringify({ took: 3, timed_out: false, _shards: { total: 1, successful: 1 }, hits: { max_score: null, hits } }))
    const chunkSize = 1024
    const totalChunks = Math.ceil(body.length / chunkSize)
    let pulled = 0
    const stream = Readable.from((function * () {
      for (let i = 0; i < body.length; i += chunkSize) { pulled++; yield body.subarray(i, i + chunkSize) }
    })())
    const src = streamToSource(stream)
    // no pre-pump at all: creation must not consume the stream (Readable.from may prefetch a handful)
    assert.ok(pulled < totalChunks / 2, `streamToSource pre-pumped ${pulled}/${totalChunks} chunks`)
    let count = 0
    for await (const bulk of src.hits) count += bulk.length
    assert.equal(count, 500)
    const tail = await src.tail()
    assert.equal(tail.hits.total, undefined) // total legitimately absent — pipeline omits it from the body
    assert.deepEqual(tail.hits.hits, [])
  })

  test('bytesRead() equals the decoded response length once the hits and tail are drained', async () => {
    const buf = envelope(genHits(9))
    const src = streamToSource(chunked(buf, 13))
    assert.equal(src.bytesRead(), 0)
    let drained = 0
    for await (const bulk of src.hits) drained += bulk.length
    assert.equal(drained, 9)
    await src.tail()
    assert.equal(src.bytesRead(), buf.length)
  })
})

test.describe('streamToSource head()', () => {
  test('head() is undefined before the first bulk and holds hits.total after it', async () => {
    const src = streamToSource(chunked(envelope(genHits(3)), 11))
    assert.equal(src.head?.(), undefined)
    await src.hits[Symbol.asyncIterator]().next()
    assert.equal(src.head?.().hits.total.value, 3)
    assert.equal(src.head?.().hits.total.relation, 'eq')
  })

  test('head() without hits.total (track_total_hits:false) has no total', async () => {
    const buf = Buffer.from(JSON.stringify({ took: 1, hits: { max_score: null, hits: genHits(2) } }))
    const src = streamToSource(chunked(buf, 9))
    for await (const bulk of src.hits) assert.ok(bulk.length)
    const head = src.head?.()
    assert.ok(head)
    assert.equal(head.hits.total, undefined)
  })

  test('head() of an empty response is defined once the hits are drained', async () => {
    const src = streamToSource(chunked(envelope([]), 5))
    for await (const bulk of src.hits) assert.ok(bulk.length)
    assert.equal(src.head?.().hits.total.value, 0)
  })

  test('head() does not consume anything at creation', async () => {
    let pulled = 0
    const buf = envelope(genHits(40))
    const stream = Readable.from((function * () { for (let i = 0; i < buf.length; i += 64) { pulled++; yield buf.subarray(i, i + 64) } })())
    const src = streamToSource(stream)
    assert.equal(src.head?.(), undefined)
    assert.ok(pulled < Math.ceil(buf.length / 64) / 2)
  })
})

// the same body as ES returns it from a _msearch of one search
const msearchEnvelope = (search: Buffer) => Buffer.concat([Buffer.from('{"took":3,"responses":['), search.subarray(0, search.length - 1), Buffer.from(',"status":200}]}')])

test.describe('search-stream: openEsSearch', () => {
  test('reads through a _msearch and gives the bytes of the _search body', async () => {
    const search = envelope(genHits(3))
    let params: any
    const client: any = { transport: { request: async (p: any) => { params = p; return { body: chunked(msearchEnvelope(search), 7), statusCode: 200, headers: {} } } } }
    const stream = await openEsSearch(client, 'a,b', { size: 3 }, { requestTimeout: 1000, esTimeout: '1s' })
    const parts: Buffer[] = []
    for await (const c of stream) parts.push(c as Buffer)
    assert.equal(params.path, '/_msearch')
    assert.deepEqual(params.bulkBody, [{ index: 'a,b', allow_partial_search_results: false }, { size: 3, timeout: '1s' }])
    assert.deepEqual(JSON.parse(Buffer.concat(parts).toString()), { ...JSON.parse(search.toString()), status: 200 })
  })

  test('a failed search rejects with its status before any byte', async () => {
    const failed = Buffer.from('{"took":1,"responses":[{"error":{"type":"too_many_buckets_exception","reason":"too many"},"status":503}]}')
    const client: any = { transport: { request: async () => ({ body: Readable.from([failed]), statusCode: 200, headers: {} }) } }
    await assert.rejects(openEsSearch(client, 'a', {}, { requestTimeout: 1000, esTimeout: '1s' }), (err: any) => {
      assert.equal(err.statusCode, 503)
      return true
    })
  })

  test('a response stream that closes removes its listener from the shared abort signal', async () => {
    const client: any = { transport: { request: async () => ({ body: Readable.from([msearchEnvelope(envelope(genHits(3)))]), statusCode: 200, headers: {} }) } }
    const controller = new AbortController()
    for (let i = 0; i < 20; i++) {
      const stream = await openEsSearch(client, 'index', {}, { signal: controller.signal, requestTimeout: 1000, esTimeout: '1s' })
      for await (const c of stream) assert.ok(c)
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })
})

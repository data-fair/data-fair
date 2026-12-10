import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client, errors } from '@elastic/elasticsearch'
import { GuardedUndiciConnection } from '../../../api/src/es-connection.ts'
import { searchOne, countOne } from '../../../api/src/datasets/es/msearch.ts'
import { extractError } from '../../../api/src/datasets/es/operations.ts'

// the item ES 7.17.28 returns for a search past its `timeout` with allow_partial_search_results=false
const timeoutItem = {
  error: {
    root_cause: [{ type: 'query_phase_execution_exception', reason: 'Time exceeded' }],
    type: 'search_phase_execution_exception',
    reason: 'Partial shards failure',
    phase: 'query',
    grouped: true,
    failed_shards: [{ shard: 0, index: 'slow', node: 'n1', reason: { type: 'query_phase_execution_exception', reason: 'Time exceeded' } }]
  },
  status: 500
}

type Received = { url: string, lines: any[] }

// a fake ES answering every _msearch with `answer(lines)`: [httpStatus, body]
const fakeEs = async (answer: (lines: any[]) => [number, any]) => {
  const received: Received[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const lines = body.split('\n').filter(l => l).map(l => JSON.parse(l))
      received.push({ url: req.url as string, lines })
      const [status, response] = answer(lines)
      res.writeHead(status, { 'content-type': 'application/json', 'x-elastic-product': 'Elasticsearch' })
      res.end(JSON.stringify(response))
    })
  })
  await new Promise<void>(resolve => server.listen(0, resolve))
  const client = new Client({ node: `http://localhost:${(server.address() as AddressInfo).port}`, Connection: GuardedUndiciConnection })
  return { client, received, close: async () => { await client.close(); server.close() } }
}

const okItem = { took: 1, timed_out: false, _shards: { total: 2 }, hits: { total: { value: 7, relation: 'eq' }, hits: [{ _id: 'a' }] }, status: 200 }

test.describe('one-search _msearch', () => {
  test('sends one search with the target and the options in the body', async () => {
    const es = await fakeEs(() => [200, { took: 1, responses: [okItem] }])
    try {
      await searchOne(es.client, 'a,b', { size: 1 }, { allowPartial: false, timeout: '45s' })
      assert.equal(es.received[0].url, '/_msearch')
      assert.deepEqual(es.received[0].lines, [{ index: 'a,b', allow_partial_search_results: false }, { size: 1, timeout: '45s' }])
      // without options, nothing is added
      await searchOne(es.client, 'a', { size: 0 })
      assert.deepEqual(es.received[1].lines, [{ index: 'a' }, { size: 0 }])
    } finally { await es.close() }
  })

  test('allows partial results and unavailable indices when asked', async () => {
    const es = await fakeEs(() => [200, { took: 1, responses: [okItem] }])
    try {
      await searchOne(es.client, 'a', { size: 0 }, { allowPartial: true, ignoreUnavailable: true, timeout: '2s' })
      assert.deepEqual(es.received[0].lines, [{ index: 'a', allow_partial_search_results: true, ignore_unavailable: true }, { size: 0, timeout: '2s' }])
    } finally { await es.close() }
  })

  test('returns the item as a _search body', async () => {
    const es = await fakeEs(() => [200, { took: 1, responses: [okItem] }])
    try {
      const { status, ...expected } = okItem
      assert.deepEqual(await searchOne(es.client, 'a', {}), expected)
    } finally { await es.close() }
  })

  test('throws a ResponseError with the item status', async () => {
    const es = await fakeEs(() => [200, { took: 1, responses: [{ error: { type: 'too_many_buckets_exception', reason: 'too many' }, status: 503 }] }])
    try {
      await assert.rejects(searchOne(es.client, 'a', {}), (err: any) => {
        assert.ok(err instanceof errors.ResponseError)
        assert.equal(err.statusCode, 503)
        assert.equal((err.meta.body as any).error.type, 'too_many_buckets_exception')
        return true
      })
    } finally { await es.close() }
  })

  test('a timeout item maps to 504', async () => {
    const es = await fakeEs(() => [200, { took: 1, responses: [timeoutItem] }])
    try {
      await assert.rejects(searchOne(es.client, 'a', {}), (err: any) => {
        assert.equal(extractError(err).status, 504)
        return true
      })
    } finally { await es.close() }
  })

  test('a failure of the whole msearch is thrown as is', async () => {
    const es = await fakeEs(() => [400, { error: { type: 'parsing_exception', reason: 'unknown query' }, status: 400 }])
    try {
      await assert.rejects(searchOne(es.client, 'a', {}), (err: any) => {
        assert.equal(err.statusCode, 400)
        assert.equal(err.meta.body.error.type, 'parsing_exception')
        return true
      })
    } finally { await es.close() }
  })

  test('countOne returns the total', async () => {
    const es = await fakeEs(() => [200, { took: 1, responses: [okItem] }])
    try {
      assert.equal(await countOne(es.client, 'a', { term: { k: 1 } }), 7)
      assert.deepEqual(es.received[0].lines[1], { size: 0, track_total_hits: true, query: { term: { k: 1 } } })
      await countOne(es.client, 'a', undefined)
      assert.deepEqual(es.received[1].lines[1], { size: 0, track_total_hits: true })
    } finally { await es.close() }
  })

  test('the abort context is passed', async () => {
    const es = await fakeEs(() => [200, { took: 1, responses: [okItem] }])
    try {
      const controller = new AbortController()
      controller.abort()
      await assert.rejects(searchOne(es.client, 'a', {}, {}, { signal: controller.signal, requestTimeout: '10s', esElapsedMs: 0 }), (err: any) => {
        assert.equal(err.name, 'RequestAbortedError')
        return true
      })
    } finally { await es.close() }
  })
})

import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { gzipSync } from 'node:zlib'
import type { AddressInfo } from 'node:net'
import { Client, errors } from '@elastic/elasticsearch'
import { rewriteLongTarget, reshapeLongTargetResponse } from '../../../api/src/es-long-target.ts'
import { guardedConnection } from '../../../api/src/es-connection.ts'

const indices = Array.from({ length: 150 }, (_, i) => `dataset-production-child${i}`)
const longTarget = indices.join(',')

test.describe('elasticsearch requests with a long index target', () => {
  test('a short target is left as it is', () => {
    assert.equal(rewriteLongTarget({ method: 'POST', path: '/a,b/_search', body: '{}' }, 3000), null)
    assert.equal(rewriteLongTarget({ method: 'GET', path: `/${longTarget}/_mapping` }, 3000), null)
  })

  test('a _search becomes a _msearch with the target and the parameters in the body', () => {
    const rewrite = rewriteLongTarget({
      method: 'POST',
      path: `/${encodeURIComponent(longTarget)}/_search`,
      querystring: 'allow_partial_search_results=false&timeout=45s&typed_keys=true',
      body: JSON.stringify({ size: 10, query: { match_all: {} } }),
      headers: { 'content-type': 'application/vnd.elasticsearch+json; compatible-with=8', 'content-length': '50', 'accept-encoding': 'gzip,deflate' }
    }, 3000)
    assert.ok(rewrite)
    assert.equal(rewrite.endpoint, '_search')
    assert.equal(rewrite.params.path, '/_msearch')
    assert.equal(rewrite.params.querystring, 'typed_keys=true')
    const lines = (rewrite.params.body as string).split('\n')
    assert.equal(lines.length, 3)
    assert.equal(lines[2], '')
    assert.deepEqual(JSON.parse(lines[0]), { index: longTarget, allow_partial_search_results: false })
    assert.deepEqual(JSON.parse(lines[1]), { size: 10, query: { match_all: {} }, timeout: '45s' })
    assert.equal(rewrite.params.headers?.['content-type'], 'application/vnd.elasticsearch+x-ndjson; compatible-with=8')
    assert.equal(rewrite.params.headers?.['content-length'], String(Buffer.byteLength(rewrite.params.body)))
    assert.equal(rewrite.params.headers?.['accept-encoding'], undefined)
  })

  test('a compressed body is read', () => {
    const rewrite = rewriteLongTarget({
      method: 'POST',
      path: `/${longTarget}/_search`,
      body: gzipSync(JSON.stringify({ size: 0 })),
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }
    }, 3000)
    assert.ok(rewrite)
    assert.deepEqual(JSON.parse((rewrite.params.body as string).split('\n')[1]), { size: 0 })
    assert.equal(rewrite.params.headers?.['content-encoding'], undefined)
    assert.equal(rewrite.params.headers?.['content-type'], 'application/x-ndjson')
  })

  test('a parameter a _msearch cannot carry leaves the request as it is', () => {
    assert.equal(rewriteLongTarget({ method: 'POST', path: `/${longTarget}/_search`, querystring: 'q=foo' }, 3000), null)
    assert.equal(rewriteLongTarget({ method: 'POST', path: `/${longTarget}/_count`, querystring: 'typed_keys=true' }, 3000), null)
  })

  test('a _count becomes a search of its total', () => {
    const rewrite = rewriteLongTarget({ method: 'POST', path: `/${longTarget}/_count`, body: JSON.stringify({ query: { term: { a: 1 } } }) }, 3000)
    assert.ok(rewrite)
    assert.deepEqual(JSON.parse((rewrite.params.body as string).split('\n')[1]), { query: { term: { a: 1 } }, size: 0, track_total_hits: true })
    const reshaped = reshapeLongTargetResponse('_count', 200, JSON.stringify({ took: 1, responses: [{ took: 1, _shards: { total: 2 }, hits: { total: { value: 42, relation: 'eq' }, hits: [] }, status: 200 }] }))
    assert.deepEqual(reshaped, { statusCode: 200, body: JSON.stringify({ count: 42, _shards: { total: 2 } }) })
  })

  test('a _msearch on a long target names it in each header', () => {
    const body = [{}, { size: 0 }, { index: 'other' }, { size: 1 }].map(l => JSON.stringify(l)).join('\n') + '\n'
    const rewrite = rewriteLongTarget({ method: 'POST', path: `/${longTarget}/_msearch`, querystring: 'typed_keys=true', body }, 3000)
    assert.ok(rewrite)
    assert.equal(rewrite.params.querystring, 'typed_keys=true')
    const lines = (rewrite.params.body as string).split('\n').filter(l => l).map(l => JSON.parse(l))
    assert.deepEqual(lines, [{ index: longTarget }, { size: 0 }, { index: 'other' }, { size: 1 }])
    const response = JSON.stringify({ responses: [] })
    assert.deepEqual(reshapeLongTargetResponse('_msearch', 200, response), { statusCode: 200, body: response })
  })

  test('the response of the search is the one of a direct request, failures included', () => {
    const search = reshapeLongTargetResponse('_search', 200, JSON.stringify({ took: 3, responses: [{ took: 2, timed_out: false, hits: { total: { value: 1 }, hits: [{ _id: 'a' }] }, status: 200 }] }))
    assert.deepEqual(search, { statusCode: 200, body: JSON.stringify({ took: 2, timed_out: false, hits: { total: { value: 1 }, hits: [{ _id: 'a' }] } }) })
    const error = { type: 'search_phase_execution_exception', reason: 'all shards failed' }
    const failed = reshapeLongTargetResponse('_search', 200, JSON.stringify({ took: 3, responses: [{ error, status: 400 }] }))
    assert.deepEqual(failed, { statusCode: 400, body: JSON.stringify({ error, status: 400 }) })
    // a failure of the _msearch itself is returned as it is
    assert.deepEqual(reshapeLongTargetResponse('_search', 503, 'unavailable'), { statusCode: 503, body: 'unavailable' })
  })

  test('the client reaches a long target through a _msearch without noticing', async () => {
    const received: { url: string, body: string }[] = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        received.push({ url: req.url as string, body })
        const headers = { 'content-type': 'application/json', 'x-elastic-product': 'Elasticsearch' }
        if (req.url!.length > 4096) {
          res.writeHead(400, headers)
          return res.end(JSON.stringify({ error: { type: 'too_long_http_line_exception' }, status: 400 }))
        }
        if (!req.url!.startsWith('/_msearch')) {
          res.writeHead(200, headers)
          return res.end(JSON.stringify({ took: 1, hits: { total: { value: 1 }, hits: [{ _id: 'direct' }] } }))
        }
        const search = JSON.parse(body.split('\n')[1])
        const item = search.query?.match_none
          ? { error: { type: 'query_shard_exception', reason: 'bad query' }, status: 400 }
          : { took: 1, timed_out: false, _shards: { total: 100 }, hits: { total: { value: 7, relation: 'eq' }, hits: [{ _id: 'msearch' }] }, status: 200 }
        res.writeHead(200, headers)
        res.end(JSON.stringify({ took: 1, responses: [item] }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, resolve))
    const client = new Client({ node: `http://localhost:${(server.address() as AddressInfo).port}`, Connection: guardedConnection(3000) })
    try {
      // a short target goes as before
      assert.equal((await client.search({ index: 'a,b' })).hits.hits[0]._id, 'direct')
      assert.equal(received.at(-1)!.url, '/a%2Cb/_search')

      const res = await client.search({ index: longTarget, size: 1 })
      assert.equal(res.hits.hits[0]._id, 'msearch')
      assert.equal(received.at(-1)!.url, '/_msearch')
      assert.equal(JSON.parse(received.at(-1)!.body.split('\n')[0]).index, longTarget)

      assert.equal((await client.count({ index: longTarget })).count, 7)

      // the streamed read of the lines pages gets the body of a _search
      const streamed: any = await client.transport.request({
        method: 'POST',
        path: `/${longTarget}/_search`,
        body: { size: 1 },
        querystring: { allow_partial_search_results: 'false', timeout: '45s' }
      }, { meta: true, asStream: true })
      let text = ''
      for await (const part of streamed.body) text += part
      assert.equal(JSON.parse(text).hits.hits[0]._id, 'msearch')
      assert.deepEqual(JSON.parse(received.at(-1)!.body.split('\n')[0]), { index: longTarget, allow_partial_search_results: false })

      // a failed search throws the error of a direct request
      await assert.rejects(client.search({ index: longTarget, query: { match_none: {} } }), (err: any) => {
        assert.ok(err instanceof errors.ResponseError)
        assert.equal(err.statusCode, 400)
        assert.equal((err.meta.body as any).error.type, 'query_shard_exception')
        return true
      })
    } finally {
      await client.close()
      server.close()
    }
  })
})

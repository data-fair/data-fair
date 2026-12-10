import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { unwrapMsearchStream } from '../../../api/src/datasets/es/msearch-unwrap.ts'

// an item as ES 7.17 writes it in a _msearch response: the _search body, then its status
const item = '{"took":2,"timed_out":false,"_shards":{"total":1,"successful":1,"skipped":0,"failed":0},"hits":{"total":{"value":3,"relation":"eq"},"max_score":null,"hits":[{"_index":"a","_id":"1","_source":{"t":"x]}"},"sort":[1]},{"_index":"a","_id":"2","_source":{"t":"{\\"responses\\":["},"sort":[2]},{"_index":"a","_id":"3","_source":{},"sort":[3]}]},"status":200}'
const msearch = `{"took":3,"responses":[${item}]}`

const read = async (stream: Readable) => {
  const parts: Buffer[] = []
  for await (const part of stream) parts.push(part as Buffer)
  return Buffer.concat(parts).toString()
}

const partsOf = (text: string, cuts: number[]) => {
  const buf = Buffer.from(text)
  const bounds = [0, ...cuts, buf.length]
  return bounds.slice(1).map((end, i) => buf.subarray(bounds[i], end))
}

test.describe('msearch unwrap', () => {
  test('unwraps the item at every split point', async () => {
    const length = Buffer.byteLength(msearch)
    for (let cut = 1; cut < length; cut++) {
      const out = await read(await unwrapMsearchStream(Readable.from(partsOf(msearch, [cut])), {}))
      assert.equal(out, item, `split at ${cut}`)
    }
    const bytes = Array.from({ length: length - 1 }, (_, i) => i + 1)
    assert.equal(await read(await unwrapMsearchStream(Readable.from(partsOf(msearch, bytes)), {})), item, 'one byte per part')
    assert.deepEqual(JSON.parse(item).hits.hits.map((h: any) => h._id), ['1', '2', '3'])
  })

  test('rejects on an error item before yielding', async () => {
    const body = '{"took":1,"responses":[{"error":{"root_cause":[],"type":"query_shard_exception","reason":"bad"},"status":400}]}'
    await assert.rejects(unwrapMsearchStream(Readable.from(partsOf(body, [5, 30])), { headers: {} }), (err: any) => {
      assert.equal(err.name, 'ResponseError')
      assert.equal(err.statusCode, 400)
      assert.equal(err.meta.body.error.type, 'query_shard_exception')
      return true
    })
  })

  test('fails loudly on an unexpected envelope', async () => {
    await assert.rejects(unwrapMsearchStream(Readable.from([Buffer.from('{"hits":{"hits":[]}}')]), {}), /unexpected _msearch envelope/)
    await assert.rejects(read(await unwrapMsearchStream(Readable.from([Buffer.from('{"took":1,"responses":[{"took":1}')]), {})), /unexpected _msearch envelope/)
  })

  test('the item keeps its timed_out flag', async () => {
    const timedOut = '{"took":1,"timed_out":true,"hits":{"hits":[]},"status":200}'
    const out = await read(await unwrapMsearchStream(Readable.from([Buffer.from(`{"took":1,"responses":[${timedOut}]}`)]), {}))
    assert.equal(JSON.parse(out).timed_out, true)
  })

  test('destroying the unwrapped stream destroys the response body', async () => {
    const body = new Readable({ read () {} })
    body.push(Buffer.from('{"took":1,"responses":[{"took":1,"hits":{"hits":['))
    const out = await unwrapMsearchStream(body, {})
    out.destroy()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(body.destroyed, true)
  })
})

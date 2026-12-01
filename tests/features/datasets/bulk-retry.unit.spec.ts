import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { bulkWithRetry } from '../../../api/src/datasets/es/bulk-retry.ts'

const ok = (id: string) => ({ index: { _id: id, status: 201 } })
const refused = (id: string) => ({ index: { _id: id, status: 429, error: { type: 'circuit_breaking_exception', reason: '[parent] Data too large' } } })
const mapping = (id: string) => ({ index: { _id: id, status: 400, error: { type: 'strict_dynamic_mapping_exception', reason: 'no' } } })
const breakerError = () => Object.assign(new Error('circuit_breaking_exception'), { statusCode: 429 })
const delays = [0, 0, 0]
const op = (id: string, v = '1') => JSON.stringify({ index: { _id: id } }) + '\n' + JSON.stringify({ v })

test('a request refused for overload is sent again whole', async () => {
  const sent: string[][] = []
  const res = await bulkWithRetry([op('a'), op('b')], async (ops) => {
    sent.push(ops)
    if (sent.length === 1) throw breakerError()
    return { items: ops.map(ok) }
  }, { delays })
  assert.deepEqual(sent, [[op('a'), op('b')], [op('a'), op('b')]])
  assert.equal(res.errors, false)
  assert.deepEqual(res.items.map(i => i.index.status), [201, 201])
})

test('only the operations refused for overload are sent again, results keep their order', async () => {
  const sent: string[][] = []
  const res = await bulkWithRetry([op('a'), op('b'), op('c'), op('d')], async (ops) => {
    sent.push(ops)
    if (sent.length === 1) return { errors: true, items: [ok('a'), refused('b'), mapping('c'), refused('d')] }
    return { items: ops.map(ok) }
  }, { delays })
  assert.deepEqual(sent, [[op('a'), op('b'), op('c'), op('d')], [op('b'), op('d')]])
  assert.equal(res.errors, true)
  assert.deepEqual(res.items.map(i => i.index.status), [201, 201, 400, 201])
})

test('after the last pause, refused operations keep their 429 item', async () => {
  let nb = 0
  const res = await bulkWithRetry([op('a'), op('b')], async (ops) => {
    nb++
    return { items: [ok('a'), refused('b')].slice(2 - ops.length) }
  }, { delays })
  assert.equal(nb, delays.length + 1)
  assert.equal(res.errors, true)
  assert.equal(res.items[1].index.status, 429)
})

test('a request still refused after the last pause throws, other errors throw at once', async () => {
  let nb = 0
  await assert.rejects(bulkWithRetry([op('a')], async () => { nb++; throw breakerError() }, { delays }), /circuit_breaking_exception/)
  assert.equal(nb, delays.length + 1)

  nb = 0
  await assert.rejects(bulkWithRetry([op('a')], async () => { nb++; throw Object.assign(new Error('mapping'), { statusCode: 400 }) }, { delays }), /mapping/)
  assert.equal(nb, 1)
})

test('a read-only index is not an overload: the block of the disk flood stage is not retried', async () => {
  const blocked = { type: 'cluster_block_exception', reason: 'index [x] blocked by: [TOO_MANY_REQUESTS/12/disk usage exceeded flood-stage watermark, index has read-only-allow-delete block]' }
  let nb = 0
  await assert.rejects(bulkWithRetry([op('a')], async () => {
    nb++
    throw Object.assign(new Error('cluster_block_exception'), { statusCode: 429, meta: { statusCode: 429, body: { error: blocked, status: 429 } } })
  }, { delays }), /cluster_block_exception/)
  assert.equal(nb, 1)

  nb = 0
  const res = await bulkWithRetry([op('a')], async () => {
    nb++
    return { errors: true, items: [{ index: { _id: 'a', status: 429, error: blocked } }] }
  }, { delays })
  assert.equal(nb, 1)
  assert.equal(res.items[0].index.error.type, 'cluster_block_exception')
})

test('a later operation on the same document is sent again after a refused one, so the last write wins', async () => {
  const ops = [op('x', 'old'), op('y', '1'), op('x', 'new'), op('z', '1')]
  const sent: string[][] = []
  await bulkWithRetry(ops, async (batch) => {
    sent.push(batch)
    if (sent.length === 1) return { errors: true, items: [refused('x'), ok('y'), ok('x'), refused('z')] }
    return { items: batch.map((_, i) => ok(String(i))) }
  }, { delays })
  assert.deepEqual(sent[1], [ops[0], ops[2], ops[3]])
})

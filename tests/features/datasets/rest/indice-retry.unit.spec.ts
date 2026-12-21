import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { writeWithIndiceRetry } from '../../../../api/src/datasets/utils/indice-retry.ts'

type Op = { id: string, i: number }

test('only the operations refused on _i are renumbered and written again', async () => {
  const sent: string[][] = []
  const ops: Op[] = ['a', 'b', 'c', 'd'].map(id => ({ id, i: 0 }))
  const failures = await writeWithIndiceRetry(ops, async (batch) => {
    sent.push(batch.map(o => `${o.id}${o.i}`))
    return sent.length === 1 ? batch.filter(o => o.id === 'b' || o.id === 'd') : []
  }, (refused) => { for (const o of refused) o.i++ })
  assert.deepEqual(sent, [['a0', 'b0', 'c0', 'd0'], ['b1', 'd1']])
  assert.deepEqual(failures, [])
})

test('the operations still refused after the retries are returned', async () => {
  let writes = 0
  const failures = await writeWithIndiceRetry([{ id: 'a', i: 0 }], async (batch) => {
    writes++
    return batch
  }, (refused) => { for (const o of refused) o.i++ })
  assert.equal(writes, 4)
  assert.deepEqual(failures, [{ id: 'a', i: 3 }])
})

test('nothing is written for an empty list', async () => {
  let writes = 0
  await writeWithIndiceRetry([], async () => { writes++; return [] }, () => {})
  assert.equal(writes, 0)
})

test('an asynchronous renumbering is awaited before the next write', async () => {
  const sent: string[][] = []
  const ops: Op[] = [{ id: 'a', i: 0 }]
  await writeWithIndiceRetry(ops, async (batch) => {
    sent.push(batch.map(o => `${o.id}${o.i}`))
    return sent.length === 1 ? batch : []
  }, async (refused) => {
    await new Promise(resolve => setTimeout(resolve, 5))
    for (const o of refused) o.i++
  })
  assert.deepEqual(sent, [['a0'], ['a1']])
})

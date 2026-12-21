import { test } from '../../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks } from '../../../support/axios.ts'
import { waitForFinalize, getRawDataset, restCollectionCount, restCollectionFindOne, restCollectionInsertMany, setLastLineIndice } from '../../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
// only super-admins can set _updatedAt
const testSuperadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)

const createRestDataset = async (id: string, rest: Record<string, any> = {}) => {
  await testUser1.put(`/api/v1/datasets/${id}`, { isRest: true, title: id, rest, schema: [{ key: 'code', type: 'string' }] })
  await waitForFinalize(testUser1, id)
}

const readAllCodes = async (id: string) => {
  const read: string[] = []
  let url = `/api/v1/datasets/${id}/lines?size=1000&select=code`
  while (url) {
    const page = (await testUser1.get(url)).data
    read.push(...page.results.map((l: { code: string }) => l.code))
    url = page.results.length ? page.next : ''
  }
  return read
}

test.describe('REST datasets - line indices', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('Give the timestamp4 mode to a new dataset, with small indices', async () => {
    await createRestDataset('t4new')
    assert.equal((await getRawDataset('t4new')).rest.indiceMode, 'timestamp4')
    await testUser1.post('/api/v1/datasets/t4new/lines', { _id: 'l1', code: 'a' })
    const line = await restCollectionFindOne('t4new', { _id: 'l1' })
    // hundredths of a second since the creation times 1000: far below 2^53 and the integrity cap
    assert.ok(line._i > 0 && line._i < 10 ** 13, String(line._i))
  })

  test('Write a bulk bigger than a mongo bulk in order', async () => {
    await createRestDataset('t4big')
    const codes = Array.from({ length: 5000 }, (_, i) => String(i).padStart(4, '0'))
    const res = await testUser1.post('/api/v1/datasets/t4big/_bulk_lines', codes.map(code => ({ code })))
    assert.equal(res.data.nbErrors, 0)
    assert.equal(res.data.nbCreated, 5000)
    await waitForFinalize(testUser1, 't4big')
    assert.deepEqual(await readAllCodes('t4big'), codes.toReversed())
  })

  test('Accept concurrent bulks on one dataset', async () => {
    await createRestDataset('t4concurrent')
    const results = await Promise.all(Array.from({ length: 10 }, (_, b) =>
      testUser1.post('/api/v1/datasets/t4concurrent/_bulk_lines', Array.from({ length: 500 }, (_, i) => ({ code: `${b}-${i}` })))
    ))
    for (const res of results) {
      assert.equal(res.data.nbErrors, 0)
      assert.equal(res.data.nbCreated, 500)
    }
    await waitForFinalize(testUser1, 't4concurrent')
    assert.equal(new Set(await readAllCodes('t4concurrent')).size, 5000)
  })

  test('Write again the lines that collide with the indices of another process', async () => {
    await createRestDataset('t4collision')
    // this process ran 10 seconds ahead, and another process already wrote the 10 indices that follow
    const createdAt = new Date((await getRawDataset('t4collision')).createdAt).getTime()
    const ahead = (Math.floor((Date.now() - createdAt) / 10) + 1000) * 1000
    await setLastLineIndice('t4collision', ahead)
    await restCollectionInsertMany('t4collision', Array.from({ length: 10 }, (_, k) => ({
      _id: `other-${k}`, _i: ahead + 1 + k, code: 'other', _hash: 'other', _deleted: false
    })))

    const res = await testUser1.post('/api/v1/datasets/t4collision/_bulk_lines', Array.from({ length: 10 }, (_, i) => ({ _id: `l${i}`, code: String(i) })))
    assert.equal(res.data.nbErrors, 0)
    assert.equal(res.data.nbCreated, 10)
    assert.equal(await restCollectionCount('t4collision'), 20)
    // every line collided, then got the next reservation of this process, after its refused range
    for (let i = 0; i < 10; i++) {
      assert.equal((await restCollectionFindOne('t4collision', { _id: `l${i}` }))._i, ahead + 11 + i)
    }
    await waitForFinalize(testUser1, 't4collision')
  })

  test('Sort the lines written with a past _updatedAt at that date', async () => {
    await createRestDataset('t4past')
    await testUser1.post('/api/v1/datasets/t4past/lines', { _id: 'now', code: 'now' })
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    await testSuperadmin.post('/api/v1/datasets/t4past/_bulk_lines', [{ _id: 'past', code: 'past', _updatedAt: past }])
    const now = await restCollectionFindOne('t4past', { _id: 'now' })
    const old = await restCollectionFindOne('t4past', { _id: 'past' })
    assert.ok(old._i < now._i, `${old._i} before ${now._i}`)
    await waitForFinalize(testUser1, 't4past')
  })

  test('Keep the indice mode of a dataset through a patch of rest', async () => {
    await createRestDataset('t4patch')
    await testUser1.patch('/api/v1/datasets/t4patch', { rest: { history: true } })
    await waitForFinalize(testUser1, 't4patch')
    assert.equal((await getRawDataset('t4patch')).rest.indiceMode, 'timestamp4')
    await assert.rejects(testUser1.patch('/api/v1/datasets/t4patch', { rest: { indiceMode: 'timestamp3' } }), { status: 400 })
  })
})

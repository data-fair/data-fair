import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import FormData from 'form-data'
import { axiosAuth, clean, checkPendingTasks, anonymousAx, apiUrl } from '../../support/axios.ts'
import { waitForFinalize, datasetEsIndicesCount } from '../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const adminUser = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)

const upload = async (content: string, id?: string, params: any = {}) => {
  const form = new FormData()
  form.append('file', content, 'data.csv')
  const headers = { 'Content-Length': form.getLengthSync(), ...form.getHeaders() }
  const res = id
    ? await testUser1.post('/api/v1/datasets/' + id, form, { headers, params })
    : await testUser1.post('/api/v1/datasets', form, { headers })
  return res.data
}

const orphanWarning = async (id: string, draft = false) => {
  const diagnose = (await adminUser.get(`/api/v1/datasets/${id}/_diagnose`, { params: draft ? { draft: true } : {} })).data
  return diagnose.warnings.find((w: any) => w.code === 'OrphanIndices')
}

test.describe('orphan elasticsearch indices', () => {
  test.beforeEach(async () => { await clean() })
  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('the sweep deletes an index referenced by no alias and keeps the production and draft ones', async () => {
    const dataset = await upload('a,b\n1,2\n3,4\n')
    await waitForFinalize(testUser1, dataset.id)
    // a removed column is a breaking change: the draft stays pending, its index next to the production one
    await upload('a\n1\n', dataset.id, { draft: true })
    await waitForFinalize(testUser1, dataset.id)
    assert.equal(await datasetEsIndicesCount(dataset.id), 2)

    // the production and draft indices are not orphans of each other
    assert.equal(await orphanWarning(dataset.id), undefined)
    assert.equal(await orphanWarning(dataset.id, true), undefined)

    const { index: leaked } = (await anonymousAx.post(`${apiUrl}/api/v1/test-env/es-leak-index/${dataset.id}`)).data
    assert.deepEqual((await orphanWarning(dataset.id))?.details.orphans, [leaked])

    // within the grace period, nothing is deleted
    let deleted = (await anonymousAx.post(`${apiUrl}/api/v1/test-env/orphan-indices/run`, { datasetId: dataset.id })).data
    assert.deepEqual(deleted, [])
    assert.equal(await datasetEsIndicesCount(dataset.id), 3)

    deleted = (await anonymousAx.post(`${apiUrl}/api/v1/test-env/orphan-indices/run`, { datasetId: dataset.id, graceMs: 0 })).data
    assert.deepEqual(deleted, [{ index: leaked, datasetId: dataset.id, reason: 'no-alias' }])
    assert.equal(await datasetEsIndicesCount(dataset.id), 2)
    assert.equal(await orphanWarning(dataset.id), undefined)

    // both versions still answer
    assert.equal((await testUser1.get(`/api/v1/datasets/${dataset.id}/lines`)).data.total, 2)
    assert.equal((await testUser1.get(`/api/v1/datasets/${dataset.id}/lines`, { params: { draft: true } })).data.total, 1)
  })
})

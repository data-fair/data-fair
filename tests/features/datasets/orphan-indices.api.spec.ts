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

  test('the per-dataset diagnosis and the admin page share the states of the sweep', async () => {
    const dataset = await upload('a,b\n1,2\n3,4\n')
    await waitForFinalize(testUser1, dataset.id)
    const { index: leaked } = (await anonymousAx.post(`${apiUrl}/api/v1/test-env/es-leak-index/${dataset.id}`)).data

    // inside the grace period: pending, with the real delay
    const warning = await orphanWarning(dataset.id)
    assert.equal(warning.details.indices.length, 1)
    const [diag] = warning.details.indices
    assert.equal(diag.index, leaked)
    assert.equal(diag.state, 'pending')
    assert.equal(diag.reason, 'no-alias')
    assert.ok(diag.deleteInMs > 23 * 60 * 60 * 1000 && diag.deleteInMs <= 24 * 60 * 60 * 1000)
    assert.match(warning.message, /1 deleted automatically in 24h$/)

    const adminOrphans = async () => (await adminUser.get('/api/v1/admin/elasticsearch/diagnose')).data.orphanIndices
    let orphanIndices = await adminOrphans()
    assert.ok(orphanIndices.byState.pending['no-alias'].count >= 1)
    assert.ok(orphanIndices.byState.pending['no-alias'].storeBytes > 0)
    const item = orphanIndices.largest.items.find((i: any) => i.index === leaked)
    assert.ok(item, 'the leaked index is listed')
    assert.equal(item.datasetId, dataset.id)
    assert.equal(item.datasetTitle, dataset.title)
    assert.equal(item.state, 'pending')
    assert.equal(item.reason, 'no-alias')
    assert.equal(typeof item.ageMs, 'number')
    assert.ok(item.storeBytes > 0)
    // the aliased index of the dataset is not listed
    assert.equal(orphanIndices.largest.items.filter((i: any) => i.datasetId === dataset.id).length, 1)

    const deleted = (await anonymousAx.post(`${apiUrl}/api/v1/test-env/orphan-indices/run`, { datasetId: dataset.id, graceMs: 0 })).data
    assert.deepEqual(deleted.map((d: any) => d.index), [leaked])
    orphanIndices = await adminOrphans()
    assert.equal(orphanIndices.largest.items.find((i: any) => i.index === leaked), undefined)
    assert.equal(orphanIndices.lastSweep.nbDeleted, 1)
    assert.equal(orphanIndices.lastSweep.refused, null)
    assert.deepEqual(orphanIndices.lastSweep.failures, [])
    assert.ok(new Date(orphanIndices.lastSweep.at).getTime() > Date.now() - 60_000)
  })
})

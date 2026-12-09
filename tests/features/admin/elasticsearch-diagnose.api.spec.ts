import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks } from '../../support/axios.ts'
import { waitForFinalize, sendDataset, patchRawDataset, clearDatasetCache } from '../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const adminUser = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)

test.describe('admin/elasticsearch/diagnose', () => {
  test.beforeEach(async () => { await clean() })
  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('non-admin user gets 403', async () => {
    const res = await testUser1.get('/api/v1/admin/elasticsearch/diagnose', { validateStatus: () => true })
    assert.equal(res.status, 403)
  })

  test('admin gets a populated payload with the seeded dataset reachable', async () => {
    await testUser1.post('/api/v1/datasets/esdiag-1', {
      isRest: true,
      title: 'esdiag-1',
      schema: [{ key: 'attr1', type: 'string' }]
    })
    await testUser1.post('/api/v1/datasets/esdiag-1/_bulk_lines', [{ attr1: 'a' }])
    await waitForFinalize(testUser1, 'esdiag-1')

    const res = await adminUser.get('/api/v1/admin/elasticsearch/diagnose')
    assert.equal(res.status, 200)
    const body = res.data

    assert.ok(body.cluster, 'cluster section present')
    assert.ok(['green', 'yellow', 'red'].includes(body.cluster.status))
    assert.ok(Array.isArray(body.nodes))
    assert.ok(body.nodes.length >= 1, 'at least one node')
    for (const n of body.nodes) {
      // null only if the cluster settings call failed entirely
      assert.ok(n.maxShardsPerNode == null || typeof n.maxShardsPerNode === 'number')
      // the fields of the nodes stats the memory diagnosis relies on, as a real ES returns them
      assert.ok(n.parentBreaker.limitBytes > 0)
      assert.equal(typeof n.parentBreaker.estimatedBytes, 'number')
      assert.equal(typeof n.oldGc.count, 'number')
      assert.equal(typeof n.indexingPressure.coordinatingRejections, 'number')
    }
    assert.ok(body.longTasks)
    assert.ok(body.longTasks.search)
    assert.ok(Array.isArray(body.longTasks.search.items))
    assert.equal(typeof body.longTasks.search.totalCount, 'number')
    assert.equal(typeof body.longTasks.search.truncated, 'boolean')
    assert.ok(body.longTasks.other)
    assert.ok(Array.isArray(body.longTasks.other.items))
    assert.equal(typeof body.longTasks.other.totalCount, 'number')
    assert.equal(typeof body.longTasks.other.truncated, 'boolean')
    assert.ok(Array.isArray(body.unassignedShards))

    assert.ok(body.indicesSummary)
    assert.ok(body.indicesSummary.nbDataFairIndices >= 1, 'at least one data-fair index')
    assert.ok(body.indicesSummary.nbDatasetsWithIndex >= 1)
    assert.ok(body.indicesSummary.nbDatasetsInMongo >= 1)

    assert.ok(body.datasetsWithEsWarnings)
    assert.equal(typeof body.datasetsWithEsWarnings.count, 'number')

    assert.ok(Array.isArray(body.errors))
  })

  test('lists the REST datasets whose index predates the _bytes mapping, until they are reindexed', async () => {
    await testUser1.put('/api/v1/datasets/esdiag-legacy', {
      isRest: true,
      title: 'esdiag-legacy',
      schema: [{ key: 'attr1', type: 'string' }]
    })
    await testUser1.post('/api/v1/datasets/esdiag-legacy/_bulk_lines', [{ attr1: 'a' }])
    await waitForFinalize(testUser1, 'esdiag-legacy')
    // a file dataset never carries the marker before its first full reindex, it is not concerned
    const fileDataset = await sendDataset('datasets/dataset1.csv', testUser1)

    // the listing is global while clean() only removes test_* owned data: a dev database seeded with
    // dev data or used by hand holds unrelated REST datasets predating the marker, so restrict
    // the assertions to the datasets this test owns
    const ourIds = ['esdiag-legacy', fileDataset.id]
    const listed = async () => (await adminUser.get('/api/v1/admin/elasticsearch/diagnose')).data.restDatasetsWithoutLineBytes.results
      .map((d: any) => d.id)
      .filter((id: string) => ourIds.includes(id))
    assert.deepEqual(await listed(), [])

    await patchRawDataset('esdiag-legacy', { $unset: { _esLineBytes: 1 } })
    await clearDatasetCache()
    assert.deepEqual(await listed(), ['esdiag-legacy'])

    await adminUser.post('/api/v1/datasets/esdiag-legacy/_reindex')
    await waitForFinalize(testUser1, 'esdiag-legacy')
    assert.deepEqual(await listed(), [])
  })

  test('lists the datasets whose prepared tiles are in the legacy layout, until they are reindexed', async () => {
    const geom = { key: 'geom', type: 'string', 'x-refersTo': 'https://purl.org/geojson/vocab#geometry' }
    const line = { geom: JSON.stringify({ type: 'Point', coordinates: [2, 48] }) }
    for (const [id, capabilities] of [['esdiag-vt', { vtPrepare: true }], ['esdiag-novt', undefined]] as const) {
      await testUser1.put('/api/v1/datasets/' + id, { isRest: true, title: id, schema: [{ ...geom, 'x-capabilities': capabilities }] })
      await testUser1.post(`/api/v1/datasets/${id}/_bulk_lines`, [line])
      await waitForFinalize(testUser1, id)
    }

    // the listing is global: restrict the assertions to the datasets this test owns
    const ourIds = ['esdiag-vt', 'esdiag-novt']
    const listed = async () => (await adminUser.get('/api/v1/admin/elasticsearch/diagnose')).data.datasetsWithLegacyPreparedTiles.results
      .map((d: any) => d.id)
      .filter((id: string) => ourIds.includes(id))
    assert.deepEqual(await listed(), [])

    // a dataset without prepared tiles is not concerned, whatever the generation of its index
    for (const id of ourIds) await patchRawDataset(id, { $unset: { '_indexShape.vtPreparedByKey': 1 } })
    await clearDatasetCache()
    assert.deepEqual(await listed(), ['esdiag-vt'])

    await adminUser.post('/api/v1/datasets/esdiag-vt/_reindex')
    await waitForFinalize(testUser1, 'esdiag-vt')
    assert.deepEqual(await listed(), [])
  })
})

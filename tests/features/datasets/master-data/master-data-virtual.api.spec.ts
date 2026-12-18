// virtual datasets built on the master data of another account: the "Virtual datasets creation"
// box opens a dataset to them, their indexed volume is billed unless the owner grants the consumer free use

import { test } from '../../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks } from '../../../support/axios.ts'
import { waitForFinalize, doAndWaitForFinalize } from '../../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
// owner of the master data, admin of test_datafair_org1 whose partners are test_datafair_org2 and test_datafair_org3
const org1 = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
// admin of test_datafair_org2
const org2 = await axiosAuth('test_datafair_user5@test.com', 'test_datafair_org2')
// a personal account, neither the owner nor a partner
const user2 = await axiosAuth('test_datafair_user2@test.com')
const testSuperadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)

const lines = [{ str1: 'LINE1' }, { str1: 'LINE2' }, { str1: 'LINE3' }, { str1: 'LINE4' }]

const initMaster = async (masterData: any, id = 'master', ax = org1) => {
  await ax.put('/api/v1/datasets/' + id, { isRest: true, title: id, schema: [{ key: 'str1', type: 'string' }], masterData })
  await ax.put(`/api/v1/datasets/${id}/permissions`, [{ classes: ['read', 'list'] }])
  await ax.post(`/api/v1/datasets/${id}/_bulk_lines`, lines)
  return await waitForFinalize(ax, id)
}

// free use of the data of test_datafair_org1, set in its settings by a superadmin
const setGrants = (grants: any[]) => testSuperadmin.patch('/api/v1/settings/organization/test_datafair_org1', { freeVirtualDatasets: grants })

const createVirtual = async (ax: any, children: string[], filters?: any[]) => {
  const res = await ax.post('/api/v1/datasets', { isVirtual: true, title: 'virtual', virtual: { children, filters }, schema: [{ key: 'str1' }] })
  return await waitForFinalize(ax, res.data.id)
}

test.describe('master data - virtual datasets on the master data of another account', () => {
  test.beforeEach(async () => {
    // chains of dataset finalizations on a single worker slot: 90 s per test, hooks included
    test.slow()
    await clean()
    await setGrants([])
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('the indexed volume is billed to other accounts unless the owner grants them free use', async () => {
    const master = await initMaster({ virtualDatasets: { active: true } })
    const size = master.storage.indexed.size
    assert.ok(size > 0)

    await setGrants([{ id: 'test_datafair_org2', name: 'Test Org 2', all: true }])

    // same account: free
    assert.equal((await createVirtual(org1, ['master'])).storage.indexed.size, 0)
    // granted all the data of the owner: free
    const grantedVirtual = await createVirtual(org2, ['master'])
    assert.equal(grantedVirtual.storage.indexed.size, 0)
    // another account: 100 % of the exposed part
    const full = await createVirtual(user2, ['master'])
    assert.equal(full.storage.size, 0)
    assert.equal(full.storage.indexed.size, size)
    const half = await createVirtual(user2, ['master'], [{ key: 'str1', values: ['LINE1', 'LINE2'] }])
    assert.equal(half.storage.indexed.size, Math.round(size / 2))

    // the virtual datasets count in the indexed volume of their owner, and 1 each in nb_datasets
    const limits = (await user2.get('/api/v1/limits/user/test_datafair_user2')).data
    assert.equal(limits.indexed_bytes.consumption, size + Math.round(size / 2))
    assert.equal(limits.nb_datasets.consumption, 2)

    // a grant on other datasets bills it, a grant naming it makes it free again
    const billed = await doAndWaitForFinalize(org2, grantedVirtual.id, () =>
      setGrants([{ id: 'test_datafair_org2', name: 'Test Org 2', datasets: [{ id: 'other', title: 'other' }] }]))
    assert.equal(billed.storage.indexed.size, size)
    const free = await doAndWaitForFinalize(org2, grantedVirtual.id, () =>
      setGrants([{ id: 'test_datafair_org2', name: 'Test Org 2', datasets: [{ id: 'master', title: 'master' }] }]))
    assert.equal(free.storage.indexed.size, 0)
  })

  test('a dataset of another account without the box is refused as a new child', async () => {
    await initMaster({}, 'closed')
    await initMaster({ virtualDatasets: { active: true } }, 'open')

    await assert.rejects(user2.post('/api/v1/datasets', { isVirtual: true, title: 'virtual', virtual: { children: ['closed'] } }),
      (err: any) => err.status === 400 && err.data.includes('closed'))
    const virtual = await createVirtual(user2, ['open'])
    await assert.rejects(user2.patch(`/api/v1/datasets/${virtual.id}`, { virtual: { children: ['open', 'closed'] } }),
      (err: any) => err.status === 400)

    // the owner's own datasets need no box
    await createVirtual(org1, ['closed'])

    // unchecking the box later does not break the existing virtual datasets, still billed
    const refreshed = await doAndWaitForFinalize(user2, virtual.id, () => org1.patch('/api/v1/datasets/open', { masterData: {} }))
    assert.equal(refreshed.storage.indexed.size, (await org1.get('/api/v1/datasets/open')).data.storage.indexed.size)
    assert.equal((await user2.get(`/api/v1/datasets/${virtual.id}/lines`)).data.total, 4)
    // but it cannot be added as a new source any more
    await initMaster({}, 'own', user2)
    const other = await createVirtual(user2, ['own'])
    await assert.rejects(user2.patch(`/api/v1/datasets/${other.id}`, { virtual: { children: ['own', 'open'] } }),
      (err: any) => err.status === 400)
  })

  test('free use and the visibility to all are set by a superadmin only', async () => {
    const grants = [{ id: 'test_datafair_org4', name: 'Test Org 4', all: true }]
    const settingsUrl = '/api/v1/settings/organization/test_datafair_org1'
    await assert.rejects(org1.patch(settingsUrl, { freeVirtualDatasets: grants }), (err: any) => err.status === 403)
    await setGrants(grants)
    // the settings page of the organization admin leaves them out: they keep their value
    const { freeVirtualDatasets, ...settings } = (await org1.get(settingsUrl)).data
    await org1.put(settingsUrl, settings)
    assert.deepEqual((await org1.get(settingsUrl)).data.freeVirtualDatasets, grants)
    // and sending them unchanged is accepted
    await org1.patch(settingsUrl, { freeVirtualDatasets })

    await testUser1.put('/api/v1/datasets/user-master', { isRest: true, title: 'user master', schema: [{ key: 'str1', type: 'string' }] })
    const masterData = async () => (await testUser1.get('/api/v1/datasets/user-master')).data.masterData
    await assert.rejects(testUser1.patch('/api/v1/datasets/user-master', { masterData: { visibleToAll: true } }), (err: any) => err.status === 403)
    await assert.rejects(testUser1.post('/api/v1/datasets', { isRest: true, title: 'other', masterData: { visibleToAll: true } }), (err: any) => err.status === 403)
    await testSuperadmin.patch('/api/v1/datasets/user-master', { masterData: { virtualDatasets: { active: true }, visibleToAll: true } })
    await testUser1.patch('/api/v1/datasets/user-master', { masterData: { virtualDatasets: { active: true }, standardSchema: { active: true } } })
    assert.deepEqual(await masterData(), { virtualDatasets: { active: true }, standardSchema: { active: true }, visibleToAll: true })
  })

  test('the selectors list the master data of the account, of the organizations it is shared with, or visible to all', async () => {
    await initMaster({ virtualDatasets: { active: true } }, 'own-master', org2)
    await initMaster({ virtualDatasets: { active: true }, shareOrgs: [{ id: 'test_datafair_org2', name: 'Test Org 2' }] }, 'shared-master')
    await initMaster({ virtualDatasets: { active: true } }, 'other-master')
    const ids = async (ax: any) => (await ax.get('/api/v1/datasets', { params: { masterData: 'virtualDatasets', select: 'id' } })).data.results.map((d: any) => d.id).sort()
    assert.deepEqual(await ids(org2), ['own-master', 'shared-master'])
    assert.deepEqual(await ids(user2), [])

    await testSuperadmin.patch('/api/v1/datasets/other-master', { masterData: { virtualDatasets: { active: true }, visibleToAll: true } })
    assert.deepEqual(await ids(org2), ['other-master', 'own-master', 'shared-master'])
    assert.deepEqual(await ids(user2), ['other-master'])

    // the list only narrows what can be read: a dataset outside of it can still be used, and is billed
    assert.equal((await createVirtual(user2, ['shared-master'])).storage.indexed.size, (await org1.get('/api/v1/datasets/shared-master')).data.storage.indexed.size)
  })

  test('a grant may list a virtual dataset of the path, and covers the data of its giver only', async () => {
    // a physical dataset without the box, exposed through a virtual dataset of the same owner that has it
    await initMaster({}, 'physical')
    const entry = (await org1.post('/api/v1/datasets', {
      isVirtual: true,
      title: 'entry',
      virtual: { children: ['physical'], filters: [{ key: 'str1', values: ['LINE1', 'LINE2'] }] },
      schema: [{ key: 'str1' }],
      masterData: { virtualDatasets: { active: true } }
    })).data
    await waitForFinalize(org1, entry.id)
    await org1.put(`/api/v1/datasets/${entry.id}/permissions`, [{ classes: ['read', 'list'] }])
    await setGrants([{ id: 'test_datafair_org2', name: 'Test Org 2', datasets: [{ id: entry.id, title: 'entry' }] }])
    const physicalSize = (await org1.get('/api/v1/datasets/physical')).data.storage.indexed.size

    assert.equal((await createVirtual(org2, [entry.id])).storage.indexed.size, 0)
    assert.equal((await createVirtual(user2, [entry.id])).storage.indexed.size, Math.round(physicalSize / 2))

    // test_datafair_org2 opens its own virtual dataset to others: the grant it received is not theirs
    const org2Virtual = (await org2.post('/api/v1/datasets', {
      isVirtual: true, title: 'org2 virtual', virtual: { children: [entry.id] }, schema: [{ key: 'str1' }], masterData: { virtualDatasets: { active: true } }
    })).data
    await waitForFinalize(org2, org2Virtual.id)
    await org2.put(`/api/v1/datasets/${org2Virtual.id}/permissions`, [{ classes: ['read', 'list'] }])
    assert.equal((await createVirtual(user2, [org2Virtual.id])).storage.indexed.size, Math.round(physicalSize / 2))
  })

  test('the filters of an intermediate virtual child prorate the billed share', async () => {
    const master = await initMaster({ virtualDatasets: { active: true } })
    const child = await createVirtual(user2, ['master'], [{ key: 'str1', values: ['LINE1', 'LINE2'] }])
    assert.equal(child.count, 2)
    const parent = await createVirtual(user2, [child.id])
    assert.equal(parent.count, 2)
    assert.equal(parent.storage.indexed.size, Math.round(master.storage.indexed.size / 2))
    assert.equal(child.storage.indexed.size, Math.round(master.storage.indexed.size / 2))
  })

  // a REST dataset created with no data is finalized synchronously, without `count`: the exposed
  // fraction must resolve to 0, not NaN (null once serialized)
  test('a master-data child with no rows does not poison the virtual dataset storage with NaN', async () => {
    const master = await doAndWaitForFinalize(org1, 'master', () => org1.put('/api/v1/datasets/master', {
      isRest: true,
      title: 'master',
      schema: [{ key: 'str1', type: 'string' }],
      masterData: { virtualDatasets: { active: true } }
    }))
    assert.equal(master.count, undefined)
    await org1.put('/api/v1/datasets/master/permissions', [{ classes: ['read'] }])
    assert.equal((await createVirtual(user2, ['master'])).storage.indexed.size, 0)
  })

  test('the sources of virtual datasets and of editable datasets are listed from the datasets', async () => {
    await initMaster({ virtualDatasets: { active: true } }, 'virtual-source')
    await initMaster({ standardSchema: { active: true } }, 'standard-source')
    await initMaster({}, 'neither')
    const ids = async (masterData: string) => (await org1.get('/api/v1/datasets', { params: { masterData, select: 'id' } })).data.results.map((d: any) => d.id).sort()
    assert.deepEqual(await ids('virtualDatasets'), ['virtual-source'])
    assert.deepEqual(await ids('standardSchema'), ['standard-source'])
    await assert.rejects(user2.get('/api/v1/datasets', { params: { masterData: 'other' } }), (err: any) => err.status === 400)

    // only the datasets with enrichment searches keep a remote service
    const remoteServices = (await testSuperadmin.get('/api/v1/remote-services', { params: { showAll: true, select: 'id' } })).data.results.map((r: any) => r.id)
    assert.ok(!remoteServices.includes('dataset:standard-source'))
    assert.ok(!remoteServices.includes('dataset:virtual-source'))
  })

  // Regression test for a row leak through the local master-data bulk-search path
  // (api/src/datasets/utils/master-data.ts bulkSearchStreams): a virtual dataset used as
  // master-data can itself have a virtual child that carries static `virtual.filters`. The
  // local extension path (extensions.ts reads the master dataset straight from mongo, bypassing
  // readDataset/getDataset which normally resolves `descendants` and their scoped filters)
  // must still enforce that child's filters, or rows it is meant to hide leak into extension output.
  test('static filters of an intermediate virtual child are enforced through the local master-data extension path', async () => {
    const ax = testUser1

    // the "code" field carries a concept so the extension mechanism can match it against the
    // slave's own "code" field (extensions require a shared x-refersTo concept, not just a key)
    const codeConcept = 'http://www.datatourisme.fr/ontology/core/1.0/#siret'
    const codeProperty = { key: 'code', type: 'string', 'x-refersTo': codeConcept }

    // physical source with a row that must stay hidden behind the filtered virtual child
    const source = (await ax.post('/api/v1/datasets', {
      isRest: true,
      title: 'leak source',
      schema: [
        codeProperty,
        { key: 'category', type: 'string' },
        { key: 'label', type: 'string' }
      ]
    })).data
    await ax.post(`/api/v1/datasets/${source.id}/_bulk_lines`, [
      { code: 'A', category: 'visible', label: 'Row A' },
      { code: 'B', category: 'hidden', label: 'Row B' }
    ])
    await waitForFinalize(ax, source.id)

    // intermediate virtual child scoping out the "hidden" category via a static filter
    const filteredChild = (await ax.post('/api/v1/datasets', {
      isVirtual: true,
      title: 'filtered child',
      virtual: { children: [source.id], filters: [{ key: 'category', values: ['visible'] }] },
      schema: [{ key: 'code' }, { key: 'category' }, { key: 'label' }]
    })).data
    await waitForFinalize(ax, filteredChild.id)

    // the master-data virtual dataset, exposing a bulk-search on "code"
    const master = (await ax.post('/api/v1/datasets', {
      isVirtual: true,
      title: 'leak master',
      virtual: { children: [filteredChild.id] },
      schema: [codeProperty, { key: 'category', type: 'string' }, { key: 'label', type: 'string' }],
      masterData: {
        bulkSearchs: [{
          id: 'code',
          title: 'Fetch by code',
          description: '',
          input: [{ type: 'equals', property: codeProperty }]
        }]
      }
    })).data
    await waitForFinalize(ax, master.id)

    const remoteService = (await testSuperadmin.get('/api/v1/remote-services/dataset:' + master.id, { params: { showAll: true } })).data
    assert.ok(remoteService)

    // REST slave asking for both the visible ("A") and the hidden ("B") code
    await ax.put('/api/v1/datasets/leak-slave', {
      isRest: true,
      title: 'leak slave',
      schema: [codeProperty],
      extensions: [{
        active: true,
        type: 'remoteService',
        remoteService: remoteService.id,
        action: 'masterData_bulkSearch_code',
        select: ['label']
      }]
    })
    await ax.post('/api/v1/datasets/leak-slave/_bulk_lines', [{ code: 'A' }, { code: 'B' }])
    await waitForFinalize(ax, 'leak-slave')

    const results = (await ax.get('/api/v1/datasets/leak-slave/lines')).data.results
    const rowA = results.find((r: any) => r.code === 'A')
    const rowB = results.find((r: any) => r.code === 'B')
    assert.equal(rowA['_code.label'], 'Row A')
    // "B" only exists in the source dataset behind the "hidden" category, scoped out by the
    // filtered virtual child: the bulk-search must not find it, and must never leak "Row B"
    assert.ok(!rowB['_code.label'], JSON.stringify(rowB))
    assert.ok(rowB['_code._error'], JSON.stringify(rowB))
  })
})

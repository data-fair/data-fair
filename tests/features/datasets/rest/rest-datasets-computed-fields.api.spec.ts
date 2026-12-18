// A line read through GET /lines/{lineId} carries the fields the server computes beside its columns
// (_i, _updatedAt, _updatedBy, extension results): a client sending it back, as a form loaded with the
// line does, has them ignored instead of refused.

import { test } from '../../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks } from '../../../support/axios.ts'
import { setupMockRoute, clearMockRoutes, waitForFinalize } from '../../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const testSuperadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)

const createDataset = async () => {
  await setupMockRoute({ path: '/geocoder/coords', ndjsonEcho: { fields: { lat: 10, lon: 20, matchLevel: 'match' } } })
  const ds = (await testUser1.post('/api/v1/datasets', {
    isRest: true,
    title: 'rest computed fields',
    rest: { storeUpdatedBy: true },
    schema: [
      { key: 'nom', type: 'string' },
      { key: 'adr', type: 'string', 'x-refersTo': 'http://schema.org/address' },
      { key: 'n', type: 'integer' }
    ],
    extensions: [
      // mandatory: extended in the write request, so the line read just after holds the results
      { active: true, mandatory: true, type: 'remoteService', remoteService: 'geocoder-koumoul', action: 'postCoords' },
      { active: true, type: 'exprEval', expr: 'n * 2', property: { key: 'double', type: 'integer' } }
    ]
  })).data
  return ds
}

test.describe('REST datasets - fields the server computes', () => {
  test.beforeEach(async () => {
    await clean()
    await clearMockRoutes()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('a line read is written back unchanged by PUT, its computed fields ignored', async () => {
    const ds = await createDataset()
    await testUser1.post(`/api/v1/datasets/${ds.id}/lines`, { _id: 'l1', nom: 'Dojo', adr: 'somewhere', n: 2 })
    await waitForFinalize(testUser1, ds.id)
    const read = (await testUser1.get(`/api/v1/datasets/${ds.id}/lines/l1`)).data
    for (const key of ['_i', '_updatedAt', '_updatedBy', '_coords', 'double']) assert.ok(read[key] !== undefined, `the read line has ${key}`)

    // sent back untouched: accepted, and nothing changed (an unchanged line answers 304)
    const unchanged = await testUser1.put(`/api/v1/datasets/${ds.id}/lines/l1`, read, { validateStatus: () => true })
    assert.equal(unchanged.status, 304)
    // sent back with one column changed: written
    const res = await testUser1.put(`/api/v1/datasets/${ds.id}/lines/l1`, { ...read, nom: 'Dojo 1' })
    assert.equal(res.status, 200)
    await waitForFinalize(testUser1, ds.id)
    const after = (await testUser1.get(`/api/v1/datasets/${ds.id}/lines/l1`)).data
    assert.equal(after.nom, 'Dojo 1')
    assert.equal(after.adr, 'somewhere')
    assert.deepEqual(after._coords, read._coords)
    assert.equal(after.double, 4)
    assert.equal(after._updatedBy, read._updatedBy)

    // a value sent for a computed column is not the stored one: the server computes it
    await testUser1.put(`/api/v1/datasets/${ds.id}/lines/l1`, { ...read, nom: 'Dojo 2', double: 99, _i: 1 })
    await waitForFinalize(testUser1, ds.id)
    assert.equal((await testUser1.get(`/api/v1/datasets/${ds.id}/lines/l1`)).data.double, 4)
  })

  test('POST /lines and a bulk line carrying computed fields are written', async () => {
    const ds = await createDataset()
    await testUser1.post(`/api/v1/datasets/${ds.id}/lines`, { _id: 'l1', nom: 'Dojo', adr: 'somewhere', n: 2 })
    await waitForFinalize(testUser1, ds.id)
    const read = (await testUser1.get(`/api/v1/datasets/${ds.id}/lines/l1`)).data

    const res = await testUser1.post(`/api/v1/datasets/${ds.id}/lines`, { ...read, nom: 'Dojo 2' })
    assert.equal(res.status, 200)

    const bulk = (await testUser1.post(`/api/v1/datasets/${ds.id}/_bulk_lines`, [
      { _id: 'l2', nom: 'Gymnase', adr: 'elsewhere', n: 3, _i: 12, _rand: 5, _updatedAt: '2020-01-01T00:00:00.000Z', _updatedBy: 'someone', _updatedByName: 'Someone', _coords: { lat: 1 } }
    ])).data
    assert.equal(bulk.nbOk, 1, JSON.stringify(bulk))
    assert.equal(bulk.nbErrors, 0)
    await waitForFinalize(testUser1, ds.id)
    const l2 = (await testUser1.get(`/api/v1/datasets/${ds.id}/lines/l2`)).data
    assert.equal(l2.nom, 'Gymnase')
    assert.notEqual(l2._updatedAt, '2020-01-01T00:00:00.000Z')
    assert.notEqual(l2._updatedBy, 'someone')
    assert.equal(l2._coords.lat, 10)
    assert.equal((await testUser1.get(`/api/v1/datasets/${ds.id}/lines/l1`)).data.nom, 'Dojo 2')
  })

  test('the owner of a line sent back unchanged is kept', async () => {
    const ds = (await testUser1.post('/api/v1/datasets', {
      isRest: true,
      title: 'rest computed fields owner',
      rest: { lineOwnership: true },
      schema: [{ key: 'nom', type: 'string' }]
    })).data
    await testUser1.post(`/api/v1/datasets/${ds.id}/lines`, { _id: 'l1', nom: 'Dojo', _owner: 'user:test_datafair_user2', _ownerName: 'User 2' })
    await waitForFinalize(testUser1, ds.id)
    const read = (await testUser1.get(`/api/v1/datasets/${ds.id}/lines/l1`)).data
    assert.equal(read._owner, 'user:test_datafair_user2')
    const res = await testUser1.put(`/api/v1/datasets/${ds.id}/lines/l1`, { ...read, nom: 'Dojo 2' })
    assert.equal(res.status, 200)
    await waitForFinalize(testUser1, ds.id)
    const after = (await testUser1.get(`/api/v1/datasets/${ds.id}/lines/l1`)).data
    assert.equal(after.nom, 'Dojo 2')
    assert.equal(after._owner, 'user:test_datafair_user2')
    assert.equal(after._ownerName, 'User 2')
  })

  test('a superadmin sending back the stored date does not re-stamp the line with it', async () => {
    const ax = testSuperadmin
    const ds = (await ax.post('/api/v1/datasets', { isRest: true, title: 'rest computed fields admin', schema: [{ key: 'nom', type: 'string' }] })).data
    await ax.post(`/api/v1/datasets/${ds.id}/lines`, { _id: 'l1', nom: 'Dojo' })
    await waitForFinalize(ax, ds.id)
    const read = (await ax.get(`/api/v1/datasets/${ds.id}/lines/l1`)).data
    await new Promise(resolve => setTimeout(resolve, 20))
    await ax.put(`/api/v1/datasets/${ds.id}/lines/l1`, { ...read, nom: 'Dojo 2' })
    await waitForFinalize(ax, ds.id)
    const after = (await ax.get(`/api/v1/datasets/${ds.id}/lines/l1`)).data
    assert.equal(after.nom, 'Dojo 2')
    assert.ok(new Date(after._updatedAt) > new Date(read._updatedAt), `${after._updatedAt} after ${read._updatedAt}`)
    // another date is still a superadmin's way to rewrite history
    const older = '2020-01-01T00:00:00.000Z'
    await ax.put(`/api/v1/datasets/${ds.id}/lines/l1`, { ...after, nom: 'Dojo 3', _updatedAt: older })
    await waitForFinalize(ax, ds.id)
    assert.equal(new Date((await ax.get(`/api/v1/datasets/${ds.id}/lines/l1`)).data._updatedAt).getTime(), new Date(older).getTime())
  })
})

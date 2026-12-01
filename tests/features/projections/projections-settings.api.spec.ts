// Per-organization selection of the map projections offered by the editor
import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks, anonymousAx, apiUrl } from '../../support/axios.ts'

const admin = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
const member = await axiosAuth('test_datafair_user4@test.com', 'test_datafair_org1')
const org = '/api/v1/settings/organization/test_datafair_org1'

test.describe('projections settings', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('default list', async () => {
    const res = await member.get(`${org}/projections`)
    assert.equal(res.data.length, 18)
    assert.equal(res.data[0].code, 'EPSG:27572')
  })

  test('any authenticated user reads the list, anonymous refused', async () => {
    const other = await axiosAuth('test_datafair_user1@test.com')
    const res = await other.get(`${org}/projections`)
    assert.equal(res.data.length, 18)
    await assert.rejects(anonymousAx.get(`${apiUrl}${org}/projections`), { status: 401 })
  })

  test('selection replaces', async () => {
    await admin.patch(org, { projections: ['EPSG:3943', 'EPSG:2154'] })
    const res = await member.get(`${org}/projections`)
    assert.deepEqual(res.data.map((p: any) => p.code), ['EPSG:3943', 'EPSG:2154'])
    assert.ok(res.data[0].title)
  })

  test('empty means default', async () => {
    await admin.patch(org, { projections: ['EPSG:3943'] })
    await admin.patch(org, { projections: [] })
    const res = await member.get(`${org}/projections`)
    assert.equal(res.data.length, 18)
  })

  test('unknown rejected', async () => {
    await assert.rejects(admin.patch(org, { projections: ['EPSG:999999'] }), { status: 400 })
  })

  test('department inherits', async () => {
    await admin.patch(org, { projections: ['EPSG:3943'] })
    const dep = await axiosAuth('test_datafair_user4@test.com', 'test_datafair_org1')
    dep.setOrg('test_datafair_org1', 'dep1')
    const res = await dep.get(`${org}:dep1/projections`)
    assert.deepEqual(res.data.map((p: any) => p.code), ['EPSG:3943'])
  })

  test('stale code skipped', async () => {
    await admin.patch(org, { projections: ['EPSG:2154'] })
    await anonymousAx.post(`${apiUrl}/api/v1/test-env/settings-update-one`, {
      filter: { type: 'organization', id: 'test_datafair_org1', department: { $exists: false } },
      update: { $set: { projections: ['EPSG:2154', 'EPSG:999999'] } }
    })
    const res = await member.get(`${org}/projections`)
    assert.deepEqual(res.data.map((p: any) => p.code), ['EPSG:2154'])
  })
})

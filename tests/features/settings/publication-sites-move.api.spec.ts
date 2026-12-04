import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, anonymousAx, clean, checkPendingTasks, config, apiUrl } from '../../support/axios.ts'

const settingsUrl = `${apiUrl}/api/v1/settings`
const secretHeaders = { headers: { 'x-secret-key': config.secretKeys.portals } }

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const testUser1Org = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
const testUser4Org = await axiosAuth('test_datafair_user4@test.com', 'test_datafair_org1')

const portal = { type: 'data-fair-portals', id: 'portal-move', url: 'http://portal-move.com', title: 'Portal move' }
const ref = `${portal.type}:${portal.id}`

// every copy of the site in the organization, with the department that holds it
const orgSites = async () => {
  const sites = (await testUser1Org.get('/api/v1/settings/organization/test_datafair_org1:*/publication-sites')).data
  return sites.filter((s: any) => s.id === portal.id).map((s: any) => s.department ?? null)
}

test.describe('moving a publication site inside its organization', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('a move keeps the publications of datasets and applications', async () => {
    await testUser1Org.post('/api/v1/settings/organization/test_datafair_org1/publication-sites', portal)
    const dataset = (await testUser1Org.post('/api/v1/datasets', { isRest: true, title: 'published dataset', schema: [] })).data
    await testUser1Org.patch(`/api/v1/datasets/${dataset.id}`, { publicationSites: [ref] })

    const res = await anonymousAx.post(`${settingsUrl}/organization/test_datafair_org1:dep1/publication-sites/move`, portal, secretHeaders)
    assert.equal(res.data.created, true)
    assert.deepEqual(res.data.subscriptions[0].sender, { type: 'organization', id: 'test_datafair_org1', department: 'dep1' })
    assert.deepEqual(await orgSites(), ['dep1'])
    assert.deepEqual((await testUser1Org.get(`/api/v1/datasets/${dataset.id}`)).data.publicationSites, [ref])

    await testUser1Org.post('/api/v1/settings/organization/test_datafair_org1/publication-sites/move', portal)
    assert.deepEqual(await orgSites(), [null])
    assert.deepEqual((await testUser1Org.get(`/api/v1/datasets/${dataset.id}`)).data.publicationSites, [ref])
  })

  test('a move removes the copies left in other departments', async () => {
    for (const owner of ['test_datafair_org1', 'test_datafair_org1:dep1', 'test_datafair_org1:dep2']) {
      await anonymousAx.post(`${settingsUrl}/organization/${owner}/publication-sites`, portal, secretHeaders)
    }
    const res = await anonymousAx.post(`${settingsUrl}/organization/test_datafair_org1:dep2/publication-sites/move`, portal, secretHeaders)
    assert.equal(res.data.created, false)
    assert.deepEqual(await orgSites(), ['dep2'])
  })

  test('a move needs an admin of the organization root', async () => {
    await assert.rejects(testUser4Org.post('/api/v1/settings/organization/test_datafair_org1:dep1/publication-sites/move', portal),
      (err: any) => err.status === 403)
    await assert.rejects(testUser1.post('/api/v1/settings/organization/test_datafair_org1:dep1/publication-sites/move', portal),
      (err: any) => err.status === 403)
    await assert.rejects(anonymousAx.post(`${settingsUrl}/user/test_datafair_user1/publication-sites/move`, portal, secretHeaders),
      (err: any) => err.status === 400)
    assert.deepEqual(await orgSites(), [])
  })
})

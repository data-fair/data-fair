import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth as _axiosAuth } from '@data-fair/lib-node/axios-auth.js'
import { axiosAuth, anonymousAx, clean, checkPendingTasks, config, apiUrl, baseURL, directoryUrl } from '../../support/axios.ts'

const settingsUrl = `${apiUrl}/api/v1/settings`
const secretHeaders = { headers: { 'x-secret-key': config.secretKeys.portals } }

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const testUser1Org = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
// admin of dep1 and of dep2, not of the organization root
const testUser4Dep1 = await _axiosAuth({ email: 'test_datafair_user4@test.com', password: 'passwd', directoryUrl, org: 'test_datafair_org1', dep: 'dep1', axiosOpts: { baseURL, headers: { 'x-cache-bypass': '1' } } })

const portal = { type: 'data-fair-portals', id: 'portal-move', url: 'http://portal-move.com', title: 'Portal move' }
const ref = `${portal.type}:${portal.id}`
const org = { type: 'organization', id: 'test_datafair_org1' }
const ownerUrl = (owner: string) => `/api/v1/settings/organization/${owner}/publication-sites/${portal.type}/${portal.id}/owner`
const post = (owner: string, site: object = portal) => anonymousAx.post(`${settingsUrl}/organization/${owner}/publication-sites`, site, secretHeaders)

// every copy of the site in the organization, with the department that holds it
const orgSites = async () => {
  const sites = (await testUser1Org.get('/api/v1/settings/organization/test_datafair_org1:*/publication-sites')).data
  return sites.filter((s: any) => s.id === portal.id).map((s: any) => s.department ?? null).sort()
}

test.describe('changing the owner of a publication site', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('the datasets keep their publications', async () => {
    await post('test_datafair_org1')
    const dataset = (await testUser1Org.post('/api/v1/datasets', { isRest: true, title: 'published dataset', schema: [] })).data
    await testUser1Org.patch(`/api/v1/datasets/${dataset.id}`, { publicationSites: [ref] })

    const res = await anonymousAx.put(apiUrl + ownerUrl('test_datafair_org1'), { ...org, department: 'dep1' }, secretHeaders)
    assert.equal(res.data.created, true)
    assert.equal(res.data.subscriptions.length > 0, true)
    assert.deepEqual(await orgSites(), ['dep1'])

    await testUser1Org.put(ownerUrl('test_datafair_org1:dep1'), org)
    assert.deepEqual(await orgSites(), [null])
    assert.deepEqual((await testUser1Org.get(`/api/v1/datasets/${dataset.id}`)).data.publicationSites, [ref])
  })

  test('an org admin also removes the copies left in other departments', async () => {
    for (const owner of ['test_datafair_org1', 'test_datafair_org1:dep1', 'test_datafair_org1:dep2']) await post(owner)
    await testUser1Org.put(ownerUrl('test_datafair_org1:dep1'), { ...org, department: 'dep2' })
    assert.deepEqual(await orgSites(), ['dep2'])
  })

  test('the portals secret key moves a copy left in another department', async () => {
    await post('test_datafair_org1:dep1')
    const res = await anonymousAx.put(apiUrl + ownerUrl('test_datafair_org1'), { ...org, department: 'dep2' }, secretHeaders)
    assert.equal(res.data.created, true)
    assert.deepEqual(await orgSites(), ['dep2'])
  })

  test('a department admin moves a site between the departments they administer', async () => {
    await post('test_datafair_org1:dep1')
    await post('test_datafair_org1')
    await testUser4Dep1.put(ownerUrl('test_datafair_org1:dep1'), { ...org, department: 'dep2' })
    // the copy of the organization root is not theirs: it stays
    assert.deepEqual(await orgSites(), ['dep2', null].sort())
  })

  test('the contributor departments are emptied on a move to a department', async () => {
    await post('test_datafair_org1', { ...portal, settings: { contributorDepartments: ['dep2'] } })
    await testUser1Org.put(ownerUrl('test_datafair_org1'), { ...org, department: 'dep1' })
    const site = (await testUser1Org.get('/api/v1/settings/organization/test_datafair_org1:dep1/publication-sites')).data.find((s: any) => s.id === portal.id)
    assert.deepEqual(site.settings.contributorDepartments, [])
  })

  test('the owner change needs admin of both owners, in the same organization', async () => {
    await post('test_datafair_org1:dep1')
    const status = (err: any, expected: number) => err.status === expected
    // admin of dep1, not of the organization root
    await assert.rejects(testUser4Dep1.put(ownerUrl('test_datafair_org1:dep1'), org), (err: any) => status(err, 403))
    // not admin of the current owner (the active account is the user)
    await assert.rejects(testUser1.put(ownerUrl('test_datafair_org1:dep1'), org), (err: any) => status(err, 403))
    await assert.rejects(anonymousAx.put(apiUrl + ownerUrl('test_datafair_org1:dep1'), { type: 'organization', id: 'test_datafair_org2' }, secretHeaders), (err: any) => status(err, 400))
    await assert.rejects(anonymousAx.put(`${settingsUrl}/user/test_datafair_user1/publication-sites/${portal.type}/${portal.id}/owner`, org, secretHeaders),
      (err: any) => status(err, 400))
    await assert.rejects(testUser1Org.put(`/api/v1/settings/organization/test_datafair_org1:dep1/publication-sites/${portal.type}/unknown/owner`, org), (err: any) => status(err, 404))
    assert.deepEqual(await orgSites(), ['dep1'])
  })
})

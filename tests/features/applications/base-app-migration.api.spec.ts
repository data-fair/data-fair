import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks, mockAppUrl, mockAppId } from '../../support/axios.ts'
import { setupMockRoute, clearMockRoutes, clearPublicationSitesCache } from '../../support/workers.ts'

const testUser1Org = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
const testSuperadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)

const from = 'test_datafair_mig-app/1.0'
const to = 'test_datafair_mig-other/1.0'

const registerBaseApp = async (path: string, applicationName: string) => {
  await setupMockRoute({
    path: `/${path}/index.html`,
    contentType: 'text/html',
    body: `<html><head><title>${applicationName}</title><meta name="application-name" content="${applicationName}"></head><body>${applicationName} body</body></html>`
  })
  await setupMockRoute({ path: `/${path}/config-schema.json`, body: { type: 'object', properties: { title: { type: 'string' } } } })
  await testSuperadmin.post('/api/v1/base-applications', { url: mockAppUrl(path) })
  await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId(path)}`, { public: true })
}

/** the back-office's own validation of a draft on another base application (application-config.vue validateDraft) */
const migrate = async (id: string, config: Record<string, unknown>) => {
  await testUser1Org.patch(`/api/v1/applications/${id}`, { urlDraft: mockAppUrl(to) })
  await testUser1Org.put(`/api/v1/applications/${id}/configuration-draft`, config)
  const draft = (await testUser1Org.get(`/api/v1/applications/${id}`)).data
  assert.equal(draft.baseAppDraft.applicationName, 'mig-other')
  await testUser1Org.patch(`/api/v1/applications/${id}`, { url: draft.urlDraft, urlDraft: '' })
  await testUser1Org.put(`/api/v1/applications/${id}/configuration`, config)
}

test.describe('An application moved to a base application of another name', () => {
  test.beforeEach(async () => {
    await clean()
    await registerBaseApp(from, 'mig-app')
    await registerBaseApp(to, 'mig-other')
  })

  test.afterEach(async ({}, testInfo) => {
    await clearMockRoutes()
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('keeps its id, permissions and publications, and serves the other application', async () => {
    await testUser1Org.post('/api/v1/settings/organization/test_datafair_org1/publication-sites', { type: 'data-fair-portals', id: 'portal1', url: 'http://portal.com' })
    await clearPublicationSitesCache()
    const app = (await testUser1Org.post('/api/v1/applications', { url: mockAppUrl(from), title: 'a map' })).data
    await testUser1Org.put(`/api/v1/applications/${app.id}/configuration`, { title: 'old' })
    await testUser1Org.put(`/api/v1/applications/${app.id}/permissions`, [{ classes: ['read'] }])
    await testUser1Org.patch(`/api/v1/applications/${app.id}`, { publicationSites: ['data-fair-portals:portal1'] })
    const before = (await testUser1Org.get(`/api/v1/applications/${app.id}/permissions`)).data

    await migrate(app.id, { title: 'new' })

    const after = (await testUser1Org.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(after.id, app.id)
    assert.equal(after.baseApp.applicationName, 'mig-other')
    assert.equal(after.url, mockAppUrl(to))
    assert.ok(!after.urlDraft)
    assert.deepEqual(after.publicationSites, ['data-fair-portals:portal1'])
    assert.deepEqual((await testUser1Org.get(`/api/v1/applications/${app.id}/permissions`)).data, before)
    assert.deepEqual((await testUser1Org.get(`/api/v1/applications/${app.id}/configuration`)).data, { title: 'new' })
    const html = (await testUser1Org.get(`/app/${app.id}/`)).data
    assert.match(html, /mig-other body/)
  })

  test('a validation stopped between its two calls leaves the new draft to finish it with', async () => {
    const app = (await testUser1Org.post('/api/v1/applications', { url: mockAppUrl(from), title: 'a map' })).data
    await testUser1Org.put(`/api/v1/applications/${app.id}/configuration`, { title: 'old' })
    await testUser1Org.patch(`/api/v1/applications/${app.id}`, { urlDraft: mockAppUrl(to) })
    await testUser1Org.put(`/api/v1/applications/${app.id}/configuration-draft`, { title: 'new' })
    // the base application switched, the configuration not yet written
    await testUser1Org.patch(`/api/v1/applications/${app.id}`, { url: mockAppUrl(to), urlDraft: '' })
    const after = (await testUser1Org.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(after.baseApp.applicationName, 'mig-other')
    assert.deepEqual((await testUser1Org.get(`/api/v1/applications/${app.id}/configuration`)).data, { title: 'old' })
    assert.deepEqual((await testUser1Org.get(`/api/v1/applications/${app.id}/configuration-draft`)).data, { title: 'new' })
  })

  test('a block of a dashboard stays its block', async () => {
    const dashboard = (await testUser1Org.post('/api/v1/applications', { url: mockAppUrl(from), title: 'dashboard' })).data
    const block = (await testUser1Org.post('/api/v1/applications', { url: mockAppUrl(from), title: 'block', partOf: { type: 'application', id: dashboard.id } })).data
    await testUser1Org.put(`/api/v1/applications/${block.id}/configuration`, { title: 'old' })

    await migrate(block.id, { title: 'new' })

    const after = (await testUser1Org.get(`/api/v1/applications/${block.id}`)).data
    assert.equal(after.baseApp.applicationName, 'mig-other')
    assert.deepEqual(after.partOf, { type: 'application', id: dashboard.id })
    const listed = (await testUser1Org.get('/api/v1/applications', { params: { partOf: `application:${dashboard.id}` } })).data
    assert.deepEqual(listed.results.map((a: any) => a.id), [block.id])
  })
})

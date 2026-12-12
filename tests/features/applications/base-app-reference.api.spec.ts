import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks, mockAppUrl, mockAppId } from '../../support/axios.ts'
import { setupMockRoute, clearMockRoutes } from '../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const testSuperadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)

// base applications are global: under the test prefix, the clean removes them
const v1 = 'test_datafair_maint-app/1.0'
const v2 = 'test_datafair_maint-app/2.0'

/** a mock base application at `path`, registered and public */
const registerBaseApp = async (path: string, applicationName: string, { register = true } = {}) => {
  await setupMockRoute({
    path: `/${path}/index.html`,
    contentType: 'text/html',
    body: `<html><head><title>${applicationName}</title><meta name="application-name" content="${applicationName}"></head><body></body></html>`
  })
  await setupMockRoute({ path: `/${path}/config-schema.json`, body: { type: 'object', properties: { title: { type: 'string' } } } })
  if (!register) return
  await testSuperadmin.post('/api/v1/base-applications', { url: mockAppUrl(path) })
  await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId(path)}`, { public: true })
}

test.describe('The base application of an application', () => {
  test.beforeEach(async () => {
    await clean()
    await registerBaseApp(v1, 'maint-app')
    await registerBaseApp(v2, 'maint-app')
  })

  test.afterEach(async ({}, testInfo) => {
    await clearMockRoutes()
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('an application shows its base app title, version and name', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'a' })).data
    const read = (await testUser1.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.baseApp.version, '1.0')
    assert.equal(read.baseApp.applicationName, 'maint-app')
    assert.equal(read.baseApp.title, 'maint-app')
  })

  test('deprecating a base app and describing its replacement reaches its applications', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'a' })).data
    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId(v1)}`, { deprecated: true, description: 'Replaced by Other app' })
    const read = (await testUser1.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.baseApp.deprecated, true)
    assert.equal(read.baseApp.description, 'Replaced by Other app')
  })

  test('a draft on another base app carries the same fields', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'a' })).data
    await testUser1.patch(`/api/v1/applications/${app.id}`, { urlDraft: mockAppUrl(v2) })
    const read = (await testUser1.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.baseAppDraft.version, '2.0')
    assert.equal(read.baseAppDraft.applicationName, 'maint-app')
  })
})

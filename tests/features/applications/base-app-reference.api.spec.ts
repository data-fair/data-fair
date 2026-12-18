import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axios, axiosAuth, clean, checkPendingTasks, mockAppUrl, mockAppId } from '../../support/axios.ts'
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

  test('an application on a deprecated base app cannot be copied', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'a' })).data
    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId(v1)}`, { deprecated: true, description: 'Replaced by Other app' })
    await assert.rejects(
      // without accept-language the API answers in its default locale (fr)
      testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'a (copy)', initFrom: { application: app.id } }, { headers: { 'accept-language': 'en' } }),
      (err: any) => err.status === 400 && /uses a deprecated model/.test(err.data) && /Replaced by Other app/.test(err.data)
    )
    // the original keeps working, and still names its replacement
    assert.equal((await testUser1.get(`/api/v1/applications/${app.id}`)).data.baseApp.deprecated, true)
    // the copy of an application on a base app that is not deprecated still works
    const other = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v2), title: 'b' })).data
    const copy = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v2), title: 'b (copy)', initFrom: { application: other.id } })).data
    assert.equal(copy.url, mockAppUrl(v2))
  })

  test('a draft on another base app carries the same fields', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'a' })).data
    await testUser1.patch(`/api/v1/applications/${app.id}`, { urlDraft: mockAppUrl(v2) })
    const read = (await testUser1.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.baseAppDraft.version, '2.0')
    assert.equal(read.baseAppDraft.applicationName, 'maint-app')
  })

  test('an application on 1.0 is offered 2.0', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'a' })).data
    const read = (await testUser1.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.baseApp.upgrade?.version, '2.0')
    assert.equal(read.baseApp.upgrade?.url, mockAppUrl(v2))
  })

  test('a reader who cannot change the configuration is not told of a newer version', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'a' })).data
    await testUser1.put(`/api/v1/applications/${app.id}/permissions`, [{ classes: ['read'] }])
    const read = (await axios().get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.baseApp.version, '1.0')
    assert.equal(read.baseApp.upgrade, undefined)
  })

  test('an application on the latest version is offered nothing', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v2), title: 'a' })).data
    const read = (await testUser1.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.baseApp.upgrade, undefined)
  })

  test('a deprecated newer version is not offered', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'a' })).data
    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId(v2)}`, { deprecated: true })
    const read = (await testUser1.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.baseApp.upgrade, undefined)
  })

  test('a newer version reserved to another account is not offered', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'a' })).data
    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId(v2)}`, { public: false, privateAccess: [{ type: 'user', id: 'test_datafair_user2' }] })
    let read = (await testUser1.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.baseApp.upgrade, undefined)
    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId(v2)}`, { privateAccess: [{ type: 'user', id: 'test_datafair_user1' }] })
    read = (await testUser1.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.baseApp.upgrade?.version, '2.0')
  })

  test('the listing finds the applications to maintain', async () => {
    const old = 'test_datafair_maint-old/1.0'
    await registerBaseApp(old, 'maint-old')
    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId(old)}`, { deprecated: true, description: 'Replaced by maint-app' })
    const onDeprecated = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(old), title: 'on deprecated' })).data
    const onV1 = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(v1), title: 'on v1' })).data
    await testUser1.post('/api/v1/applications', { url: mockAppUrl(v2), title: 'on v2' })
    const res = await testUser1.get('/api/v1/applications', { params: { baseAppOutdated: true, owner: 'user:test_datafair_user1', size: 100 } })
    assert.deepEqual(res.data.results.map((a: any) => a.id).sort(), [onDeprecated.id, onV1.id].sort())
  })

  test('a version that is not semver gets no upgrade and no error', async () => {
    const master = 'test_datafair_maint-app/master'
    await registerBaseApp(master, 'maint-app')
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl(master), title: 'a' })).data
    const res = await testUser1.get(`/api/v1/applications/${app.id}`)
    assert.equal(res.status, 200)
    assert.equal(res.data.baseApp.upgrade, undefined)
  })
})

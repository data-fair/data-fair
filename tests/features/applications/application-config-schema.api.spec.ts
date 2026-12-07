import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks, mockAppUrl, mockAppId } from '../../support/axios.ts'
import { setupMockRoute, clearMockRoutes } from '../../support/workers.ts'

const testUser1Org = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
const testUser3 = await axiosAuth('test_datafair_user3@test.com')

test.describe('Application configuration schema', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('is served resolved for the application', async () => {
    const { data: app } = await testUser1Org.post('/api/v1/applications', { url: mockAppUrl('monapp1'), title: 'config schema' })
    const res = await testUser1Org.get(`/api/v1/applications/${app.id}/config-schema`)
    assert.equal(res.status, 200)
    assert.match(String(res.headers['cache-control']), /max-age=0/)
    const [first, second] = res.data.properties.datasets.items
    const publicUrl = testUser1Org.defaults.baseURL!.replace(/\/$/, '')
    assert.equal(first['x-fromUrl'],
      `${publicUrl}/api/v1/datasets?status=finalized&field-type=integer,number&q={q}&select=id,title,schema,userPermissions&owner=organization:test_datafair_org1&partOf=false,application:${app.id}`)
    assert.ok(second['x-fromUrl'].startsWith(`${publicUrl}/api/v1/datasets?`), second['x-fromUrl'])
    assert.equal(res.data.properties.datasets.minItems, 1)
    assert.equal(res.data.additionalProperties, true)
    assert.equal(res.data.layout, 'expansion-panels')
  })

  test('requires the permission to read the configuration', async () => {
    const { data: app } = await testUser1Org.post('/api/v1/applications', { url: mockAppUrl('monapp1'), title: 'config schema' })
    await assert.rejects(testUser3.get(`/api/v1/applications/${app.id}/config-schema`), { status: 403 })
  })

  test('reports a base application whose schema cannot be read', async () => {
    // a base application declared by its html alone: it has no config-schema.json
    const html = '<html><head><title>No schema</title><meta name="application-name" content="noschema"></head><body>No schema</body></html>'
    await setupMockRoute({ path: '/test_datafair_noschema/index.html', body: html, contentType: 'text/html' })
    try {
      const superadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)
      await superadmin.post('/api/v1/base-applications', { url: mockAppUrl('test_datafair_noschema') })
      await superadmin.patch(`/api/v1/base-applications/${mockAppId('test_datafair_noschema')}`, { public: true })
      const { data: app } = await testUser1Org.post('/api/v1/applications', { url: mockAppUrl('test_datafair_noschema'), title: 'no schema' })
      await assert.rejects(testUser1Org.get(`/api/v1/applications/${app.id}/config-schema`), (err: any) => {
        assert.equal(err.status, 502)
        assert.ok(err.data.includes(mockAppUrl('test_datafair_noschema')), err.data)
        return true
      })
    } finally {
      await clearMockRoutes()
    }
  })
})

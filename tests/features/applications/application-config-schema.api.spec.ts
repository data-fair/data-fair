import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import FormData from 'form-data'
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

  test('lists the attachments of the application in its pickers', async () => {
    // a base application with an attachment picker, like the metrics or catalog applications
    const html = '<html><head><title>Attachments</title></head><body>Attachments</body></html>'
    const schema = {
      type: 'object',
      properties: {
        datasets: { type: 'array', items: { type: 'object' } },
        image: { type: 'string', layout: { getItems: { expr: 'context.attachments', itemKey: 'data.name', itemTitle: 'data.title' } } }
      }
    }
    await setupMockRoute({ path: '/test_datafair_attachments/index.html', body: html, contentType: 'text/html' })
    await setupMockRoute({ path: '/test_datafair_attachments/config-schema.json', body: schema })
    try {
      const superadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)
      await superadmin.post('/api/v1/base-applications', { url: mockAppUrl('test_datafair_attachments') })
      await superadmin.patch(`/api/v1/base-applications/${mockAppId('test_datafair_attachments')}`, { public: true })
      const { data: app } = await testUser1Org.post('/api/v1/applications', { url: mockAppUrl('test_datafair_attachments'), title: 'attachments' })
      const form = new FormData()
      form.append('attachment', fs.readFileSync('./tests/resources/avatar.jpeg'), 'avatar.jpeg')
      await testUser1Org.post(`/api/v1/applications/${app.id}/attachments`, form, { headers: { 'Content-Length': form.getLengthSync(), ...form.getHeaders() } })
      await testUser1Org.patch(`/api/v1/applications/${app.id}`, { attachments: [{ type: 'file', name: 'avatar.jpeg', title: 'Avatar' }] })
      const res = await testUser1Org.get(`/api/v1/applications/${app.id}/config-schema`)
      const attachments = JSON.parse(res.data.properties.image.layout.getItems.expr)
      assert.deepEqual(attachments.map((a: any) => [a.name, a.title]), [['avatar.jpeg', 'Avatar']])
    } finally {
      await clearMockRoutes()
    }
  })

  test('refuses a base application schema too large to serve', async () => {
    const html = '<html><head><title>Large</title><meta name="application-name" content="large"></head><body>Large</body></html>'
    await setupMockRoute({ path: '/test_datafair_largeschema/index.html', body: html, contentType: 'text/html' })
    try {
      const superadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)
      await superadmin.post('/api/v1/base-applications', { url: mockAppUrl('test_datafair_largeschema') })
      await superadmin.patch(`/api/v1/base-applications/${mockAppId('test_datafair_largeschema')}`, { public: true })
      const { data: app } = await testUser1Org.post('/api/v1/applications', { url: mockAppUrl('test_datafair_largeschema'), title: 'large schema' })
      // served after the registration, which would read it too
      await setupMockRoute({ path: '/test_datafair_largeschema/config-schema.json', body: { type: 'object', description: 'x'.repeat(3 * 1024 * 1024) } })
      await assert.rejects(testUser1Org.get(`/api/v1/applications/${app.id}/config-schema`), { status: 502 })
    } finally {
      await clearMockRoutes()
    }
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

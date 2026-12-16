/**
 * The change a permissions write would make, as the approval reviewer and the person read it: the tool replaces
 * the whole list, so judged on its body alone, sending back the entries already there reads as granting them.
 */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { load, type Tool } from '@data-fair/openapi-mcp'
import { axiosAuth, baseURL, clean, mockAppUrl } from '../../support/axios.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const ctx = { headers: { cookie: testUser1.cookieJar.getCookieStringSync(baseURL) } }

let tools: Tool[] = []
const tool = (name: string) => {
  const found = tools.find(t => t.name === name)
  assert.ok(found, `${name} is generated`)
  return found
}

test.describe('permissions write preview', () => {
  test.beforeAll(async () => {
    tools = (await load(`${baseURL}/api/v1/api-docs.json`, { structuredContent: true })).tools
  })
  test.beforeEach(async () => { await clean() })

  test('an application\'s permissions: the entries sent back unchanged, only the added one counts', async () => {
    const app = (await testUser1.post('/api/v1/applications', { url: mockAppUrl('monapp1') })).data
    const contrib = { type: 'user', id: 'test_datafair_user2', name: 'Test User 2', operations: [], classes: ['read', 'write'] }
    await testUser1.put(`/api/v1/applications/${app.id}/permissions`, [contrib])

    const preview = tool('preview_change')
    assert.ok((preview.inputSchema.properties as any).tool.enum.includes('set_application_permissions'))
    const result = await preview.execute({
      tool: 'set_application_permissions',
      arguments: { applicationId: app.id, applicationTitle: app.title, body: [contrib, { operations: [], classes: ['read'] }] }
    }, ctx)
    assert.ok(!result.isError, result.text)
    assert.match(result.text, /1 item added, 0 removed, 1 unchanged/)
    // a preview changes nothing
    assert.deepEqual((await testUser1.get(`/api/v1/applications/${app.id}/permissions`)).data, [contrib])
  })

  test('a dataset\'s permissions: the same', async () => {
    const dataset = (await testUser1.post('/api/v1/datasets', { isRest: true, title: 'preview perms' })).data
    const contrib = { type: 'user', id: 'test_datafair_user2', name: 'Test User 2', operations: [], classes: ['read', 'write'] }
    await testUser1.put(`/api/v1/datasets/${dataset.id}/permissions`, [contrib])
    const result = await tool('preview_change').execute({
      tool: 'set_dataset_permissions',
      arguments: { datasetId: dataset.id, datasetTitle: dataset.title, body: [contrib, { operations: [], classes: ['read'] }] }
    }, ctx)
    assert.ok(!result.isError, result.text)
    assert.match(result.text, /1 item added, 0 removed, 1 unchanged/)
  })
})

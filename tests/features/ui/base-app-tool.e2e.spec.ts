import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean, mockAppUrl, mockAppId } from '../../support/axios.ts'
import { setupMockRoute, clearMockRoutes } from '../../support/workers.ts'

/**
 * The assistant on an application's configuration page moves the draft to another base application (a newer version,
 * or the replacement a deprecated model names): the version select offers neither to an agent, nor a model of
 * another name to anyone. Called through navigator.modelContext, the entry point the chat's frame transport reaches.
 */

const oldApp = 'test_datafair_old-map/1.0'
const newApp = 'test_datafair_new-map/1.0'

const registerBaseApp = async (path: string, name: string) => {
  const superadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)
  await setupMockRoute({
    path: `/${path}/index.html`,
    contentType: 'text/html',
    body: `<html><head><title>${name}</title><meta name="application-name" content="${name}"></head><body>${name}</body></html>`
  })
  await setupMockRoute({ path: `/${path}/config-schema.json`, body: { type: 'object', properties: { title: { type: 'string' } } } })
  await superadmin.post('/api/v1/base-applications', { url: mockAppUrl(path) })
  await superadmin.patch(`/api/v1/base-applications/${mockAppId(path)}`, { public: true })
}

const callTool = (page: any, name: string, args: Record<string, unknown>) =>
  page.evaluate(async ({ name, args }: { name: string, args: Record<string, unknown> }) => {
    const result = await (navigator as any).modelContext.executeTool(name, args)
    return JSON.stringify(result)
  }, { name, args })

test.describe('set_application_base_app', () => {
  test.beforeEach(async () => {
    await clean()
    const ax = await axiosAuth('test_datafair_user1@test.com')
    await ax.patch('/api/v1/settings/user/test_datafair_user1', { agentChat: true })
    await registerBaseApp(oldApp, 'old-map')
    await registerBaseApp(newApp, 'new-map')
  })

  test.afterEach(async () => { await clearMockRoutes() })

  test('moves the draft to a base application of another name, the live application untouched', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const app = (await ax.post('/api/v1/applications', { url: mockAppUrl(oldApp), title: 'Carte' })).data
    await ax.put(`/api/v1/applications/${app.id}/configuration`, { title: 'Carte' })

    await goToWithAuth(`/data-fair/application/${app.id}/config`, 'test_datafair_user1')
    await expect.poll(() => page.evaluate(() =>
      !!(navigator as any).modelContext?.listTools?.().some((t: { name: string }) => t.name === 'set_application_base_app')), { timeout: 15000 }).toBe(true)

    const refused = await callTool(page, 'set_application_base_app', { url: mockAppUrl(oldApp) })
    expect(refused).toContain('already on this base application')

    const text = await callTool(page, 'set_application_base_app', { url: mockAppUrl(newApp) })
    expect(text).toContain('new-map')
    expect(text).toContain('clicks Validate')

    const stored = (await ax.get(`/api/v1/applications/${app.id}`)).data
    expect(stored.urlDraft).toBe(mockAppUrl(newApp))
    expect(stored.url).toBe(mockAppUrl(oldApp))
  })
})

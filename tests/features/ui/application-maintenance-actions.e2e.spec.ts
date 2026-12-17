import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean, mockAppUrl, mockAppId } from '../../support/axios.ts'
import { setupMockRoute, clearMockRoutes } from '../../support/workers.ts'

// the mock base applications are on http, and the configuration page only fetches a config schema over https
test.use({ bypassCSP: true })

/**
 * The robot buttons of an application's maintenance: a newer version of its model and a deprecated model on the
 * configuration page, next to the version select (the application page points there); an application that reported
 * an error on the application page, whose hidden context sends the assistant to the configuration page. Only a person
 * who may write the configuration sees them.
 */

const registerBaseApp = async (path: string, name: string, patch: Record<string, unknown> = {}) => {
  const superadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)
  await setupMockRoute({
    path: `/${path}/index.html`,
    contentType: 'text/html',
    body: `<html><head><title>${name}</title><meta name="application-name" content="${name}"></head><body>${name}</body></html>`
  })
  await setupMockRoute({ path: `/${path}/config-schema.json`, body: { type: 'object', properties: { title: { type: 'string' } } } })
  await superadmin.post('/api/v1/base-applications', { url: mockAppUrl(path) })
  await superadmin.patch(`/api/v1/base-applications/${mockAppId(path)}`, { public: true, ...patch })
}

// a robot button shows once the chat drawer answers on the tab's channel: stand in for the drawer
const standInForTheChat = (page: any) => page.addInitScript(() => {
  const id = 'mcp-frame-e2e'
  sessionStorage.setItem('mcpTabChannelId', id)
  const bc = new BroadcastChannel(id)
  bc.onmessage = (event) => {
    if (event.data?.type === 'agent-chat-ping') bc.postMessage({ channel: id, type: 'agent-chat-pong' })
  }
})

const pendingContext = (page: any) => page.evaluate(() => JSON.parse(sessionStorage.getItem('df-agent-pending-action') ?? '{}').hiddenContext ?? '')

const UPGRADE = 'Mettre à jour avec l\'assistant'
const MIGRATE = 'Migrer avec l\'assistant'
const FIX = 'Résoudre avec l\'assistant'

test.describe('the maintenance actions of the application page', () => {
  test.beforeEach(async () => {
    await clean()
    for (const user of ['test_datafair_user1', 'test_datafair_user8']) {
      const ax = await axiosAuth(`${user}@test.com`)
      await ax.patch(`/api/v1/settings/user/${user}`, { agentChat: true })
    }
  })

  test.afterEach(async () => { await clearMockRoutes() })

  const orgApp = async (path: string, title: string) => {
    const ax = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
    const app = (await ax.post('/api/v1/applications', { url: mockAppUrl(path), title })).data
    await ax.put(`/api/v1/applications/${app.id}/configuration`, { title })
    return { ax, app }
  }

  test('a newer version: the application page points to the configuration page', async ({ page, goToWithAuth }) => {
    await registerBaseApp('test_datafair_flows/1.0', 'flows')
    await registerBaseApp('test_datafair_flows/2.0', 'flows')
    const { app } = await orgApp('test_datafair_flows/1.0', 'Flux')
    await standInForTheChat(page)
    await goToWithAuth(`/data-fair/application/${app.id}`, 'test_datafair_user1', { org: 'test_datafair_org1' })
    await expect(page.getByText('Version 2.0 disponible')).toBeVisible()
    await expect(page.getByTitle(UPGRADE)).toHaveCount(0)
    await page.getByRole('link', { name: 'Voir la mise à jour' }).click()
    await expect(page).toHaveURL(new RegExp(`/application/${app.id}/config`))
    await expect(page.getByTitle(UPGRADE)).toBeVisible()
  })

  test('a newer version: the robot button moves the draft before the assistant starts', async ({ page, goToWithAuth }) => {
    await registerBaseApp('test_datafair_flows/1.0', 'flows')
    await registerBaseApp('test_datafair_flows/2.0', 'flows')
    const { ax, app } = await orgApp('test_datafair_flows/1.0', 'Flux')
    await standInForTheChat(page)
    await goToWithAuth(`/data-fair/application/${app.id}/config`, 'test_datafair_user1', { org: 'test_datafair_org1' })
    await expect(page.getByText('Version 2.0 disponible.')).toBeVisible()
    await page.getByTitle(UPGRADE).click()
    const context = await pendingContext(page)
    expect(context).toContain('already moved the draft')
    expect(context).toContain(mockAppUrl('test_datafair_flows/2.0'))
    expect(context).not.toContain('navigate')
    await expect.poll(async () => (await ax.get(`/api/v1/applications/${app.id}`)).data.urlDraft).toBe(mockAppUrl('test_datafair_flows/2.0'))
    // the select, the notice and the validation all say the new version, the button stays for its session
    await expect(page.getByText('flows (2.0)')).toBeVisible()
    await expect(page.getByText('Le brouillon est en version 2.0')).toBeVisible()
    await expect(page.getByText('Valider appliquera flows 2.0 (en ligne : flows 1.0).')).toBeVisible()
    await expect(page.getByTitle(UPGRADE)).toBeVisible()
    // the application page tells the draft model apart from the live one
    await page.goto(page.url().replace(/\/config.*$/, ''))
    await expect(page.getByText('Brouillon non validé : flows 2.0')).toBeVisible()
  })

  test('a newer version: switch to it without the assistant', async ({ page, goToWithAuth }) => {
    await registerBaseApp('test_datafair_flows/1.0', 'flows')
    await registerBaseApp('test_datafair_flows/2.0', 'flows')
    const { ax, app } = await orgApp('test_datafair_flows/1.0', 'Flux')
    await goToWithAuth(`/data-fair/application/${app.id}/config`, 'test_datafair_user1', { org: 'test_datafair_org1' })
    await page.getByRole('button', { name: 'Passer en 2.0' }).click()
    await expect(page.getByText('Valider appliquera flows 2.0 (en ligne : flows 1.0).')).toBeVisible()
    await page.getByRole('button', { name: 'Valider' }).click()
    await expect.poll(async () => (await ax.get(`/api/v1/applications/${app.id}`)).data.url).toBe(mockAppUrl('test_datafair_flows/2.0'))
    await expect(page.getByText(/Valider appliquera/)).toHaveCount(0)
  })

  test('a deprecated model: its description and migrate with the assistant on the configuration page', async ({ page, goToWithAuth }) => {
    await registerBaseApp('test_datafair_old-map/1.0', 'old-map', { deprecated: true, description: 'Remplacée par « Cartographie ».' })
    const { app } = await orgApp('test_datafair_old-map/1.0', 'Carte')
    await standInForTheChat(page)
    await goToWithAuth(`/data-fair/application/${app.id}`, 'test_datafair_user1', { org: 'test_datafair_org1' })
    await expect(page.getByText('Remplacée par « Cartographie ».')).toBeVisible()
    await expect(page.getByTitle(MIGRATE)).toHaveCount(0)
    await page.getByRole('link', { name: 'Ouvrir la configuration' }).click()
    await expect(page.getByText('Remplacée par « Cartographie ».')).toBeVisible()
    await page.getByTitle(MIGRATE).click()
    const context = await pendingContext(page)
    expect(context).toContain('Remplacée par « Cartographie ».')
    expect(context).not.toContain('navigate')
  })

  test('a deprecated model with a newer version: the deprecation first, the only robot button', async ({ page, goToWithAuth }) => {
    await registerBaseApp('test_datafair_old-map/1.0', 'old-map', { deprecated: true, description: 'Remplacée par « Cartographie ».' })
    await registerBaseApp('test_datafair_old-map/2.0', 'old-map')
    const { app } = await orgApp('test_datafair_old-map/1.0', 'Carte')
    await standInForTheChat(page)
    await goToWithAuth(`/data-fair/application/${app.id}/config`, 'test_datafair_user1', { org: 'test_datafair_org1' })
    await expect(page.getByTitle(MIGRATE)).toBeVisible()
    await expect(page.getByTitle(UPGRADE)).toHaveCount(0)
    // the plain switch stays offered, under the deprecation
    const deprecation = page.getByText('Remplacée par « Cartographie ».')
    const upgrade = page.getByRole('button', { name: 'Passer en 2.0' })
    expect((await deprecation.boundingBox())!.y).toBeLessThan((await upgrade.boundingBox())!.y)
  })

  test('an application that reported an error: fix it with the assistant', async ({ page, goToWithAuth }) => {
    await registerBaseApp('test_datafair_figures/1.0', 'figures')
    const { ax, app } = await orgApp('test_datafair_figures/1.0', 'Chiffres')
    await ax.post(`/api/v1/applications/${app.id}/error`, { message: 'Impossible de calculer une métrique sur le champ pop_2017' })
    await standInForTheChat(page)
    await goToWithAuth(`/data-fair/application/${app.id}`, 'test_datafair_user1', { org: 'test_datafair_org1' })
    await page.getByTitle(FIX).click()
    const context = await pendingContext(page)
    expect(context).toContain(`/application/${app.id}/config`)
    expect(context).toContain('pop_2017')
  })

  test('a reader sees none of the buttons', async ({ page, goToWithAuth }) => {
    await registerBaseApp('test_datafair_old-map/1.0', 'old-map', { deprecated: true, description: 'Remplacée par « Cartographie ».' })
    const { ax, app } = await orgApp('test_datafair_old-map/1.0', 'Carte')
    await ax.post(`/api/v1/applications/${app.id}/error`, { message: 'Une erreur' })
    await ax.put(`/api/v1/applications/${app.id}/permissions`, [{ classes: ['list', 'read'] }])
    await standInForTheChat(page)
    await goToWithAuth(`/data-fair/application/${app.id}`, 'test_datafair_user8', { org: 'test_datafair_org1' })
    await expect(page.getByText('Une erreur')).toBeVisible()
    await expect(page.getByTitle(FIX)).toHaveCount(0)
    await goToWithAuth(`/data-fair/application/${app.id}/config`, 'test_datafair_user8', { org: 'test_datafair_org1' })
    await expect(page.getByText('Remplacée par « Cartographie ».')).toHaveCount(0)
    await expect(page.getByTitle(MIGRATE)).toHaveCount(0)
  })
})

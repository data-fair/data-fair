import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean, mockAppUrl, mockAppId } from '../../support/axios.ts'
import { setupMockRoute, clearMockRoutes } from '../../support/workers.ts'

// the mock base applications are on http, and the page only fetches a config schema over https
test.use({ bypassCSP: true })

test.describe('application detail pages', () => {
  let applicationId: string

  test.beforeEach(async () => {
    await clean()
    const ax = await axiosAuth('test_datafair_user1@test.com')

    // Create a base application first (use an existing one or create)
    const baseApps = await ax.get('/api/v1/base-applications', { params: { size: 1 } })
    if (!baseApps.data.results.length) return
    const baseApp = baseApps.data.results[0]

    // Create an application
    const res = await ax.post('/api/v1/applications', {
      title: 'Test Application E2E',
      url: baseApp.url
    })
    applicationId = res.data.id
  })

  test('application index page loads with sections', async ({ page, goToWithAuth }) => {
    test.skip(!applicationId, 'No base application available')
    await goToWithAuth(`/data-fair/application/${applicationId}`, 'test_datafair_user1')
    // Wait for the metadata section which contains the title
    await expect(page.locator('#metadata')).toBeVisible({ timeout: 15000 })
    await expect(page.locator('#metadata').getByRole('textbox', { name: /Titre|Title/ })).toHaveValue('Test Application E2E')
  })

  test('application config page loads', async ({ page, goToWithAuth }) => {
    test.skip(!applicationId, 'No base application available')
    await goToWithAuth(`/data-fair/application/${applicationId}/config`, 'test_datafair_user1')
    await expect(page.locator('d-frame').first()).toBeAttached({ timeout: 10000 })
  })

  test('a late draft save does not undo a newer edit', async ({ page, goToWithAuth }) => {
    test.skip(!applicationId, 'No base application available')
    await page.route('**/config-schema.json', route => route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: {
        type: 'object',
        allOf: [{
          title: 'Options',
          properties: {
            first: { type: 'boolean', title: 'First option' },
            second: { type: 'boolean', title: 'Second option' }
          }
        }]
      }
    }))
    let saves = 0
    let firstAnswered = false
    await page.route('**/configuration-draft', async (route) => {
      if (route.request().method() !== 'PUT') return route.continue()
      saves++
      if (saves > 1) return route.continue()
      const response = await route.fetch()
      await new Promise(resolve => setTimeout(resolve, 1500))
      await route.fulfill({ response })
      firstAnswered = true
    })

    await goToWithAuth(`/data-fair/application/${applicationId}/config`, 'test_datafair_user1')
    await page.getByRole('button', { name: 'Options' }).click()
    const first = page.getByRole('checkbox', { name: 'First option' })
    const second = page.getByRole('checkbox', { name: 'Second option' })
    await first.check()
    await expect.poll(() => saves).toBe(1)
    await second.check()
    await expect.poll(() => firstAnswered, { timeout: 5000 }).toBe(true)
    await expect.poll(() => saves, { timeout: 5000 }).toBe(2)

    const validate = page.getByRole('button', { name: 'Valider' })
    await expect(validate).toBeEnabled({ timeout: 5000 })
    await expect(first).toBeChecked()
    await expect(second).toBeChecked()
    await validate.click()
    await expect(validate).toBeDisabled()

    const ax = await axiosAuth('test_datafair_user1@test.com')
    const config = (await ax.get(`/api/v1/applications/${applicationId}/configuration`)).data
    expect(config).toMatchObject({ first: true, second: true })
  })

  test('application api-doc page loads', async ({ page, goToWithAuth }) => {
    test.skip(!applicationId, 'No base application available')
    await goToWithAuth(`/data-fair/application/${applicationId}/api-doc`, 'test_datafair_user1')
    await expect(page.locator('d-frame').first()).toBeAttached({ timeout: 10000 })
  })

  test('config page loads when returning without refresh', async ({ page, goToWithAuth }) => {
    test.skip(!applicationId, 'No base application available')
    // Navigate to config page
    await goToWithAuth(`/data-fair/application/${applicationId}/config`, 'test_datafair_user1')
    // Wait for d-frame to load
    await expect(page.locator('d-frame').first()).toBeAttached({ timeout: 10000 })

    // Navigate back to the main application page
    await page.goto(`${page.url().split('/config')[0]}`)
    await expect(page.locator('#metadata')).toBeVisible({ timeout: 10000 })

    // Navigate back to config WITHOUT refresh - this is the key test
    // The d-frame should still load properly (bug would cause form to disappear)
    await page.goto(`/data-fair/application/${applicationId}/config`)
    await expect(page.locator('d-frame').first()).toBeAttached({ timeout: 10000 })
  })
})

test.describe('application in error', () => {
  test.beforeEach(clean)

  test('the error of a draft stays until the application renders', async ({ page, goToWithAuth }) => {
    // reports once per load, and receives the new configuration without reloading
    const html = `<html><head><title>Broken app</title><meta name="application-name" content="monappbroken"><meta name="df:sync-config" content="true"><script>window.APPLICATION=%APPLICATION%;</script></head><body>Broken app
<script>fetch(window.APPLICATION.href + '/error', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'column "missing" not found' }) })</script></body></html>`
    await setupMockRoute({ path: '/test_datafair_monappbroken/index.html', body: html, contentType: 'text/html' })
    await setupMockRoute({ path: '/test_datafair_monappbroken/config-schema.json', body: {} })
    try {
      const superadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)
      await superadmin.post('/api/v1/base-applications', { url: mockAppUrl('test_datafair_monappbroken') })
      await superadmin.patch(`/api/v1/base-applications/${mockAppId('test_datafair_monappbroken')}`, { public: true })
      const ax = await axiosAuth('test_datafair_user1@test.com')
      const { data: app } = await ax.post('/api/v1/applications', { title: 'Broken', url: mockAppUrl('test_datafair_monappbroken') })
      await page.route('**/config-schema.json', route => route.fulfill({
        headers: { 'access-control-allow-origin': '*' },
        json: { type: 'object', allOf: [{ title: 'Options', properties: { first: { type: 'boolean', title: 'First option' } } }] }
      }))

      await goToWithAuth(`/data-fair/application/${app.id}/config`, 'test_datafair_user1')
      const alert = page.getByRole('alert').filter({ hasText: 'column "missing" not found' })
      await expect(alert).toBeVisible({ timeout: 10000 })
      await expect(page.locator('d-frame')).toBeVisible()

      await page.getByRole('button', { name: 'Options' }).click()
      const saved = page.waitForResponse(res => res.url().endsWith('/configuration-draft') && res.request().method() === 'PUT')
      await page.getByRole('checkbox', { name: 'First option' }).check()
      await saved
      await page.waitForTimeout(2000)
      await expect(alert).toBeVisible()
      await expect(page.getByRole('button', { name: 'Valider' })).toBeDisabled()
    } finally {
      await clearMockRoutes()
    }
  })

  test('validating again or a draft repairs an application in error', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const { data: app } = await ax.post('/api/v1/applications', { title: 'In error', url: mockAppUrl('monapp1') })
    const { data: dataset } = await ax.post('/api/v1/datasets', { isRest: true, title: 'Data', schema: [{ key: 'col', type: 'string' }] })
    const config = { datasets: [{ id: dataset.id, href: dataset.href, title: dataset.title }] }
    await ax.put(`/api/v1/applications/${app.id}/configuration`, config)
    const declareError = (headers = {}) => ax.post(`/api/v1/applications/${app.id}/error`, { message: 'column "missing" not found' }, { headers })
    await declareError()
    await declareError({ referer: 'http://localhost/?draft=true' })
    await page.route('**/config-schema.json', route => route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { type: 'object', allOf: [{ title: 'Options', properties: { first: { type: 'boolean', title: 'First option' }, datasets: { type: 'array', items: { type: 'object' }, layout: 'none' } } }] }
    }))

    await goToWithAuth(`/data-fair/application/${app.id}`, 'test_datafair_user1')
    const error = page.getByText('column "missing" not found')
    await expect(error).toBeVisible({ timeout: 15000 })
    await page.locator(`a[href$="/application/${app.id}/config"]`).first().click()
    const validate = page.getByRole('button', { name: 'Valider' })
    const cancel = page.getByRole('button', { name: 'Annuler' })
    await expect(page.getByRole('button', { name: 'Options' })).toBeVisible({ timeout: 10000 })
    await page.waitForLoadState('networkidle')
    await expect(cancel).toBeDisabled()

    // the dataset was repaired since: the same configuration renders, validating it clears the error
    await expect(validate).toBeEnabled()
    await validate.click()
    await expect(validate).toBeDisabled()
    const { data: repaired } = await ax.get(`/api/v1/applications/${app.id}`)
    expect(repaired.status).toBe('configured')
    expect(repaired.errorMessage).toBeUndefined()

    // a draft saved earlier: both buttons act on it although the published version is in error
    await declareError()
    await ax.put(`/api/v1/applications/${app.id}/configuration-draft`, { ...config, first: true })
    await page.reload()
    await expect(validate).toBeEnabled({ timeout: 10000 })
    await expect(cancel).toBeEnabled()
    await validate.click()
    await expect(validate).toBeDisabled()
    await page.getByRole('link', { name: 'In error' }).click()
    await expect(page.locator('#metadata')).toBeVisible({ timeout: 10000 })
    await expect(error).toHaveCount(0)
  })
})

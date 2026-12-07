import { test, expect } from '../../fixtures/login.ts'

test.describe('main UI layout', () => {
  test('embed pages use minimal layout without nav drawer', async ({ page, goToWithAuth }) => {
    await goToWithAuth('/data-fair/embed/settings/user/test_datafair_user1/api-keys', 'test_datafair_user1')
    await expect(page.getByRole('button', { name: "Ajouter une clé d'API" })).toBeVisible({ timeout: 10000 })
    await expect(page.locator('nav')).not.toBeVisible()
  })

  test('a right panel shown at once renders in the layout target, never in a drawer first', async ({ page, goToWithAuth }) => {
    // the panel content is the list of df-navigation-right, counted wherever it is inserted
    await page.addInitScript(() => {
      (window as any).panelsOutsideTarget = 0
      new MutationObserver(records => {
        for (const r of records) {
          for (const n of r.addedNodes) {
            if (!(n instanceof Element)) continue
            for (const list of [n, ...n.querySelectorAll('.v-list[data-iframe-height]')]) {
              if (list.matches('.v-list[data-iframe-height]') && !list.closest('#df-navigation-right-target')) (window as any).panelsOutsideTarget++
            }
          }
        }
      }).observe(document, { childList: true, subtree: true })
    })
    await goToWithAuth('/data-fair/settings', 'test_datafair_user1')
    await expect(page.locator('#df-navigation-right-target > .v-list')).toBeVisible({ timeout: 10000 })
    expect(await page.evaluate(() => (window as any).panelsOutsideTarget)).toBe(0)
  })

  test('d-frame page loads and renders iframe element', async ({ page, goToWithAuth }) => {
    await goToWithAuth('/data-fair/catalogs', 'test_datafair_user1')
    const dFrame = page.locator('d-frame#catalogs')
    await expect(dFrame).toBeAttached({ timeout: 10000 })
    const src = await dFrame.getAttribute('src')
    expect(src).toContain('/catalogs/catalogs/')
  })
})

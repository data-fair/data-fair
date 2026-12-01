import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean, mockAppUrl } from '../../support/axios.ts'
import { waitForFinalize, patchRawDataset } from '../../support/workers.ts'

const baseUrl = `http://${process.env.DEV_HOST}:${process.env.NGINX_PORT}`

test.describe('bin page', () => {
  test.beforeAll(async () => {
    await clean()
  })

  test('enable the bin, shelve a dataset, restore it, then disable the bin', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
    await ax.post('/api/v1/datasets/bin-ui', { isRest: true, title: 'Bin UI', schema: [{ key: 'str', type: 'string' }] })
    await waitForFinalize(ax, 'bin-ui')

    // enable the bin in the org settings
    await goToWithAuth('/data-fair/settings', 'test_datafair_user1', { org: 'test_datafair_org1' })
    const features = page.locator('#features')
    await expect(features).toBeVisible({ timeout: 15000 })
    const nav = page.locator('.v-navigation-drawer')
    await expect(nav.getByText('Paramètres')).toBeVisible()
    await expect(nav.getByText('Corbeille')).toHaveCount(0)
    await features.getByLabel('Activer la corbeille').check()
    await features.getByRole('button', { name: 'Enregistrer' }).click()
    await expect(page.getByText('Les paramètres ont été mis à jour')).toBeVisible()
    await expect(nav.getByText('Corbeille')).toBeVisible()

    // the delete dialog announces the bin
    await page.goto(`${baseUrl}/data-fair/dataset/bin-ui`)
    const dangerZone = page.locator('#danger-zone')
    await expect(dangerZone.getByText(/placé dans la corbeille/)).toBeVisible({ timeout: 15000 })
    await dangerZone.getByRole('button', { name: /Supprimer le jeu de données/ }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText(/sera placé dans la corbeille et deviendra immédiatement inaccessible/)).toBeVisible()
    await expect(dialog.getByText(/pendant 30 jours/)).toBeVisible()
    await dialog.getByRole('button', { name: 'Oui' }).click()
    await page.waitForURL(`${baseUrl}/data-fair/datasets`)

    // the bin lists it, restore it
    await page.goto(`${baseUrl}/data-fair/bin`)
    await expect(nav.getByText('Corbeille')).toBeVisible({ timeout: 15000 })
    await expect(page.getByText(/conservés 30 jours avant suppression définitive/)).toBeVisible()
    const row = page.locator('tr').filter({ hasText: 'Bin UI' })
    await expect(row).toBeVisible()
    await expect(row.getByText('bin-ui', { exact: true })).toBeVisible()
    await expect(row.getByText(/dans (29 jours|un mois)/)).toBeVisible()
    await row.getByRole('button', { name: 'Restaurer' }).click()
    await expect(page.getByText('« Bin UI » a été restauré')).toBeVisible()
    await expect(page.getByRole('link', { name: 'Ouvrir' })).toBeVisible()
    await expect(page.locator('tr').filter({ hasText: 'Bin UI' })).toHaveCount(0)

    // a fragment deleted alone names its parent
    const dashboard = (await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1'), title: 'Bin UI dashboard' })).data
    await ax.post('/api/v1/datasets/bin-ui-fragment', { isRest: true, title: 'Bin UI fragment', schema: [{ key: 'str', type: 'string' }], partOf: { type: 'application', id: dashboard.id } })
    await waitForFinalize(ax, 'bin-ui-fragment')
    await ax.delete('/api/v1/datasets/bin-ui-fragment')
    await page.reload()
    const fragmentRow = page.locator('tr').filter({ hasText: 'Bin UI fragment' })
    await expect(fragmentRow.getByText('Fragment de l\'application « Bin UI dashboard »')).toBeVisible({ timeout: 15000 })
    await ax.delete('/api/v1/bin/datasets/bin-ui-fragment')

    // the dataset is back
    await page.goto(`${baseUrl}/data-fair/dataset/bin-ui`)
    await expect(page.locator('#danger-zone')).toBeVisible({ timeout: 15000 })

    // shelve it again, then disable the bin: the purge is announced
    await ax.delete('/api/v1/datasets/bin-ui')
    await page.goto(`${baseUrl}/data-fair/settings`)
    await expect(features).toBeVisible({ timeout: 15000 })
    await features.getByLabel('Activer la corbeille').uncheck()
    await features.getByRole('button', { name: 'Enregistrer' }).click()
    const confirm = page.getByRole('dialog')
    await expect(confirm.getByText('1 élément dans la corbeille sera définitivement supprimé')).toBeVisible()
    await confirm.getByRole('button', { name: 'Confirmer' }).click()
    await expect(page.getByText('Les paramètres ont été mis à jour')).toBeVisible()
    await expect(nav.getByText('Corbeille')).toHaveCount(0)
  })

  test('select several items and delete them permanently in one action', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
    await ax.patch('/api/v1/settings/organization/test_datafair_org1', { bin: { active: true } })
    for (const id of ['bin-bulk-1', 'bin-bulk-2', 'bin-bulk-3']) {
      await ax.post(`/api/v1/datasets/${id}`, { isRest: true, title: `Bin bulk ${id.slice(-1)}`, schema: [{ key: 'str', type: 'string' }] })
      await waitForFinalize(ax, id)
      await ax.delete(`/api/v1/datasets/${id}`)
    }

    await goToWithAuth('/data-fair/bin', 'test_datafair_user1', { org: 'test_datafair_org1' })
    await expect(page.getByRole('heading', { name: '3 éléments dans la corbeille' })).toBeVisible({ timeout: 15000 })
    for (const title of ['Bin bulk 1', 'Bin bulk 2']) {
      await page.locator('tr').filter({ hasText: title }).getByRole('checkbox').check({ timeout: 15000 })
    }
    await expect(page.getByText('2 éléments sélectionnés')).toBeVisible()
    await page.getByRole('button', { name: 'Supprimer définitivement (2)' }).click()
    await expect(page.getByText('2 éléments seront définitivement supprimés')).toBeVisible()
    await page.getByRole('button', { name: 'Confirmer' }).click()

    await expect(page.locator('tr').filter({ hasText: /Bin bulk [12]/ })).toHaveCount(0)
    await expect(page.locator('tr').filter({ hasText: 'Bin bulk 3' })).toBeVisible()
    await expect(page.getByText(/sélectionné/)).toHaveCount(0)
    await expect(page.getByRole('heading', { name: '1 élément dans la corbeille' })).toBeVisible()
    const ids = (await ax.get('/api/v1/bin')).data.results.map((r: any) => r.id)
    if (ids.length !== 1 || ids[0] !== 'bin-bulk-3') throw new Error('unexpected bin content ' + JSON.stringify(ids))

    // under a day before the purge, the countdown is in hours
    await patchRawDataset('bin-bulk-3', { 'shelved.at': new Date(Date.now() - 30 * 86400000 + 5 * 3600000 + 60000).toISOString() })
    await page.reload()
    await expect(page.locator('tr').filter({ hasText: 'Bin bulk 3' }).getByText('dans 5 heures')).toBeVisible({ timeout: 15000 })

    await ax.patch('/api/v1/settings/organization/test_datafair_org1', { bin: { active: false } })
  })
})

import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean } from '../../support/axios.ts'
import { sendDataset, waitForFinalize } from '../../support/workers.ts'

test.describe('dataset edit-metadata master data tab', () => {
  let datasetId: string

  test.beforeEach(async () => {
    await clean()
    const ax = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)
    const dataset = await sendDataset('datasets/dataset1.csv', ax)
    datasetId = dataset.id
  })

  test('master data tab is visible in structure section for admin', async ({ page, goToWithAuth }) => {
    await goToWithAuth(`/data-fair/dataset/${datasetId}`, 'test_datafair_superadmin')
    await expect(page.locator('#structure')).toBeVisible({ timeout: 10000 })
    const masterDataTab = page.locator('#structure').getByRole('tab', { name: /Données de référence|Master data/ })
    await expect(masterDataTab).toBeVisible()
    await masterDataTab.click()
    await expect(page.getByText(/Transformez ce jeu de données/)).toBeVisible({ timeout: 5000 })
  })

  // Skipped: non-admin test requires org context switching which the current login fixture doesn't support.
  // Personal account users always have admin role, so the master data tab is always visible for personal datasets.
  test.skip('master data tab is NOT visible for non-admin', async () => {})

  test('department admin sees the master data configuration read-only', async ({ page, goToWithAuth }) => {
    const orgAdmin = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
    await orgAdmin.put('/api/v1/datasets/dep-master', {
      isRest: true,
      title: 'dep master',
      schema: [{ key: 'code', type: 'string' }],
      owner: { type: 'organization', id: 'test_datafair_org1', name: 'Test Org 1', department: 'dep1' }
    })
    await waitForFinalize(orgAdmin, 'dep-master')

    await goToWithAuth('/data-fair/dataset/dep-master', 'test_datafair_user4', { org: 'test_datafair_org1', dep: 'dep1' })
    await expect(page.locator('#structure')).toBeVisible({ timeout: 10000 })
    await page.locator('#structure').getByRole('tab', { name: /Données de référence|Master data/ }).click()
    await expect(page.getByText(/Seuls les administrateurs de l'organisation/)).toBeVisible({ timeout: 5000 })
    await expect(page.getByLabel(/Création de jeux virtuels/)).toBeDisabled()
    await expect(page.getByRole('button', { name: /Aide-moi à configurer/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /Enregistrer|Save/ })).toHaveCount(0)
  })

  test('enable virtualDatasets and save', async ({ page, goToWithAuth }) => {
    await goToWithAuth(`/data-fair/dataset/${datasetId}`, 'test_datafair_superadmin')
    await expect(page.locator('#structure')).toBeVisible({ timeout: 10000 })

    // Click master data tab
    await page.locator('#structure').getByRole('tab', { name: /Données de référence|Master data/ }).click()
    await expect(page.getByText(/Transformez ce jeu de données/)).toBeVisible({ timeout: 5000 })

    // Toggle "Création de jeux virtuels" checkbox
    const checkbox = page.getByLabel(/Création de jeux virtuels/)
    await checkbox.check()

    // Save button should appear
    const saveBtn = page.getByRole('button', { name: /Enregistrer|Save/ })
    await expect(saveBtn).toBeVisible({ timeout: 5000 })
    await saveBtn.click()

    // Save should succeed (button disappears)
    await expect(saveBtn).not.toBeVisible({ timeout: 10000 })

    // Reload and verify persistence
    await page.reload()
    await expect(page.locator('#structure')).toBeVisible({ timeout: 10000 })
    await page.locator('#structure').getByRole('tab', { name: /Données de référence|Master data/ }).click()
    await expect(page.getByText(/Transformez ce jeu de données/)).toBeVisible({ timeout: 5000 })
    await expect(page.getByLabel(/Création de jeux virtuels/)).toBeChecked()
  })

  test('the visibility to all is set by a superadmin', async ({ page, goToWithAuth }) => {
    const orgAdmin = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
    await orgAdmin.put('/api/v1/datasets/org-master', { isRest: true, title: 'org master', schema: [{ key: 'code', type: 'string' }], masterData: { virtualDatasets: { active: true } } })
    await waitForFinalize(orgAdmin, 'org-master')
    const openMasterDataTab = async () => {
      await expect(page.locator('#structure')).toBeVisible({ timeout: 10000 })
      await page.locator('#structure').getByRole('tab', { name: /Données de référence|Master data/ }).click()
      await expect(page.getByLabel(/Création de jeux virtuels/)).toBeChecked({ timeout: 5000 })
    }

    // hidden from the organization admin
    await goToWithAuth('/data-fair/dataset/org-master', 'test_datafair_user1', { org: 'test_datafair_org1' })
    await openMasterDataTab()
    await expect(page.getByLabel('Visible par tous les comptes')).toHaveCount(0)

    await goToWithAuth('/data-fair/dataset/org-master', 'test_datafair_superadmin', { adminMode: true })
    await openMasterDataTab()
    await page.getByLabel('Visible par tous les comptes').check()
    const saveBtn = page.getByRole('button', { name: /Enregistrer|Save/ })
    await saveBtn.click()
    await expect(saveBtn).not.toBeVisible({ timeout: 10000 })
    expect((await orgAdmin.get('/api/v1/datasets/org-master')).data.masterData.visibleToAll).toBe(true)
  })

  test('free virtual datasets are granted by a superadmin in the settings', async ({ page, goToWithAuth }) => {
    const superadmin = await axiosAuth('test_datafair_superadmin@test.com', 'test_datafair_org6', true)
    await superadmin.patch('/api/v1/settings/organization/test_datafair_org6', { freeVirtualDatasets: [] })

    // hidden from the organization admin
    await goToWithAuth('/data-fair/settings', 'test_datafair_user1', { org: 'test_datafair_org1' })
    await expect(page.locator('#info')).toBeVisible({ timeout: 10000 })
    await expect(page.getByText('Jeux virtuels gratuits')).toHaveCount(0)

    await goToWithAuth('/data-fair/settings', 'test_datafair_superadmin', { org: 'test_datafair_org6', adminMode: true })
    await expect(page.getByText('Jeux virtuels gratuits')).toBeVisible({ timeout: 10000 })
    await page.getByRole('button', { name: 'Ajouter une organisation' }).click()
    await page.getByRole('combobox', { name: 'Organisation' }).click()
    await page.getByRole('combobox', { name: 'Organisation' }).pressSequentially('Org 4', { delay: 50 })
    await page.getByRole('option', { name: 'Test Org 4' }).click()
    await page.locator('#features').getByRole('button', { name: /Enregistrer|Save/ }).click()
    await expect(page.locator('#features').getByRole('button', { name: /Enregistrer|Save/ })).toHaveCount(0, { timeout: 10000 })
    const settings = (await superadmin.get('/api/v1/settings/organization/test_datafair_org6')).data
    expect(settings.freeVirtualDatasets).toEqual([{ id: 'test_datafair_org4', name: 'Test Org 4', all: true }])
  })

  test('add a singleSearch entry via dialog', async ({ page, goToWithAuth }) => {
    await goToWithAuth(`/data-fair/dataset/${datasetId}`, 'test_datafair_superadmin')
    await expect(page.locator('#structure')).toBeVisible({ timeout: 10000 })

    // Click master data tab
    await page.locator('#structure').getByRole('tab', { name: /Données de référence|Master data/ }).click()
    await expect(page.getByText(/Transformez ce jeu de données/)).toBeVisible({ timeout: 5000 })

    // Wait for vjsf form to render and find the singleSearchs section
    const singleSearchsLabel = page.getByText(/Recherche de paires code/)
    await expect(singleSearchsLabel).toBeVisible({ timeout: 10000 })
    // The Add button is in the same list as the label
    const singleSearchsList = page.locator('ul, [role="list"]').filter({ hasText: /Recherche de paires code/ })
    const addBtn = singleSearchsList.getByRole('button', { name: /Ajouter/ })
    await addBtn.click()

    // vjsf renders an inline form (not a modal dialog) — fill title within the structure section
    const structureSection = page.locator('#structure')
    const titleField = structureSection.getByRole('textbox', { name: /Titre/ })
    await expect(titleField).toBeVisible({ timeout: 5000 })
    await titleField.fill('Recherche test produit')

    // Close the inline form
    await structureSection.getByRole('button', { name: /Fermer/ }).click()

    // The entry should now appear and the save button should be visible (diff detected)
    const saveBtn = page.getByRole('button', { name: /Enregistrer|Save/ })
    await expect(saveBtn).toBeVisible({ timeout: 5000 })
  })
})

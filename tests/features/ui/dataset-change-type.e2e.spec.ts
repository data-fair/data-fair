import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean } from '../../support/axios.ts'
import { sendDataset } from '../../support/workers.ts'
import path from 'path'

const testFile = path.resolve('tests/resources/datasets/dataset1.csv')

test.describe('dataset change type dialog', () => {
  let datasetId: string

  test.beforeEach(async () => {
    await clean()
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = (await ax.post('/api/v1/datasets', { isMetaOnly: true, title: 'meta only', description: 'kept description' })).data
    datasetId = dataset.id
  })

  test('metadata-only to file from the danger zone', async ({ page, goToWithAuth }) => {
    await goToWithAuth(`/data-fair/dataset/${datasetId}`, 'test_datafair_user1')
    const changeType = page.getByRole('button', { name: 'Changer le type' })
    await expect(changeType).toBeVisible({ timeout: 10000 })
    await changeType.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('button', { name: 'Confirmer' })).toBeDisabled()

    await dialog.getByRole('radio', { name: /^Fichier/ }).click()
    await expect(dialog.getByRole('button', { name: 'Confirmer' })).toBeDisabled()
    await dialog.locator('input[type="file"]').first().setInputFiles(testFile)
    await dialog.getByRole('button', { name: 'Confirmer' }).click()

    await expect(dialog).not.toBeVisible({ timeout: 30000 })
    await expect(page.getByText('dataset1.csv').first()).toBeVisible({ timeout: 30000 })
    await expect(page).toHaveURL(new RegExp(`/dataset/${datasetId}$`))
  })

  test('metadata-only to editable from the danger zone', async ({ page, goToWithAuth }) => {
    await goToWithAuth(`/data-fair/dataset/${datasetId}`, 'test_datafair_user1')
    const changeType = page.getByRole('button', { name: 'Changer le type' })
    await expect(changeType).toBeVisible({ timeout: 10000 })
    await changeType.click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('radio', { name: /^Éditable/ }).click()
    await expect(dialog.locator('input[type="file"]')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Confirmer' }).click()

    await expect(dialog).not.toBeVisible({ timeout: 30000 })
    await expect(page.getByRole('listitem').filter({ hasText: /^Structure$/ })).toBeVisible({ timeout: 30000 })
  })

  test('file to metadata-only lists what is lost before deleting the data', async ({ page, goToWithAuth }) => {
    const file = await sendDataset('datasets/dataset1.csv', await axiosAuth('test_datafair_user1@test.com'))
    await goToWithAuth(`/data-fair/dataset/${file.id}`, 'test_datafair_user1')
    const changeType = page.getByRole('button', { name: 'Changer le type' })
    await expect(changeType).toBeVisible({ timeout: 10000 })
    await changeType.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('radio')).toHaveCount(2)
    await dialog.getByRole('radio', { name: /^Métadonnées seules/ }).click()
    await expect(dialog.getByText(/Toutes les données sont supprimées/)).toBeVisible()
    await dialog.getByRole('button', { name: 'Confirmer' }).click()

    await expect(dialog).not.toBeVisible({ timeout: 30000 })
    await expect(page.getByRole('listitem').filter({ hasText: /^Exploration des données$/ })).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`/dataset/${file.id}$`))
  })
})

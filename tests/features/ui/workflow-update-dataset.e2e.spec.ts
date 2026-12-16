import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean } from '../../support/axios.ts'
import { waitForFinalize } from '../../support/workers.ts'
import FormData from 'form-data'

test.describe('update dataset workflow', () => {
  test.beforeEach(clean)

  test('the review step of a rejected upload stays reachable after leaving the page', async ({ page, goToWithAuth }) => {
    const owner = await axiosAuth('test_datafair_user1@test.com')
    const form = new FormData()
    form.append('file', Buffer.from('siret,site\n1,https://exemple.fr\n2,https://autre.fr\n'), 'entreprises.csv')
    form.append('body', JSON.stringify({ title: 'Entreprises' }))
    let dataset = (await owner.post('/api/v1/datasets', form, { headers: { 'Content-Length': form.getLengthSync(), ...form.getHeaders() } })).data
    dataset = await waitForFinalize(owner, dataset.id)
    const schema = dataset.schema.filter((p: any) => !p['x-calculated'])
      .map((p: any) => p.key === 'site' ? { ...p, pattern: '^https?://[a-z.]+$' } : p)
    await owner.patch(`/api/v1/datasets/${dataset.id}`, { schema })
    await waitForFinalize(owner, dataset.id)
    const attachmentForm = new FormData()
    attachmentForm.append('attachment', Buffer.from('siret,erreur\n3,site\n'), 'erreurs.csv')
    const attachment = (await owner.post(`/api/v1/datasets/${dataset.id}/metadata-attachments`, attachmentForm, { headers: { 'Content-Length': attachmentForm.getLengthSync(), ...attachmentForm.getHeaders() } })).data
    await owner.patch(`/api/v1/datasets/${dataset.id}`, { attachments: [{ ...attachment, type: 'file', title: 'Rapport d\'erreurs' }] })

    await goToWithAuth('/data-fair/embed/workflow/update-dataset?owner=user:test_datafair_user1', 'test_datafair_user1')
    await page.getByText('Entreprises', { exact: true }).click()
    await page.locator('input[type="file"]').first().setInputFiles({ name: 'entreprises.csv', mimeType: 'text/csv', buffer: Buffer.from('siret,site\n1,https://exemple.fr\n2,pas-une-url\n') })
    await page.getByRole('button', { name: 'Continuer' }).click()
    await page.getByRole('button', { name: 'Mettre à jour' }).click()
    await expect(page).toHaveURL(new RegExp(`updated=${dataset.id}`))
    const diagnostic = page.getByRole('link', { name: 'Télécharger le diagnostic' })
    await expect(diagnostic).toBeVisible({ timeout: 30000 })

    // back on the page, the review step of the last upload is shown again
    await page.reload()
    await expect(diagnostic).toBeVisible({ timeout: 15000 })
    await expect(page.getByRole('link', { name: 'Rapport d\'erreurs' })).toBeVisible()

    // without an upload in the session, the review step is reachable from the dataset choice
    await page.getByRole('button', { name: /Jeu de données/ }).click()
    await expect(page).not.toHaveURL(/updated=/)
    await page.getByText('Entreprises', { exact: true }).click()
    await page.getByRole('button', { name: /Résultat/ }).click()
    await expect(diagnostic).toBeVisible({ timeout: 15000 })
  })
})

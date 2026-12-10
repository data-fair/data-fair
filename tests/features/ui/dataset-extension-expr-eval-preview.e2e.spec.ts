// The preview of a calculated column evaluates the expression on the rows of the dataset table,
// with every column of the row passed as a parameter.
import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean } from '../../support/axios.ts'
import { waitForFinalize } from '../../support/workers.ts'

test.describe('calculated column preview', () => {
  test.beforeEach(clean)

  test('evaluates the expression on the values of each row', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const { data: dataset } = await ax.post('/api/v1/datasets', {
      isRest: true,
      title: 'Villes',
      schema: [{ key: 'city', type: 'string' }, { key: 'pop', type: 'integer' }],
      extensions: [{ active: true, type: 'exprEval', expr: 'CONCAT(city, " / ", pop)', property: { key: 'calc', type: 'string' } }]
    })
    await waitForFinalize(ax, dataset.id)
    await ax.post(`/api/v1/datasets/${dataset.id}/_bulk_lines`, [{ city: 'Quimper', pop: 63000 }, { city: 'Brest' }])
    await waitForFinalize(ax, dataset.id)

    await goToWithAuth(`/data-fair/dataset/${dataset.id}`, 'test_datafair_user1')
    const structure = page.locator('#structure')
    await expect(structure).toBeVisible({ timeout: 15000 })
    await structure.getByRole('tab', { name: /Enrichissements|Extensions/ }).click()
    await structure.getByTitle("Éditer l'expression").click()

    const dialog = page.locator('.v-dialog')
    await expect(dialog.getByRole('cell', { name: 'Quimper / 63000' })).toBeVisible({ timeout: 10000 })
    // an empty value is passed as null, as in the worker that computes the column
    await expect(dialog.getByRole('cell', { name: 'Brest / ', exact: true })).toBeVisible()
  })
})

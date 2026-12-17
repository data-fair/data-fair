import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean } from '../../support/axios.ts'
import { sendDataset, waitForFinalize } from '../../support/workers.ts'

test.describe('embed dataset table page', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test('displays dataset table with data', { tag: '@smoke' }, async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = await sendDataset('datasets/dataset1.csv', ax)

    await goToWithAuth(`/data-fair/embed/dataset/${dataset.id}/table`, 'test_datafair_user1')
    await expect(page.locator('table')).toBeVisible({ timeout: 10000 })
  })

  // the pages are read as compact-json (array rows under a list of columns), rebuilt as objects per row
  test('reads its pages as compact-json', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = await sendDataset('datasets/dataset1.csv', ax)

    const linesUrls: string[] = []
    page.on('request', req => { if (req.url().includes('/lines?')) linesUrls.push(req.url()) })
    await goToWithAuth(`/data-fair/embed/dataset/${dataset.id}/table`, 'test_datafair_user1')
    await expect(page.getByRole('cell', { name: 'koumoul' })).toBeVisible({ timeout: 10000 })
    await expect(page.getByRole('cell', { name: 'adresse inconnue' })).toBeVisible()
    await expect(page.getByText('2 lignes', { exact: true })).toBeVisible()
    expect(linesUrls.length).toBeGreaterThan(0)
    for (const url of linesUrls) expect(new URL(url).searchParams.get('format')).toBe('compact-json')
  })

  // a missing value is null in a compact-json row: its cell stays empty, and the line still opens in the edit form
  test('shows a missing value as an empty cell and edits its line', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = (await ax.post('/api/v1/datasets', {
      isRest: true,
      title: 'Villes',
      schema: [{ key: 'city', type: 'string', title: 'Ville' }, { key: 'pop', type: 'integer', title: 'Population' }]
    })).data
    await waitForFinalize(ax, dataset.id)
    await ax.post(`/api/v1/datasets/${dataset.id}/_bulk_lines`, [{ _id: 'quimper', city: 'Quimper', pop: 63000 }, { _id: 'brest', city: 'Brest' }])
    await waitForFinalize(ax, dataset.id)

    await goToWithAuth(`/data-fair/dataset/${dataset.id}/edit-data`, 'test_datafair_user1')
    const brest = page.locator('tbody tr').filter({ hasText: 'Brest' })
    await expect(brest).toBeVisible({ timeout: 15000 })
    const popIndex = await page.locator('thead th').evaluateAll(ths => ths.findIndex(th => th.textContent?.includes('Population')))
    expect(popIndex).toBeGreaterThan(-1)
    await expect(brest.locator('td').nth(popIndex)).toHaveText('')
    await expect(page.locator('tbody tr').filter({ hasText: 'Quimper' }).locator('td').nth(popIndex)).toHaveText('63 000')
    await expect(page.locator('tbody').getByText(/null|undefined/)).toHaveCount(0)

    await brest.getByTitle('Éditer une ligne').click()
    const dialog = page.locator('.v-dialog')
    await expect(dialog.getByLabel('Ville')).toHaveValue('Brest')
    await dialog.getByLabel('Population').fill('140000')
    const saved = page.waitForResponse(res => res.url().endsWith(`/datasets/${dataset.id}/lines`) && res.request().method() === 'POST')
    await dialog.getByRole('button', { name: 'Enregistrer' }).click()
    expect((await saved).ok()).toBe(true)
    await waitForFinalize(ax, dataset.id)
    expect((await ax.get(`/api/v1/datasets/${dataset.id}/lines/brest`)).data).toMatchObject({ city: 'Brest', pop: 140000 })
  })

  // the form drops the values its schema does not declare: it must not read the line before the schema is there
  test('keeps the values of a line opened before the JSON schema has loaded', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = (await ax.post('/api/v1/datasets', { isRest: true, title: 'Villes', schema: [{ key: 'city', type: 'string', title: 'Ville' }] })).data
    await waitForFinalize(ax, dataset.id)
    await ax.post(`/api/v1/datasets/${dataset.id}/_bulk_lines`, [{ _id: 'brest', city: 'Brest' }])
    await waitForFinalize(ax, dataset.id)

    let releaseSchema!: () => void
    const schemaHeld = new Promise<void>(resolve => { releaseSchema = resolve })
    await page.route(`**/api/v1/datasets/${dataset.id}/schema*`, async route => {
      await schemaHeld
      await route.continue()
    })

    await goToWithAuth(`/data-fair/dataset/${dataset.id}/edit-data`, 'test_datafair_user1')
    const lineRead = page.waitForResponse(`**/api/v1/datasets/${dataset.id}/lines/brest*`)
    await page.locator('tbody tr').filter({ hasText: 'Brest' }).getByTitle('Éditer une ligne').click({ timeout: 15000 })
    await (await lineRead).finished()
    await expect(page.locator('.v-dialog').getByText('Éditer une ligne')).toBeVisible()
    releaseSchema()

    await expect(page.locator('.v-dialog').getByLabel('Ville')).toHaveValue('Brest')
  })

  test('hides the pagination buttons when every line fits on one page', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = await sendDataset('datasets/dataset1.csv', ax)

    await goToWithAuth(`/data-fair/embed/dataset/${dataset.id}/table?pagination=true&interaction=sort`, 'test_datafair_user1')
    await expect(page.locator('tbody tr')).toHaveCount(2, { timeout: 10000 })
    await expect(page.locator('.v-toolbar')).toHaveCount(0)
  })

  test('selects a line from the card list display', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = await sendDataset('datasets/dataset1.csv', ax)

    await goToWithAuth(`/data-fair/embed/dataset/${dataset.id}/table?display=list&selectable=true`, 'test_datafair_user1')
    const card = page.locator('.dataset-table-card').filter({ hasText: 'koumoul' })
    await card.getByTitle('Sélectionner la ligne').click()
    await expect(page).toHaveURL(/_id_eq=/)
    await expect(card.getByTitle('Désélectionner la ligne')).toBeVisible()
  })

  // a line _id is free text in REST datasets and used to be part of a CSS selector, breaking the menu
  test('opens the value menu of a card whose line _id is not a valid CSS identifier', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = (await ax.post('/api/v1/datasets', { isRest: true, title: 'Dotted ids', schema: [{ key: 'city', type: 'string' }] })).data
    await waitForFinalize(ax, dataset.id)
    await ax.post(`/api/v1/datasets/${dataset.id}/_bulk_lines`, [{ _id: 'box.1', city: 'Quimper' }])

    await goToWithAuth(`/data-fair/embed/dataset/${dataset.id}/table?display=list`, 'test_datafair_user1')
    await page.locator('.dataset-table-card').getByText('Quimper', { exact: true }).click({ timeout: 10000 })
    await expect(page.getByText('Ajouter un filtre')).toBeVisible()
  })

  // the infinite-scroll sentinel stays visible on a short list and used to fetch the first page a
  // second time while the filter reset was loading it, duplicating the cards
  test('does not duplicate cards when filtering the card list display', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = await sendDataset('datasets/dataset1.csv', ax)

    await goToWithAuth(`/data-fair/embed/dataset/${dataset.id}/table?display=list`, 'test_datafair_user1')
    const cards = page.locator('.dataset-table-card')
    await expect(cards).toHaveCount(2, { timeout: 10000 })
    await cards.getByText('koumoul', { exact: true }).click()
    await page.getByText('Ajouter un filtre').click()
    await page.getByText('Égal à une valeur').click()
    await page.locator('.v-overlay').getByText('koumoul', { exact: true }).click()
    await expect(page.getByText('1 ligne', { exact: true })).toBeVisible()
    await expect(cards).toHaveCount(1)
  })

  // the card menu filters depend on the "filters" interaction only, as the table header menus do
  test('filters from the card menu when cell interactions are disabled', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = await sendDataset('datasets/dataset1.csv', ax)

    await goToWithAuth(`/data-fair/embed/dataset/${dataset.id}/table?display=list&interaction=-cells`, 'test_datafair_user1')
    const cards = page.locator('.dataset-table-card')
    await expect(cards).toHaveCount(2, { timeout: 10000 })
    await cards.getByText('koumoul', { exact: true }).click()
    await page.getByText('Ajouter un filtre').click()
    await page.getByText('Égal à une valeur').click()
    await page.locator('.v-overlay').getByText('koumoul', { exact: true }).click()
    await expect(cards).toHaveCount(1)
  })

  // the sentinel stays visible when a filter fails, and used to retry the failing page in a loop
  test('does not retry a failing page of the card list display in a loop', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = await sendDataset('datasets/dataset1.csv', ax)

    await goToWithAuth(`/data-fair/embed/dataset/${dataset.id}/table?display=list`, 'test_datafair_user1')
    await expect(page.locator('.dataset-table-card')).toHaveCount(2, { timeout: 10000 })
    let failures = 0
    page.on('response', res => { if (res.url().includes('/lines?') && res.status() === 400) failures++ })
    // a value over 200 characters cannot be filtered exactly, the API answers 400
    await page.evaluate(() => {
      const url = new URL(window.location.href)
      url.searchParams.set('id_eq', 'x'.repeat(250))
      window.postMessage(['df-parent', 'updateSrc', url.href], '*')
    })
    await expect.poll(() => failures).toBe(1)
    await page.waitForTimeout(2000)
    expect(failures).toBe(1)
  })

  test('displays dataset journal', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = await sendDataset('datasets/dataset1.csv', ax)

    await goToWithAuth(`/data-fair/embed/dataset/${dataset.id}/journal`, 'test_datafair_user1')
    await expect(page.getByText('le jeu de données a été entièrement traité')).toBeVisible({ timeout: 10000 })
  })

  // Regression for #1755: when an embedding parent drops a filter from the URL via <d-frame>
  // (an in-app router.replace, not a reload), the table must refetch without that filter.
  // `id_in=koumoul` is a single-value "in" filter, normalized to "eq" internally by addFilter,
  // which also guards against a naive removal loop matching operators by strict equality.
  test('refetches when a URL filter is removed externally', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = await sendDataset('datasets/dataset1.csv', ax)

    await goToWithAuth(`/data-fair/embed/dataset/${dataset.id}/table?id_in=koumoul`, 'test_datafair_user1')

    // the filter is applied: only the matching row is shown
    await expect(page.getByRole('cell', { name: 'koumoul' })).toBeVisible({ timeout: 10000 })
    await expect(page.getByRole('cell', { name: 'bidule' })).toHaveCount(0)

    // simulate the parent <d-frame> removing the filter: an updateSrc message without the query
    // triggers router.replace in-app (window.parent === window for a standalone embed page)
    await page.evaluate(() => {
      const url = new URL(window.location.href)
      url.search = ''
      window.postMessage(['df-parent', 'updateSrc', url.href], '*')
    })

    // the table must refetch without the filter: the previously filtered-out row appears
    await expect(page.getByRole('cell', { name: 'bidule' })).toBeVisible({ timeout: 10000 })
    await expect(page.getByRole('cell', { name: 'koumoul' })).toBeVisible()
  })
})

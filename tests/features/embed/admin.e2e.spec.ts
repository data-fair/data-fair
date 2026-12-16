import { test as base, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean } from '../../support/axios.ts'
import { waitForDatasetError } from '../../support/workers.ts'
import fs from 'fs-extra'
import FormData from 'form-data'

const test = base.extend<{ goToAsAdmin: (path: string) => Promise<void> }>({
  goToAsAdmin: async ({ goToWithAuth }, use) => {
    await use(path => goToWithAuth(path, 'test_datafair_superadmin', { adminMode: true }))
  }
})

test.describe('admin pages', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test('displays info page with status and services', async ({ page, goToAsAdmin }) => {
    // the version badges come from img.shields.io: a slow answer delays the load event past the goto timeout
    await page.route('https://img.shields.io/**', route => route.abort())
    await goToAsAdmin('/data-fair/admin/info')
    await expect(page.getByRole('columnheader', { name: 'Statut' })).toBeVisible({ timeout: 10000 })
    await expect(page.getByRole('columnheader', { name: 'Version installée' })).toBeVisible({ timeout: 10000 })
    const row = page.getByRole('row', { name: /data-fair - Back Office/ })
    await expect(row).toBeVisible({ timeout: 10000 })
    await expect(row.getByRole('progressbar')).toHaveCount(0, { timeout: 10000 })
    // the admin status of data-fair (its single node dev elasticsearch is yellow: degraded, never in error)
    await expect(row.getByText(/^(Opérationnel|Dégradé)$/)).toBeVisible()
  })

  test('folds the pull requests of a staging build and what was merged since the release', async ({ page, goToAsAdmin }) => {
    await page.route('https://img.shields.io/**', route => route.abort())
    // a staging build's BUILD.json, as the staging rebuild writes it
    const pr = (number: number, title: string) => ({ number, title, sha: String(number), url: `https://github.com/data-fair/data-fair/pull/${number}` })
    await page.route('**/data-fair/api/v1/admin/info', route => route.fulfill({
      json: {
        version: 'staging',
        commit: 'f'.repeat(40),
        baseCommit: 'a'.repeat(40),
        pullRequests: [pr(12, 'Staging change')],
        excludedPullRequests: [{ ...pr(14, 'Conflicting change'), reason: 'conflict' }],
        releaseTag: 'v6.24.2',
        mergedSinceRelease: [pr(10, 'Merged change'), { sha: 'b'.repeat(40), title: 'Direct push' }]
      }
    }))
    await goToAsAdmin('/data-fair/admin/info')
    const row = page.getByRole('row', { name: /data-fair - Back Office/ })
    await expect(row.getByText('1 exclue(s)')).toBeVisible({ timeout: 10000 })
    // folded: the cell only counts them
    await expect(page.getByText('Staging change')).toHaveCount(0)
    await expect(page.getByText('Merged change')).toHaveCount(0)

    await row.getByRole('button', { name: '1 pull request en recette' }).click()
    await expect(page.getByText('Staging change')).toBeVisible()
    await expect(page.getByText(/Conflicting change \(exclue, conflit à rebaser\)/)).toBeVisible()
    await expect(page.getByText('Merged change')).toHaveCount(0)

    await row.getByRole('button', { name: '2 fusionnées depuis v6.24.2' }).click()
    await expect(page.getByRole('link', { name: '#10' })).toHaveAttribute('href', 'https://github.com/data-fair/data-fair/pull/10')
    await expect(page.getByRole('link', { name: 'bbbbbbb' })).toHaveAttribute('href', `https://github.com/data-fair/data-fair/commit/${'b'.repeat(40)}`)
    await expect(page.getByRole('link', { name: 'comparer sur GitHub' })).toHaveAttribute('href', `https://github.com/data-fair/data-fair/compare/v6.24.2...${'a'.repeat(40)}`)

    await row.getByRole('button', { name: '1 pull request en recette' }).click()
    await expect(page.getByText('Staging change')).toHaveCount(0)
  })

  test('displays errors page listing datasets in error', async ({ page, goToAsAdmin }) => {
    // the errors listing is global (all owners), so asserting an EMPTY datasets state
    // would break whenever the shared dev env contains deliberately-errored datasets
    // (e.g. seeded as dev data). Seed our own errored dataset (owned by
    // a test user, removed by clean()) and assert it is listed.
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const form = new FormData()
    form.append('file', fs.readFileSync('./tests/resources/csv-cases/dataset-bad-separators.csv'), 'dataset-bad-separators.csv')
    const res = await ax.post('/api/v1/datasets', form, { headers: { 'Content-Length': form.getLengthSync(), ...form.getHeaders() } })
    let dataset = await waitForDatasetError(ax, res.data.id)
    // wait for the terminal error state (errorRetryDelay=0: the automatic retry fails
    // instantly too) so the status cannot flip back while the page loads
    const deadline = Date.now() + 10000
    while ((dataset.status !== 'error' || dataset.errorRetry) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200))
      dataset = (await ax.get(`/api/v1/datasets/${res.data.id}`)).data
    }

    await goToAsAdmin('/data-fair/admin/errors')
    await expect(page.getByText(dataset.title).first()).toBeVisible({ timeout: 10000 })
    await expect(page.getByText('Aucune application en erreur')).toBeVisible({ timeout: 10000 })
  })

  test('displays owners page with title', async ({ page, goToAsAdmin }) => {
    await goToAsAdmin('/data-fair/admin/owners')
    await expect(page.getByRole('heading', { name: 'Propriétaires' })).toBeVisible({ timeout: 10000 })
  })

  test('displays base-apps page with title', async ({ page, goToAsAdmin }) => {
    await goToAsAdmin('/data-fair/admin/base-apps')
    await expect(page.getByRole('heading', { name: "Modèles d'application" })).toBeVisible({ timeout: 10000 })
  })

  // The agents page is now a pure d-frame embedding the /agents/admin/ service, which owns
  // the title and the account/organization selector. Assert the embed, not the iframe's content.
  test('displays agents page as a d-frame embedding the agents admin service', async ({ page, goToAsAdmin }) => {
    await goToAsAdmin('/data-fair/admin/agents')
    const dFrame = page.locator('d-frame#agents')
    await expect(dFrame).toBeAttached({ timeout: 10000 })
    const src = await dFrame.getAttribute('src')
    expect(src).toContain('/agents/admin/')
  })
})

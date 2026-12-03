import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean } from '../../support/axios.ts'
import { waitForFinalize } from '../../support/workers.ts'

test.describe('dataset table multi-valued account column', () => {
  let datasetId: string

  test.beforeAll(async () => {
    await clean()
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = (await ax.post('/api/v1/datasets/account-multivalued', {
      isRest: true,
      title: 'account-multivalued',
      schema: [
        { key: 'label', type: 'string' },
        { key: 'accounts', type: 'string', separator: ', ', 'x-refersTo': 'https://github.com/data-fair/lib/account' }
      ]
    })).data
    datasetId = dataset.id
    await ax.post(`/api/v1/datasets/${datasetId}/_bulk_lines`, [{ label: 'refs', accounts: 'user:test_user1, organization:test_org1:dep1, 1' }])
    await waitForFinalize(ax, datasetId)
  })

  test('shows an avatar on each value that is an account reference', async ({ page, goToWithAuth }) => {
    await goToWithAuth(`/data-fair/dataset/${datasetId}/table`, 'test_datafair_user1')
    const chips = page.locator('tbody tr').first().locator('.v-chip')
    await expect(chips).toHaveCount(3)
    await expect(chips.nth(0).locator('.v-avatar img')).toHaveAttribute('src', /\/api\/avatars\/user\/test_user1\/avatar\.png$/)
    await expect(chips.nth(1).locator('.v-avatar img')).toHaveAttribute('src', /\/api\/avatars\/organization\/test_org1\/dep1\/avatar\.png$/)
    await expect(chips.nth(2).locator('.v-avatar')).toHaveCount(0)
  })
})

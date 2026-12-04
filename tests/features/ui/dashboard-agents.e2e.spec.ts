import { test, expect } from '../../fixtures/login.ts'
import { clean } from '../../support/axios.ts'
import { serviceUp } from '../../support/optional-services.ts'

// The card frames the agents service's embed page and hides when that page reports that it has nothing to show.
// The embed is mocked where its content matters: what it lists is the agents service's own tested contract.
const embedPage = (empty: boolean) => `<!doctype html><html><body><p id="mock-agents">Mock agents</p>
<script>window.parent.postMessage(['df-child', 'custom', ${JSON.stringify({ type: 'agents-compact', empty })}], '*')</script></body></html>`

const mockEmbed = (page: any, empty: boolean) =>
  page.route('**/agents/embed/agents-compact*', (route: any) => route.fulfill({ contentType: 'text/html', body: embedPage(empty) }))

test.describe('dashboard agents card', () => {
  test.beforeAll(async () => {
    await clean()
  })

  test.beforeEach(async () => {
    test.skip(!(await serviceUp('AGENTS_PORT')), 'the agents service is not running')
  })

  test('is shown in the side column of an organization when the embed has content', async ({ page, goToWithAuth }) => {
    await mockEmbed(page, false)
    await goToWithAuth('/data-fair/', 'test_datafair_user1', { org: 'test_datafair_org1' })
    const card = page.getByTestId('dashboard-agents')
    await expect(card).toBeVisible({ timeout: 10000 })
    await expect(card.getByRole('heading', { name: 'Agents' })).toBeVisible()
    await expect(card.frameLocator('iframe').locator('#mock-agents')).toBeAttached()
    await expect(card.getByRole('link', { name: 'Voir les agents' })).toHaveAttribute('href', /\/data-fair\/agents-activity$/)
  })

  test('offers no link to the admin-only agents page to a member who is not an admin', async ({ page, goToWithAuth }) => {
    await mockEmbed(page, false)
    await goToWithAuth('/data-fair/', 'test_datafair_user8', { org: 'test_datafair_org1' })
    const card = page.getByTestId('dashboard-agents')
    await expect(card).toBeVisible({ timeout: 10000 })
    await expect(card.frameLocator('iframe').locator('#mock-agents')).toBeAttached()
    await expect(card.getByRole('link', { name: 'Voir les agents' })).toHaveCount(0)
  })

  test('hides itself when the embed reports that it is empty', async ({ page, goToWithAuth }) => {
    await mockEmbed(page, true)
    await goToWithAuth('/data-fair/', 'test_datafair_user1', { org: 'test_datafair_org1' })
    await expect(page.getByText('Test Org 1 Administrateur')).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId('dashboard-agents')).toBeHidden({ timeout: 10000 })
  })

  test('is absent on a personal account', async ({ page, goToWithAuth }) => {
    await mockEmbed(page, false)
    await goToWithAuth('/data-fair/', 'test_datafair_user1')
    await expect(page.getByText('Espace personnel')).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId('dashboard-agents')).toHaveCount(0)
  })

  test('the real embed of an organization without agent hides the card', async ({ page, goToWithAuth }) => {
    await goToWithAuth('/data-fair/', 'test_datafair_user1', { org: 'test_datafair_org1' })
    await expect(page.getByText('Test Org 1 Administrateur')).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId('dashboard-agents')).toBeHidden({ timeout: 15000 })
  })
})

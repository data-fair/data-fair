import { test, expect } from '../../fixtures/login.ts'
import { clean } from '../../support/axios.ts'

// The follow-ups route belongs to the agents service (its own tested contract): it is mocked here, the line is data-fair's.
const followUps = (results: { agentId: string, title: string, count: number }[]) => ({ count: results.reduce((a, r) => a + r.count, 0), results })

const mockFollowUps = (page: any, body: any, calls: string[] = []) =>
  page.route('**/agents/api/autonomous-agents/*/*/follow-ups*', (route: any) => {
    calls.push(route.request().url())
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) })
  })

test.describe('dashboard to do card, agent runs', () => {
  test.beforeAll(async () => {
    await clean()
  })

  test('shows N agent runs need follow-up for an org admin', async ({ page, goToWithAuth }) => {
    await mockFollowUps(page, followUps([{ agentId: 'a1', title: 'Agent 1', count: 2 }, { agentId: 'a2', title: 'Agent 2', count: 1 }]))
    await goToWithAuth('/data-fair/', 'test_datafair_user1', { org: 'test_datafair_org1' })
    const line = page.getByText('3 · Exécutions d\'agents à traiter')
    await expect(line).toBeVisible({ timeout: 10000 })
    await line.locator('xpath=ancestor::*[contains(@class,"dashboard-todo-item")]').getByRole('link').click()
    await expect(page).toHaveURL(/\/data-fair\/agents-activity$/)
  })

  test('links to the agent\'s runs when one agent has them all', async ({ page, goToWithAuth }) => {
    await mockFollowUps(page, followUps([{ agentId: 'a1', title: 'Agent 1', count: 1 }]))
    await goToWithAuth('/data-fair/', 'test_datafair_user1', { org: 'test_datafair_org1' })
    const line = page.getByText('1 · Exécution d\'agent à traiter')
    await expect(line).toBeVisible({ timeout: 10000 })
    const link = line.locator('xpath=ancestor::*[contains(@class,"dashboard-todo-item")]').getByRole('link')
    await expect(link).toHaveAttribute('href', /\/agents-activity\/agents\/a1\?view=runs&followUp=open$/)
  })

  test('a department admin sees no line and no failed-check notice', async ({ page, goToWithAuth }) => {
    const calls: string[] = []
    await mockFollowUps(page, followUps([{ agentId: 'a1', title: 'Agent 1', count: 1 }]), calls)
    await goToWithAuth('/data-fair/', 'test_datafair_user4', { org: 'test_datafair_org1', dep: 'dep1' })
    await expect(page.getByText('À traiter', { exact: true })).toBeVisible({ timeout: 10000 })
    await expect(page.getByText('Rien à traiter, tout est à jour.')).toBeVisible({ timeout: 10000 })
    await expect(page.getByText('Exécution d\'agent à traiter')).toHaveCount(0)
    await expect(page.getByText('Certaines vérifications n\'ont pas abouti.')).toHaveCount(0)
    expect(calls).toEqual([])
  })
})

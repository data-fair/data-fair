import { test, expect } from '../../fixtures/login.ts'
import { clean } from '../../support/axios.ts'
import { serviceUp } from '../../support/optional-services.ts'

// The host's side of the crumbs contract of a framed page (architecture conventions, "Embedded UIs"): the framed
// page posts the crumbs of each of its views, and they must survive a navigation inside the frame that moves the
// host's route, as well as a direct load. The framed page is a fake served by page.route: what it posts is the
// framed service's own tested contract. Its link reproduces the order of a real framed page: the crumbs of the next
// view first, then the state change that moves the host's URL.
const framedPage = `<!doctype html><html><body>
<a id="to-view" href="#">Next view</a>
<script>
const crumbs = () => location.pathname.endsWith('/agents/a1')
  ? [{ text: 'Agents', to: '/agents-activity' }, { text: 'Agent one', to: '/agents-activity/agents/a1?view=tasks' }, { text: 'Tasks' }]
  : [{ text: 'Agents' }]
parent.postMessage(['df-child', 'init'], '*')
parent.postMessage({ breadcrumbs: crumbs() }, '*')
document.getElementById('to-view').addEventListener('click', event => {
  event.preventDefault()
  const base = location.pathname.replace(/\\/agents\\/a1$/, '').replace(/\\/$/, '')
  history.pushState(null, '', base + '/agents/a1')
  parent.postMessage({ breadcrumbs: crumbs() }, '*')
  parent.postMessage(['df-child', 'stateChange', 'push', location.href], '*')
})
</script></body></html>`

const mockFrame = (page: any) =>
  page.route('**/agents/organization/**', (route: any) => route.fulfill({ contentType: 'text/html', body: framedPage }))

test.describe('crumbs of a framed page', () => {
  test.beforeAll(async () => {
    await clean()
  })

  test.beforeEach(async () => {
    test.skip(!(await serviceUp('AGENTS_PORT')), 'the agents service is not running')
  })

  test('stay drawn after a click inside the frame that moves the host route', async ({ page, goToWithAuth }) => {
    await mockFrame(page)
    await goToWithAuth('/data-fair/agents-activity', 'test_datafair_user1', { org: 'test_datafair_org1' })
    const banner = page.getByRole('banner')
    await expect(banner.getByText('Agents', { exact: true })).toBeVisible({ timeout: 10000 })
    await page.frameLocator('#agents-activity iframe').getByRole('link', { name: 'Next view' }).click()
    await expect(page).toHaveURL(/\/data-fair\/agents-activity\/agents\/a1$/)
    await expect(banner.getByText('Tasks', { exact: true })).toBeVisible()
    await expect(banner.getByRole('link', { name: 'Agent one' })).toHaveAttribute('href', '/data-fair/agents-activity/agents/a1?view=tasks')
  })

  test('are drawn on a direct load of a deep view, their links keeping their query', async ({ page, goToWithAuth }) => {
    await mockFrame(page)
    await goToWithAuth('/data-fair/agents-activity/agents/a1', 'test_datafair_user1', { org: 'test_datafair_org1' })
    const banner = page.getByRole('banner')
    await expect(banner.getByText('Tasks', { exact: true })).toBeVisible({ timeout: 10000 })
    await expect(banner.getByRole('link', { name: 'Agent one' })).toHaveAttribute('href', '/data-fair/agents-activity/agents/a1?view=tasks')
  })
})

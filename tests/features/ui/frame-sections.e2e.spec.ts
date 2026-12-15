import { test, expect } from '../../fixtures/login.ts'
import { clean } from '../../support/axios.ts'

// The portals manager is one app framed by 3 pages of the back-office (portals, pages, reuses): a link from one section
// to another must move the host's URL. The framed page is a fake served by page.route, it posts the d-frame messages
// of the real one: the parent URL of its link, then its state change.
const framedPage = `<!doctype html><html><body>
<h1></h1>
<a id="to-pages">Pages of the portal</a>
<script>
const target = location.origin + '/portals-manager/pages?portal=p1'
document.querySelector('h1').textContent = location.pathname + location.search
addEventListener('message', event => {
  if (event.data[1] === 'parentUrl') document.getElementById('to-pages').href = event.data[3]
  if (event.data[1] === 'updateSrc') {
    history.replaceState(null, '', event.data[2])
    document.querySelector('h1').textContent = location.pathname + location.search
  }
})
parent.postMessage(['df-child', 'init'], '*')
parent.postMessage(['df-child', 'addParentUrlListener', target], '*')
document.getElementById('to-pages').addEventListener('click', event => {
  event.preventDefault()
  history.replaceState(null, '', target)
  parent.postMessage(['df-child', 'stateChange', 'push', location.href], '*')
})
</script></body></html>`

test.describe('sections of the portals manager', () => {
  test.beforeAll(async () => {
    await clean()
  })

  test('a link to another section moves the host URL, and back returns to the first one', async ({ page, goToWithAuth }) => {
    await page.route(/\/portals-manager\/(portals|pages)/, (route) => route.fulfill({ contentType: 'text/html', body: framedPage }))
    await goToWithAuth('/data-fair/portals/p1', 'test_datafair_user1', { org: 'test_datafair_org1' })

    const link = page.frameLocator('#portals-manager-portals iframe').getByRole('link', { name: 'Pages of the portal' })
    await expect(link).toHaveAttribute('href', /\/data-fair\/pages\?portal=p1$/, { timeout: 10000 })
    await link.click()
    await expect(page).toHaveURL(/\/data-fair\/pages\?portal=p1$/)
    await expect(page.frameLocator('#portals-manager-pages iframe').getByRole('heading')).toHaveText('/portals-manager/pages?portal=p1')

    await page.goBack()
    await expect(page).toHaveURL(/\/data-fair\/portals\/p1$/)
    await expect(page.frameLocator('#portals-manager-portals iframe').getByRole('heading')).toHaveText('/portals-manager/portals/p1')
  })
})

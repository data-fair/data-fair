import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, anonymousAx, clean, checkPendingTasks, mockAppUrl, config, apiUrl } from '../../support/axios.ts'
import { clearPublicationSitesCache } from '../../support/workers.ts'

const orgAdmin = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
const portalUser = await axiosAuth('test_datafair_user2@test.com')
const otherUser = await axiosAuth('test_datafair_user3@test.com')

const portalUrl = `http://${process.env.DEV_HOST}:${process.env.NGINX_PORT2}`
const portalApi = `${portalUrl}/data-fair/api/v1`
const site = 'data-fair-portals:portal1'

const setupPortal = async (userVisualisations: any) => {
  await orgAdmin.post('/api/v1/settings/organization/test_datafair_org1/publication-sites', {
    type: 'data-fair-portals', id: 'portal1', url: portalUrl, settings: { userVisualisations }
  })
  await clearPublicationSitesCache()
}

const publishedDataset = async (opts: { public?: boolean, published?: boolean } = {}) => {
  const dataset = (await orgAdmin.post('/api/v1/datasets', { isRest: true, title: 'portal dataset', schema: [] })).data
  if (opts.public !== false) await orgAdmin.put(`/api/v1/datasets/${dataset.id}/permissions`, [{ classes: ['read'] }])
  if (opts.published !== false) await orgAdmin.patch(`/api/v1/datasets/${dataset.id}`, { publicationSites: [site] })
  return dataset
}

test.describe('visualisations of portal users', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('a visualisation created on a portal is tagged and readable there only', async () => {
    await setupPortal({ enabled: true })
    // the tag never comes from a body
    await assert.rejects(portalUser.post(`${portalApi}/applications`, { url: mockAppUrl('monapp1'), originSite: 'data-fair-portals:other' }), (err: any) => err.status === 400)
    const app = (await portalUser.post(`${portalApi}/applications`, { url: mockAppUrl('monapp1') })).data
    assert.equal(app.originSite, site)
    assert.equal(app.owner.type, 'user')

    assert.equal((await portalUser.get(`${portalApi}/applications/${app.id}`)).data.id, app.id)
    const mine = (await portalUser.get(`${portalApi}/applications`, { params: { originSite: site, mine: true } })).data
    assert.deepEqual(mine.results.map((a: any) => a.id), [app.id])
    // the catalog of the portal stays the site owner's
    const catalog = (await portalUser.get(`${portalApi}/applications`)).data
    assert.equal(catalog.results.length, 0)

    // created on the back-office domain, it is not a visualisation of the portal
    const boApp = (await portalUser.post('/api/v1/applications', { url: mockAppUrl('monapp1') })).data
    assert.equal(boApp.originSite, undefined)
    await assert.rejects(portalUser.get(`${portalApi}/applications/${boApp.id}`), (err: any) => err.status === 404)
  })

  test('creation is refused when disabled, outside the allow-list or over quota', async () => {
    await setupPortal({ enabled: false })
    await assert.rejects(portalUser.post(`${portalApi}/applications`, { url: mockAppUrl('monapp1') }), (err: any) => err.status === 403)

    await setupPortal({ enabled: true, baseApplications: [mockAppUrl('monapp2')], maxPerUser: 1 })
    await assert.rejects(portalUser.post(`${portalApi}/applications`, { url: mockAppUrl('monapp1') }), (err: any) => err.status === 400)
    await portalUser.post(`${portalApi}/applications`, { url: mockAppUrl('monapp2') })
    await assert.rejects(portalUser.post(`${portalApi}/applications`, { url: mockAppUrl('monapp2') }), (err: any) => err.status === 429)
  })

  test('only public datasets published on the portal can be configured', async () => {
    await setupPortal({ enabled: true })
    const app = (await portalUser.post(`${portalApi}/applications`, { url: mockAppUrl('monapp1') })).data
    const ok = await publishedDataset()
    const privateDataset = await publishedDataset({ public: false })
    const unpublished = await publishedDataset({ published: false })

    await portalUser.put(`${portalApi}/applications/${app.id}/config`, { datasets: [{ id: ok.id, href: `${portalApi}/datasets/${ok.id}` }] })
    for (const dataset of [privateDataset, unpublished]) {
      await assert.rejects(portalUser.put(`${portalApi}/applications/${app.id}/config`, { datasets: [{ id: dataset.id, href: `${portalApi}/datasets/${dataset.id}` }] }),
        (err: any) => err.status === 400)
      await assert.rejects(portalUser.put(`${portalApi}/applications/${app.id}/configuration-draft`, { datasets: [{ id: dataset.id, href: `${portalApi}/datasets/${dataset.id}` }] }),
        (err: any) => err.status === 400)
    }
  })

  test('a visualisation cannot be published directly nor get keys', async () => {
    await setupPortal({ enabled: true })
    const app = (await portalUser.post(`${portalApi}/applications`, { url: mockAppUrl('monapp1') })).data
    await assert.rejects(portalUser.patch(`${portalApi}/applications/${app.id}`, { requestedPublicationSites: [site] }), (err: any) => err.status === 400)
    await assert.rejects(portalUser.post(`${portalApi}/applications/${app.id}/keys`, [{ title: 'k' }]), (err: any) => err.status === 400)
  })

  test('shared publicly, it opens for anyone, and says so when its dataset disappears', async () => {
    await setupPortal({ enabled: true })
    const dataset = await publishedDataset()
    const app = (await portalUser.post(`${portalApi}/applications`, { url: mockAppUrl('monapp1') })).data
    await portalUser.put(`${portalApi}/applications/${app.id}/config`, { datasets: [{ id: dataset.id, href: `${portalApi}/datasets/${dataset.id}` }] })

    await assert.rejects(otherUser.get(`${portalApi}/applications/${app.id}`), (err: any) => err.status === 403)
    await portalUser.put(`${portalApi}/applications/${app.id}/permissions`, [{ classes: ['read'] }])
    const res = await anonymousAx.get(`${portalUrl}/data-fair/app/${app.id}`)
    assert.equal(res.headers['x-robots-tag'], 'noindex')
    assert.ok(!res.data.includes('Visualisation indisponible'))
    // reached by its link only
    assert.equal((await anonymousAx.get(`${portalApi}/applications`, { params: { originSite: site } })).data.count, 0)

    await orgAdmin.patch(`/api/v1/datasets/${dataset.id}`, { publicationSites: [] })
    const unavailable = await anonymousAx.get(`${portalUrl}/data-fair/app/${app.id}`)
    assert.ok(unavailable.data.includes('Visualisation indisponible'))
    const status = (await portalUser.get(`${portalApi}/applications/${app.id}`)).data
    assert.equal(status.status, 'error')
    assert.ok(status.errorMessage.startsWith('datasetUnavailable'))

    await orgAdmin.patch(`/api/v1/datasets/${dataset.id}`, { publicationSites: [site] })
    await anonymousAx.get(`${portalUrl}/data-fair/app/${app.id}`)
    assert.equal((await portalUser.get(`${portalApi}/applications/${app.id}`)).data.status, 'configured')
  })

  test('a proposal to the portal copies the visualisation into the portal owner account', async () => {
    await setupPortal({ enabled: true })
    const dataset = await publishedDataset()
    const app = (await portalUser.post(`${portalApi}/applications`, { url: mockAppUrl('monapp1'), title: 'Proposed' })).data
    await portalUser.put(`${portalApi}/applications/${app.id}/config`, { datasets: [{ id: dataset.id, href: `${portalApi}/datasets/${dataset.id}` }] })
    const secret = { headers: { 'x-secret-key': config.secretKeys.portals } }
    const owner = { type: 'organization', id: 'test_datafair_org1', name: 'Org 1' }
    const proposal = { site, owner, submitter: { type: 'user', id: 'test_datafair_user2' } }

    await assert.rejects(portalUser.post(`/api/v1/applications/${app.id}/site-copy`, proposal), (err: any) => err.status === 401)
    await assert.rejects(anonymousAx.post(`${apiUrl}/api/v1/applications/${app.id}/site-copy`, { ...proposal, submitter: { type: 'user', id: 'test_datafair_user3' } }, secret), (err: any) => err.status === 403)
    await assert.rejects(anonymousAx.post(`${apiUrl}/api/v1/applications/${app.id}/site-copy`, { ...proposal, site: 'data-fair-portals:other' }, secret), (err: any) => err.status === 400)

    const copy = (await anonymousAx.post(`${apiUrl}/api/v1/applications/${app.id}/site-copy`, proposal, secret)).data
    const read = (await orgAdmin.get(`/api/v1/applications/${copy.id}`)).data
    assert.equal(read.title, 'Proposed')
    assert.equal(read.owner.id, 'test_datafair_org1')
    assert.equal(read.originSite, undefined)
    assert.deepEqual(read.proposedFrom, { site, application: app.id, submitter: { type: 'user', id: 'test_datafair_user2' } })
    assert.equal((await orgAdmin.get(`/api/v1/applications/${copy.id}/config`)).data.datasets[0].id, dataset.id)
    // reached by its link on the portal, listed nowhere
    assert.equal((await anonymousAx.get(`${portalApi}/applications/${copy.id}`)).data.id, copy.id)
    assert.equal((await anonymousAx.get(`${portalApi}/applications`)).data.count, 0)

    await anonymousAx.delete(`${apiUrl}/api/v1/applications/${copy.id}/site-copy`, secret)
    await assert.rejects(orgAdmin.get(`/api/v1/applications/${copy.id}`), (err: any) => err.status === 404)
    // only a copy goes this way
    await anonymousAx.delete(`${apiUrl}/api/v1/applications/${app.id}/site-copy`, secret)
    assert.equal((await portalUser.get(`${portalApi}/applications/${app.id}`)).data.id, app.id)
  })
})

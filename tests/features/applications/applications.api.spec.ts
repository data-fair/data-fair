import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import FormData from 'form-data'
import { axios, axiosAuth, clean, checkPendingTasks, config, mockAppUrl, mockAppId, directoryUrl } from '../../support/axios.ts'
import { sendDataset, fileExists, clearDatasetCache, setupMockRoute, clearMockRoutes } from '../../support/workers.ts'
import { collectNotifs, expectNotif } from '../../support/notifications.ts'

const anonymous = axios()
const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const testSuperadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)

const captureUrl = `http://localhost:${process.env.NGINX_PORT}/capture`

// base applications are global and unowned: another context sharing the stack can register its own, so the
// specs only look at the ones of the dev config (monapp1, monapp2, monapp3)
const ownBaseAppUrls = ['monapp1', 'monapp2', 'monapp3'].map(mockAppUrl)
const ours = (results: any[]) => results.filter((a: any) => ownBaseAppUrls.includes(a.url))
// the refusal of a base application named by an id the owner may not use, not another 400
const unknownBaseApp = (err: any) => err.status === 400 && /unknown base application/.test(JSON.stringify(err.data))

const sendAttachment = async (ax: any, appId: string, attachmentName: string) => {
  const attachmentForm = new FormData()
  attachmentForm.append('attachment', fs.readFileSync('./tests/resources/' + attachmentName), attachmentName)
  await ax.post(`/api/v1/applications/${appId}/attachments`, attachmentForm, { headers: { 'Content-Length': attachmentForm.getLengthSync(), ...attachmentForm.getHeaders() } })
  await ax.patch('/api/v1/applications/' + appId, { attachments: [{ type: 'file', name: 'avatar.jpeg', title: 'Avatar' }] })
}

test.describe('Applications', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('Get public base applications', async () => {
    const ax = anonymous
    const res = await ax.get('/api/v1/base-applications?size=100')
    assert.equal(res.status, 200)
    assert.equal(ours(res.data.results).length, 2)
  })

  test('Get privately readable base app', async () => {
    // Only public at first
    const ax = testUser1
    let res = await ax.get('/api/v1/base-applications?size=100&privateAccess=user:test_datafair_user1')
    assert.equal(res.status, 200)
    assert.equal(ours(res.data.results).length, 2)
    const baseApp1 = ours(res.data.results)[0]
    assert.ok(baseApp1)
    assert.equal(baseApp1.public, true)
    assert.equal(baseApp1.datasetsFilters.length, 2)
    assert.deepEqual(baseApp1.datasetsFilters[0]['field-type'], ['integer', 'number'])
    assert.deepEqual(baseApp1.datasetsFilters[0].select, ['id', 'title', 'schema', 'userPermissions'])
    const baseApp3 = ours(res.data.results)[1]
    assert.ok(baseApp3)
    assert.equal(baseApp3.public, true)
    assert.equal(baseApp3.datasetsFilters.length, 1)
    assert.deepEqual(baseApp3.datasetsFilters[0].select, ['id', 'title', 'schema'])

    // super admin patchs the private one
    const adminAx = testSuperadmin
    res = await adminAx.get('/api/v1/admin/base-applications?size=100')
    assert.equal(res.status, 200)
    assert.equal(ours(res.data.results).length, 3)
    await adminAx.patch(`/api/v1/base-applications/${mockAppId('monapp2')}`, {
      privateAccess: [{ type: 'user', id: 'test_datafair_user1' }, { type: 'user', id: 'test_datafair_another' }]
    })
    assert.equal(res.status, 200)

    // User sees the public and private base app
    res = await ax.get('/api/v1/base-applications?size=100&privateAccess=user:test_datafair_user1')
    assert.equal(res.status, 200)
    assert.equal(ours(res.data.results).length, 3)
    const baseApp = res.data.results.find((a: any) => a.url === mockAppUrl('monapp2'))
    assert.equal(baseApp.privateAccess.length, 1)
  })

  test('A search of base applications that matches nothing hints to list them without q', async () => {
    const res = await testUser1.get('/api/v1/base-applications', { params: { q: 'zzzunmatchedword' } })
    assert.equal(res.data.count, 0)
    assert.equal(res.data.hints.length, 1)
    assert.match(res.data.hints[0], /without q/)
    const all = await testUser1.get('/api/v1/base-applications', { params: { size: 100 } })
    assert.equal(all.data.hints, undefined, 'no hint on a listing without q')
  })

  test('an error of the published version lives next to a draft, and is notified once', async () => {
    const ax = testUser1
    const { data: app } = await ax.post('/api/v1/applications', { title: 'in error', url: mockAppUrl('monapp1') })
    const url = `/api/v1/applications/${app.id}`
    const read = async () => (await ax.get(url)).data
    const errorEvents = async () => (await ax.get(`${url}/journal`)).data.filter((e: any) => e.type === 'error').length
    await ax.put(`${url}/configuration`, {})

    // two views at the same time, then the same error in another language
    await Promise.all([1, 2, 3].map(() => ax.post(`${url}/error`, { message: 'colonne introuvable' })))
    await ax.post(`${url}/error`, { message: 'column not found' })
    assert.equal((await read()).status, 'error')
    assert.equal((await read()).errorMessage, 'column not found')
    assert.equal(await errorEvents(), 1)

    // a draft does not repair the published version
    await ax.put(`${url}/configuration-draft`, { first: true })
    assert.equal((await read()).status, 'error')
    await ax.post(`${url}/error`, { message: 'column not found' })
    assert.equal((await read()).status, 'error')
    assert.equal((await read()).errorMessage, 'column not found')
    assert.equal(await errorEvents(), 1)

    // without the draft, the published version is still in error
    await ax.delete(`${url}/configuration-draft`)
    assert.equal((await read()).status, 'error')

    await ax.put(`${url}/configuration`, { first: true })
    assert.equal((await read()).status, 'configured')
    assert.equal((await read()).errorMessage, undefined)
    await ax.post(`${url}/error`, { message: 'column not found' })
    assert.equal(await errorEvents(), 2)
  })

  test('the declared error is kept as plain text everywhere it goes', async () => {
    const ax = testUser1
    const { data: app } = await ax.post('/api/v1/applications', { title: 'plain error', url: mockAppUrl('monapp1') })
    const url = `/api/v1/applications/${app.id}`
    await ax.put(`${url}/configuration`, {})
    for (const message of [undefined, { nested: true }, 12]) {
      await assert.rejects(ax.post(`${url}/error`, { message }), (err: any) => err.status === 400)
    }
    const notifs = await collectNotifs()
    const message = 'La colonne « Coûts & recettes » < 2024 est introuvable'
    await ax.post(`${url}/error`, { message })
    await ax.post(`${url}/error`, { message }, { headers: { referer: 'http://localhost/?draft=true' } })
    const read = (await ax.get(url)).data
    assert.equal(read.errorMessage, message)
    assert.equal(read.errorMessageDraft, message)
    const event = (await ax.get(`${url}/journal`)).data.find((e: any) => e.type === 'error')
    assert.equal(event.data, message)
    const captured = await notifs.waitFor(1, { keyPrefix: 'data-fair:application-error:' })
    expectNotif(captured, `data-fair:application-error:${app.id}`)
    assert.ok(captured[0].body.fr.includes(message), captured[0].body.fr)
  })

  test('a new configuration or model through PATCH or PUT clears the error, metadata does not', async () => {
    const ax = testUser1
    const { data: app } = await ax.post('/api/v1/applications', { title: 'patched error', url: mockAppUrl('monapp1') })
    const url = `/api/v1/applications/${app.id}`
    const read = async () => (await ax.get(url)).data
    await ax.put(`${url}/configuration`, { first: 1 })

    await ax.post(`${url}/error`, { message: 'broken' })
    await ax.patch(url, { title: 'renamed', configuration: { first: 1 } })
    assert.equal((await read()).status, 'error')
    await ax.patch(url, { configuration: { first: 2 } })
    assert.equal((await read()).status, 'configured')
    assert.equal((await read()).errorMessage, undefined)

    await ax.post(`${url}/error`, { message: 'broken' })
    await ax.patch(url, { url: mockAppUrl('monapp2') })
    assert.equal((await read()).status, 'configured')

    await ax.post(`${url}/error`, { message: 'broken' })
    const { id, slug, ...body } = await read()
    const writable = { title: body.title, url: body.url, configuration: body.configuration }
    await ax.put(url, writable)
    assert.equal((await read()).status, 'error')
    await ax.put(url, { ...writable, configuration: { first: 3 } })
    assert.equal((await read()).status, 'configured')
    assert.equal((await read()).errorMessage, undefined)
  })

  test('Create an application from the id of a base application', async () => {
    const ax = testUser1
    const res = await ax.post('/api/v1/applications', { title: 'by id', baseApp: { id: mockAppId('monapp1') } })
    assert.equal(res.status, 201)
    assert.equal(res.data.url, mockAppUrl('monapp1'))
    assert.equal(res.data.baseApp.id, mockAppId('monapp1'))

    await assert.rejects(ax.post('/api/v1/applications', { title: 'unknown', baseApp: { id: 'unknown-base-app' } }), unknownBaseApp)
    await assert.rejects(ax.post('/api/v1/applications', { title: 'none' }), { status: 400 })
    // for an owner the caller cannot create for, the permission answers before the base application: no probing
    const otherOwner = { type: 'organization', id: 'test_datafair_org2', name: 'Test Org 2' }
    await assert.rejects(ax.post('/api/v1/applications', { title: 'probe', owner: otherOwner, baseApp: { id: 'unknown-base-app' } }), { status: 403 })
    // monapp2 is private: refused until the account is given access to it
    await assert.rejects(ax.post('/api/v1/applications', { title: 'private', baseApp: { id: mockAppId('monapp2') } }), unknownBaseApp)
    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId('monapp2')}`, { privateAccess: [{ type: 'user', id: 'test_datafair_user1' }] })
    const priv = await ax.post('/api/v1/applications', { title: 'private', baseApp: { id: mockAppId('monapp2') } })
    assert.equal(priv.data.url, mockAppUrl('monapp2'))

    // a PUT creation names it the same way
    const put = await ax.put('/api/v1/applications/test_datafair_by_base_app_id', { title: 'put by id', baseApp: { id: mockAppId('monapp1') } })
    assert.equal(put.status, 201)
    assert.equal(put.data.url, mockAppUrl('monapp1'))
  })

  test('A base application by id is checked for the application\'s owner: organization, department, deprecated', async () => {
    const org = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
    const dep = await axiosAuth('test_datafair_user6@test.com', 'test_datafair_org1')
    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId('monapp2')}`, { privateAccess: [{ type: 'organization', id: 'test_datafair_org1' }] })
    const byOrg = await org.post('/api/v1/applications', { title: 'org', baseApp: { id: mockAppId('monapp2') } })
    assert.equal(byOrg.data.owner.type, 'organization')
    assert.equal(byOrg.data.url, mockAppUrl('monapp2'))
    const byDep = await dep.post('/api/v1/applications', { title: 'dep', baseApp: { id: mockAppId('monapp2') } })
    assert.equal(byDep.data.owner.department, 'dep1')
    assert.equal(byDep.data.url, mockAppUrl('monapp2'))
    // the user's own account is not in the private access
    await assert.rejects(testUser1.post('/api/v1/applications', { title: 'user', baseApp: { id: mockAppId('monapp2') } }), unknownBaseApp)

    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId('monapp3')}`, { deprecated: true })
    try {
      await assert.rejects(testUser1.post('/api/v1/applications', { title: 'deprecated', baseApp: { id: mockAppId('monapp3') } }), unknownBaseApp)
    } finally {
      await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId('monapp3')}`, { deprecated: false })
    }
  })

  test('A PUT update switching base application by id checks the existing owner and keeps url and baseApp together', async () => {
    const org = await axiosAuth('test_datafair_user1@test.com', 'test_datafair_org1')
    const { data: app } = await org.post('/api/v1/applications', { title: 'org app', url: mockAppUrl('monapp1') })
    // reserved to the user's own account, not to the application's owner: the owner of the body does not count
    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId('monapp2')}`, { privateAccess: [{ type: 'user', id: 'test_datafair_user1' }] })
    await assert.rejects(org.put(`/api/v1/applications/${app.id}`, { title: 'org app', baseApp: { id: mockAppId('monapp2') }, owner: { type: 'user', id: 'test_datafair_user1', name: 'Test User1' } }), unknownBaseApp)

    await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId('monapp2')}`, { privateAccess: [{ type: 'organization', id: 'test_datafair_org1' }] })
    const put = await org.put(`/api/v1/applications/${app.id}`, { title: 'org app', baseApp: { id: mockAppId('monapp2') } })
    assert.equal(put.status, 200)
    const read = (await org.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(read.url, mockAppUrl('monapp2'))
    assert.equal(read.baseApp.id, mockAppId('monapp2'))
    assert.equal(read.baseApp.url, mockAppUrl('monapp2'))
  })

  test('Get base apps completed with contextual dataset', async () => {
    const ax = testUser1
    const adminAx = testSuperadmin
    await adminAx.patch(`/api/v1/base-applications/${mockAppId('monapp2')}`, { privateAccess: [{ type: 'user', id: 'test_datafair_user1' }] })
    const dataset = await sendDataset('datasets/dataset1.csv', ax)
    const res = await ax.get('/api/v1/base-applications?size=100&privateAccess=user:test_datafair_user1&dataset=' + dataset.id)
    assert.equal(res.status, 200)
    assert.equal(ours(res.data.results).length, 3)
    const app = res.data.results.find((a: any) => a.url === mockAppUrl('monapp2'))
    assert.equal(app.category, 'autre')
    assert.equal(app.disabled.length, 1)
    assert.equal(app.disabled[0], 'N\'utilise pas de jeu de données comme source.')
  })

  test('Get applications when not authenticated', async () => {
    const ax = anonymous
    const res = await ax.get('/api/v1/applications')
    assert.equal(res.status, 200)
    assert.equal(res.data.count, 0)
  })

  test('Access an unknown applicationId on proxy endpoint', async () => {
    const ax = anonymous
    await assert.rejects(
      ax.get('/app/unknownId'),
      { status: 404 }
    )
  })

  test('Post an application configuration, read it, update it and delete it', { tag: '@smoke' }, async () => {
    const ax = testUser1
    let res = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })
    assert.equal(res.status, 201)

    const appId = res.data.id
    res = await ax.get('/api/v1/applications')
    assert.equal(res.status, 200)
    assert.ok(res.data.count >= 1)
    res = await ax.get('/api/v1/applications/' + appId)
    assert.equal(res.data.url, mockAppUrl('monapp1'))
    res = await ax.get('/api/v1/applications/' + appId + '/api-docs.json')
    assert.ok(res.data.openapi)
    res = await ax.get('/api/v1/applications/' + appId + '/config')
    assert.equal(res.status, 200)
    res = await ax.patch('/api/v1/applications/' + appId, { title: 'Test application config' })
    assert.equal(res.status, 200)
    assert.equal(res.data.title, 'Test application config')
    res = await ax.delete('/api/v1/applications/' + appId)
    assert.equal(res.status, 204)
    res = await ax.get('/api/v1/applications')
    assert.equal(res.status, 200)
    assert.equal(res.data.count, 0)
  })

  test('Manage the custom configuration part of the object', async () => {
    const ax = testUser1

    let dataset = await sendDataset('datasets/split.csv', ax)
    const datasetRefInit = (await ax.get('/api/v1/datasets', { params: { id: dataset.id, select: 'id' } })).data.results[0]
    const dataset2 = await sendDataset('datasets/split.csv', ax)
    const datasetRefInit2 = (await ax.get('/api/v1/datasets', { params: { id: dataset2.id, select: 'id' } })).data.results[0]

    let res = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })
    const appId = res.data.id
    res = await ax.put('/api/v1/applications/' + appId + '/config', {
      datasets: [{ id: dataset.id, href: datasetRefInit.href }, { id: dataset2.id, href: datasetRefInit2.href }]
    })
    assert.equal(res.status, 200)
    res = await ax.get('/api/v1/applications/' + appId + '/config')
    assert.equal(res.status, 200)
    assert.equal(res.data.datasets.length, 2)
    assert.equal(res.data.datasets[0].title, 'split')
    assert.deepEqual(res.data.datasets[1].applicationKeyPermissions, { operations: ['readSafeSchema', 'createLine'] })
    res = await ax.get('/api/v1/applications', { params: { dataset: 'nope' } })
    assert.equal(res.data.count, 0)
    res = await ax.get('/api/v1/applications', { params: { dataset: dataset.id } })
    assert.equal(res.data.count, 1)

    // the read enriches the dataset references (slug, finalizedAt, the selected fields); schemaOnly serves the
    // configuration form's view, the keys its schema declares refreshed and nothing more
    res = await ax.get('/api/v1/applications/' + appId + '/configuration')
    assert.ok(res.data.datasets[0].slug)
    res = await ax.get('/api/v1/applications/' + appId + '/configuration', { params: { schemaOnly: true } })
    assert.equal(res.status, 200)
    assert.equal(res.data.datasets[0].slug, undefined)
    assert.equal(res.data.datasets[0].title, 'split')

    await ax.patch('/api/v1/datasets/' + dataset.id, { title: 'changed title' })
    res = await ax.get('/api/v1/applications/' + appId + '/configuration-draft')
    assert.equal(res.status, 200)
    assert.equal(res.data.datasets.length, 2)
    assert.equal(res.data.datasets[0].title, 'changed title')

    dataset = (await ax.get('/api/v1/datasets/' + dataset.id)).data
    assert.equal(dataset.extras.applications.length, 1)
  })

  test('Filter applications by a child application they use', async () => {
    const ax = testUser1

    // a child application (a visualization used by others)
    const { data: childApp } = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })
    const childRef = (await ax.get('/api/v1/applications', { params: { id: childApp.id, select: 'id' } })).data.results[0]

    // a parent application referencing the child in its configuration
    const { data: parentApp } = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })
    let res = await ax.put('/api/v1/applications/' + parentApp.id + '/config', {
      applications: [{ id: childApp.id, href: childRef.href }]
    })
    assert.equal(res.status, 200)

    // querying applications using an unknown child returns nothing
    res = await ax.get('/api/v1/applications', { params: { application: 'nope' } })
    assert.equal(res.data.count, 0)

    // querying applications using the child returns the parent
    res = await ax.get('/api/v1/applications', { params: { application: childApp.id } })
    assert.equal(res.data.count, 1)
    assert.equal(res.data.results[0].id, parentApp.id)

    // size=0 returns only the count (used by the "used by" link)
    res = await ax.get('/api/v1/applications', { params: { application: childApp.id, size: 0 } })
    assert.equal(res.data.count, 1)
    assert.equal(res.data.results.length, 0)
  })

  test('Use an application through the application proxy', { tag: '@smoke' }, async () => {
    const ax = testUser1
    const adminAx = testSuperadmin

    const dataset = await sendDataset('datasets/split.csv', ax)
    const datasetRefInit = (await ax.get('/api/v1/datasets', { params: { id: dataset.id, select: 'id' } })).data.results[0]
    const dataset2 = await sendDataset('datasets/split.csv', ax)
    const datasetRefInit2 = (await ax.get('/api/v1/datasets', { params: { id: dataset2.id, select: 'id' } })).data.results[0]

    let res = await ax.post('/api/v1/applications', {
      url: mockAppUrl('monapp1'),
      title: 'Répartition des équipements sportifs',
      configuration: {
        datasets: [
          { id: dataset.id, href: datasetRefInit.href },
          { id: dataset2.id, href: datasetRefInit2.href }
        ]
      }
    })
    const appId = res.data.id

    res = await ax.get(`/app/${appId}/dir1/info.txt`)
    assert.equal(res.status, 200)
    assert.equal(res.data, 'into txt dir1')
    // The same content is returned with or without a trailing slash
    res = await ax.get(`/app/${appId}/`)
    assert.equal(res.status, 200)
    assert.ok(res.headers['content-type'].startsWith('text/html'))
    assert.ok(res.data.includes('My app body'))
    // applications are embedded by portals, never a destination of their own
    assert.equal(res.headers['x-robots-tag'], 'noindex, indexifembedded')
    res = await ax.get(`/api/v1/applications/${appId}`)
    assert.equal(res.status, 200)
    // the json api stays indexable, it serves public data
    assert.equal(res.headers['x-robots-tag'], undefined)
    res = await ax.get('/app/' + appId)
    assert.equal(res.status, 200)
    assert.ok(res.data.includes('My app body'))
    res = await ax.get(`/app/${appId}/index.html`)
    assert.equal(res.status, 200)
    assert.ok(res.data.includes('My app body'))

    // The configuration is injected
    assert.ok(res.data.includes('window.APPLICATION={'))
    const application = JSON.parse(/>window\.APPLICATION=(.*);</.exec(res.data)![1])
    assert.ok(application.configuration)
    assert.ok(application.configuration.datasets?.length, '1')
    assert.deepEqual(Object.keys(application.configuration.datasets[0]).sort(), ['finalizedAt', 'href', 'id', 'schema', 'slug', 'title', 'userPermissions'])
    assert.deepEqual(Object.keys(application.configuration.datasets[1]).sort(), ['applicationKeyPermissions', 'finalizedAt', 'href', 'id', 'schema', 'slug', 'title', 'userPermissions'])

    // The language of the served document is set from the request locale and replaces
    // whatever the application declares (the mock serves lang="zz"): a document without a
    // language, or with a wrong one, fails WCAG 3.1.1 / RGAA 8.3-8.4
    assert.ok(/<html[^>]*\slang="(fr|en)"/.test(res.data), 'the html element carries the served locale')
    assert.ok(!res.data.includes('lang="zz"'), 'the language declared by the application is replaced')

    // Same for the title: the ones declared by the application name its model in the catalog,
    // the served document must be titled after the application itself (WCAG 2.4.2 / RGAA 8.6).
    // The mock declares two of them (one per language) and none must survive.
    assert.ok(res.data.includes('<title>Répartition des équipements sportifs</title>'), 'the document is titled after the application')
    assert.equal((res.data.match(/<title[ >]/g) || []).length, 1, 'the document declares a single title')
    assert.ok(!res.data.includes('<title>Base app model name</title>'), 'the title declared by the application is replaced')
    assert.ok(!res.data.includes('<title lang="fr">'), 'the other language variant is dropped too')
    // The model keeps naming itself in the base app metadata, which the proxy does not touch
    assert.equal(application.baseApp.meta.title, 'Nom du modèle', 'the base app metadata still names the model')

    // A link to the manifest is injected
    assert.ok(res.data.includes(`<link rel="manifest" crossorigin="use-credentials" href="/data-fair/app/${appId}/manifest.json">`))
    // The app reference a service worker
    assert.ok(res.data.includes('/app-sw.js'))
    // the app contains the brand embed (cf config.brand.embed)
    assert.ok(res.data.includes('<div hidden="">application embed</div>'))

    // no brand embed if the specific limit is defined
    await adminAx.post('/api/v1/limits/user/test_datafair_user1', { hide_brand: { limit: 1 }, lastUpdate: new Date().toISOString() }, { params: { key: config.secretKeys.limits } })
    res = await ax.get('/app/' + appId)
    assert.equal(res.data.includes('<div hidden="">application embed</div>'), false)
  })

  test('Title a proxied application that declares no title', async () => {
    const ax = testUser1
    // monapp3 serves an index.html without any title element
    let res = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp3'), title: 'Consommation énergétique' })
    res = await ax.get(`/app/${res.data.id}`)
    assert.equal(res.status, 200)
    assert.ok(res.data.includes('<title>Consommation énergétique</title>'), 'the title element is inserted')
  })

  test('Point the site theme resources of a proxied application to hashed or overridden URLs', async () => {
    // the canonical references of an application following the theme of its site
    await setupMockRoute({
      path: '/test_datafair_themeapp/index.html',
      contentType: 'text/html',
      body: `<html><head>
        <meta name="application-name" content="themeapp">
        <link href="/simple-directory/api/sites/_theme.css" rel="stylesheet">
        <script src="/simple-directory/api/sites/_public.js"></script>
        <script>window.APPLICATION=%APPLICATION%;</script>
      </head><body>themed app</body></html>`
    })
    await setupMockRoute({ path: '/test_datafair_themeapp/config-schema.json', body: {} })
    try {
      await testSuperadmin.post('/api/v1/base-applications', { url: mockAppUrl('test_datafair_themeapp') })
      await testSuperadmin.patch(`/api/v1/base-applications/${mockAppId('test_datafair_themeapp')}`, { public: true })
      const ax = testUser1
      const themeApp = (await ax.post('/api/v1/applications', { url: mockAppUrl('test_datafair_themeapp'), title: 'themed' })).data
      const plainApp = (await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1'), title: 'plain' })).data
      const hashes = (await anonymous.get(`${directoryUrl}/api/sites/_hashes`)).data

      // by default the immutable hashed resources of the site
      let html = (await ax.get(`/app/${themeApp.id}/`)).data
      assert.ok(html.includes(`href="/simple-directory/api/sites/${hashes.themeCss}/_theme.css"`), html)
      assert.ok(html.includes(`src="/simple-directory/api/sites/${hashes.publicInfo}/_public.js"`), html)

      // a local override of the theme is passed through to the plain resources
      html = (await ax.get(`/app/${themeApp.id}/`, { params: { _t_primary: 'FFEB3B', _t_secondary: '#004D40', _c_other: 'x' } })).data
      assert.ok(html.includes('href="/simple-directory/api/sites/_theme.css?_t_primary=FFEB3B&amp;_t_secondary=%23004D40"'), html)
      assert.ok(html.includes('src="/simple-directory/api/sites/_public.js?_t_primary=FFEB3B&amp;_t_secondary=%23004D40"'), html)
      assert.equal((html.match(/_public\.js/g) || []).length, 1, 'the public info script is not duplicated')

      // an application that does not load the site theme is left untouched by default
      html = (await ax.get(`/app/${plainApp.id}/`)).data
      assert.ok(!html.includes('/simple-directory/api/sites/'))
      // with an override the public info script is injected, it takes precedence over a site info fetched by the application
      html = (await ax.get(`/app/${plainApp.id}/`, { params: { _t_primary: 'FFEB3B' } })).data
      assert.ok(html.includes('<script src="/simple-directory/api/sites/_public.js?_t_primary=FFEB3B"></script>'), html)
    } finally {
      await clearMockRoutes()
    }
  })

  test('Read base app info of an application', async () => {
    const ax = testUser1
    let res = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })
    const appId = res.data.id
    res = await ax.put('/api/v1/applications/' + appId + '/config', {
      datasets: [{ href: config.publicUrl + '/api/v1/datasets/111' }]
    })
    assert.equal(res.status, 200)
    res = await ax.get('/api/v1/applications/' + appId + '/base-application')
    assert.equal(res.status, 200)
    assert.equal(res.data.applicationName, 'test')
    assert.equal(res.data.image, mockAppUrl('monapp1') + 'thumbnail.png')
  })

  test('Read capture of application', async () => {
    const ax = testUser1
    try {
      await ax.get(captureUrl + '/api/v1/api-docs.json')
    } catch (err: any) {
      console.warn('capture is not available in this test environment')
      // 502: a proxy route to a stopped capture, 404: no route at all
      assert.ok([404, 502].includes(err.status), `unexpected status ${err.status}`)
      return
    }

    const { data: app } = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })
    const { data: dataset } = await ax.post('/api/v1/datasets', { isRest: true, title: 'a rest dataset' })
    await ax.put('/api/v1/applications/' + app.id + '/config', { datasets: [{ href: dataset.href, id: dataset.id }] })
    const updatedAt = (await ax.get('/api/v1/applications/' + app.id)).data.updatedAt
    assert.ok(updatedAt)

    // 1rst call, the capture file is created
    let res = await ax.get('/api/v1/applications/' + app.id + '/capture')
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'image/png')
    assert.equal(res.headers['x-capture-cache-status'], 'MISS')
    assert.equal(res.headers['cache-control'], 'must-revalidate, private, max-age=0')

    // 2nd call, the capture file is served directly
    res = await ax.get('/api/v1/applications/' + app.id + '/capture?updatedAt=' + updatedAt)
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'image/png')
    assert.equal(res.headers['x-capture-cache-status'], 'HIT')
    assert.equal(res.headers['cache-control'], 'must-revalidate, private, max-age=604800')

    // after a config change file should be recreated
    await new Promise(resolve => setTimeout(resolve, 1000))
    await ax.put('/api/v1/applications/' + app.id + '/config', { datasets: [{ href: dataset.href, id: dataset.id }], test: 'ok' })
    res = await ax.get('/api/v1/applications/' + app.id + '/capture')
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'image/png')
    assert.equal(res.headers['x-capture-cache-status'], 'EXPIRED')

    // with some extra param no file cache is used
    res = await ax.get('/api/v1/applications/' + app.id + '/capture?app_test=ok')
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'image/png')
    assert.equal(res.headers['x-capture-cache-status'], 'BYPASS')

    // when an error is thrown it is forwarded
    await assert.rejects(ax.get('/api/v1/applications/' + app.id + '/capture?app_test=1&app_capture-test-error=true'), (err: any) => {
      assert.equal(err.headers['cache-control'], 'no-cache')
      assert.equal(err.status, 500)
      return true
    })
    // when the capture of an expired default thumbnail fails, the previous thumbnail is served,
    // never cached so that a later view retries
    await ax.put('/api/v1/applications/' + app.id + '/config', { datasets: [{ href: dataset.href, id: dataset.id }], test: 'ok2' })
    const newUpdatedAt = (await ax.get('/api/v1/applications/' + app.id)).data.updatedAt
    res = await ax.get('/api/v1/applications/' + app.id + '/capture?updatedAt=' + newUpdatedAt + '&app_capture-test-error=true')
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'image/png')
    assert.equal(res.headers['x-capture-cache-status'], 'STALE')
    assert.equal(res.headers['cache-control'], 'must-revalidate, private, max-age=0')
    // the failure is remembered: the next views get the previous thumbnail without a new capture
    // (a failing capture takes seconds: 2 attempts and a pause)
    const t0 = Date.now()
    res = await ax.get('/api/v1/applications/' + app.id + '/capture?updatedAt=' + newUpdatedAt + '&app_capture-test-error=true')
    assert.equal(res.headers['x-capture-cache-status'], 'STALE')
    assert.ok(Date.now() - t0 < 1000, `the failed capture was attempted again (${Date.now() - t0}ms)`)

    // concurrent views of a thumbnail being generated share its capture, and all get the image
    const { data: app3 } = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })
    const concurrent = await Promise.all([1, 2, 3].map(() => ax.get('/api/v1/applications/' + app3.id + '/capture', { responseType: 'arraybuffer' })))
    for (const r of concurrent) {
      assert.equal(r.status, 200)
      assert.equal(r.headers['content-type'], 'image/png')
      assert.equal(r.headers['x-capture-cache-status'], 'MISS')
      assert.ok(r.data.byteLength > 0)
    }

    // without any previous thumbnail, an error status: an <img> fires its error event and the
    // clients show their fallback, there is no placeholder image
    const { data: app2 } = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })
    await assert.rejects(ax.get('/api/v1/applications/' + app2.id + '/capture?app_capture-test-error=true'), (err: any) => {
      assert.equal(err.status, 502)
      assert.equal(err.headers['x-capture-cache-status'], 'ERROR')
      assert.equal(err.headers['cache-control'], 'must-revalidate, private, max-age=0')
      return true
    })

    // use /print to get a PDF print instead of image capture
    res = await ax.get('/api/v1/applications/' + app.id + '/print?app_test=ok')
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'application/pdf')
  })

  test('Delete an application removes its capture file', async () => {
    const ax = testUser1
    try {
      await ax.get(captureUrl + '/api/v1/api-docs.json')
    } catch (err: any) {
      console.warn('capture is not available in this test environment')
      // 502: a proxy route to a stopped capture, 404: no route at all
      assert.ok([404, 502].includes(err.status), `unexpected status ${err.status}`)
      return
    }

    const { data: app } = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })
    const { data: dataset } = await ax.post('/api/v1/datasets', { isRest: true, title: 'a rest dataset' })
    await ax.put('/api/v1/applications/' + app.id + '/config', { datasets: [{ href: dataset.href, id: dataset.id }] })

    // generate the capture file
    const res = await ax.get('/api/v1/applications/' + app.id + '/capture')
    assert.equal(res.status, 200)
    const capturePath = `captures/${app.id}.png`
    assert.ok(await fileExists(capturePath), 'capture file should exist after generation')

    // deleting the application must remove its capture artifact (capture.captureFilePath must resolve it)
    await ax.delete('/api/v1/applications/' + app.id)
    assert.equal(await fileExists(capturePath), false)
  })

  test('Sort applications by title', async () => {
    const ax = testUser1

    await ax.post('/api/v1/applications', { title: 'aa', url: mockAppUrl('monapp1') })
    await ax.post('/api/v1/applications', { title: 'bb', url: mockAppUrl('monapp1') })
    await ax.post('/api/v1/applications', { title: 'àb', url: mockAppUrl('monapp1') })
    await ax.post('/api/v1/applications', { title: ' àb', url: mockAppUrl('monapp1') })
    await ax.post('/api/v1/applications', { title: '1a', url: mockAppUrl('monapp1') })

    let res = await ax.get('/api/v1/applications', { params: { select: 'title', raw: true, sort: 'title:1' } })
    assert.deepEqual(res.data.results.map((d: any) => d.title), ['1a', 'aa', 'àb', 'àb', 'bb'])
    res = await ax.get('/api/v1/applications', { params: { select: 'id,title', raw: true, sort: 'title:-1' } })
    assert.deepEqual(res.data.results.map((d: any) => d.title), ['bb', 'àb', 'àb', 'aa', '1a'])

    // manage slug unicity
    await ax.patch('/api/v1/applications/' + res.data.results[0].id, { slug: 'test-slug' })
    await assert.rejects(ax.patch('/api/v1/applications/' + res.data.results[1].id, { slug: 'test-slug' }), (error: any) => {
      assert.equal(error.status, 400)
      assert.ok(error.data.includes('Ce slug est déjà utilisé'))
      return true
    })
    res = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1'), title: 'test slug 2', slug: 'test-slug' })
    assert.equal(res.data.slug, 'test-slug-2')
  })

  test('PUT updates writable fields instead of preserving them', async () => {
    const ax = testUser1
    const { data: created } = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1'), title: 'original title' })
    const { id, createdAt, slug } = created

    const res = await ax.put('/api/v1/applications/' + id, { url: mockAppUrl('monapp1'), slug, title: 'updated title' })
    assert.equal(res.status, 200)
    // writable field must be overwritten by the PUT body (the readonly-preservation loop must not copy it back)
    assert.equal(res.data.title, 'updated title')
    // readonly field must be preserved across the replace
    assert.equal(res.data.createdAt, createdAt)
  })

  test('PUT creates several applications with a chosen id for the same owner', async () => {
    const ax = testUser1
    // without a slug, every PUT-created application of an owner indexed a missing _uniqueRefs, so the
    // second one collided on the unique-refs index and fell through to a 404
    for (const id of ['put-created-app1', 'put-created-app2']) {
      const res = await ax.put('/api/v1/applications/' + id, { url: mockAppUrl('monapp1'), title: 'PUT created ' + id })
      assert.equal(res.status, 201)
      assert.equal(res.data.id, id)
      assert.equal(res.data.slug, id)
    }
  })

  test('Reconfiguring an application reconciles old dataset back-references', async () => {
    const ax = testUser1
    const datasetA = await sendDataset('datasets/split.csv', ax)
    const datasetB = await sendDataset('datasets/split.csv', ax)
    const refA = (await ax.get('/api/v1/datasets', { params: { id: datasetA.id, select: 'id' } })).data.results[0]
    const refB = (await ax.get('/api/v1/datasets', { params: { id: datasetB.id, select: 'id' } })).data.results[0]

    const { data: app } = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })
    // first configure referencing dataset A, then reconfigure to reference only dataset B
    await ax.put('/api/v1/applications/' + app.id + '/config', { datasets: [{ id: datasetA.id, href: refA.href }] })
    await ax.put('/api/v1/applications/' + app.id + '/config', { datasets: [{ id: datasetB.id, href: refB.href }] })

    // bust the 30s dataset memoize cache so the GETs below reflect the back-reference sync
    await clearDatasetCache()

    // dataset A must no longer reference the application: the old config has to be reconciled, which
    // requires syncDatasets to receive the previous application as oldApp
    const dsA = (await ax.get('/api/v1/datasets/' + datasetA.id)).data
    assert.equal(dsA.extras?.applications?.length ?? 0, 0)
    // dataset B is now referenced
    const dsB = (await ax.get('/api/v1/datasets/' + datasetB.id)).data
    assert.equal(dsB.extras.applications.length, 1)
  })

  test('emits application-created notif on POST', async () => {
    const ax = testUser1
    const notifs = await collectNotifs()

    const { data: app } = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1'), title: 'notif-test-app' })
    const captured = await notifs.waitFor(1, { keyPrefix: 'data-fair:application-application-created:' })

    expectNotif(captured, `data-fair:application-application-created:${app.slug || app.id}`)
  })

  test('Upload a simple attachment on an application', async () => {
    const ax = testUser1
    let { data: app } = await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })

    await sendAttachment(ax, app.id, 'avatar.jpeg')

    const downloadAttachmentRes = await ax.get(`/api/v1/applications/${app.id}/attachments/avatar.jpeg`)
    assert.equal(downloadAttachmentRes.headers['x-operation'], '{"class":"read","id":"downloadAttachment"}')
    assert.equal(downloadAttachmentRes.status, 200)
    assert.equal(downloadAttachmentRes.headers['content-type'], 'image/jpeg')
    assert.ok(downloadAttachmentRes.headers['last-modified'])
    await assert.rejects(ax.get(`/api/v1/applications/${app.id}/attachments/avatar.jpeg`, { headers: { 'If-Modified-Since': downloadAttachmentRes.headers['last-modified'] } }), { status: 304 })

    app = (await ax.get(`/api/v1/applications/${app.id}`)).data
    assert.equal(app.storage.size, 9755)

    const { data: limits } = await ax.get('/api/v1/limits/user/test_datafair_user1')
    assert.equal(limits.store_bytes.consumption, 9755)
  })
})

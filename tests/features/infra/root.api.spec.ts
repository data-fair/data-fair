import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { axios, axiosAuth, clean, checkPendingTasks, config, apiUrl, anonymousAx, wsUrl } from '../../support/axios.ts'
import { getRawDataset, sendDataset, wsEmit } from '../../support/workers.ts'
import { WsClient } from '@data-fair/lib-node/ws-client.js'

const anonymous = axios()
const testSuperadmin = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)
const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const testSuperadminPersonal = await axiosAuth('test_datafair_superadmin@test.com')
const testUser10 = await axiosAuth('test_datafair_user10@test.com')

const geocoderApi = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../../../tests/resources/geocoder-api.json'), 'utf8'))

test.describe('root', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('Get API documentation', async () => {
    const ax = anonymous
    const res = await ax.get('/api/v1/api-docs.json')
    assert.equal(res.status, 200)
    assert.equal(res.data.openapi, '3.1.0')
  })

  test('Get vocabulary', async () => {
    const ax = anonymous
    const res = await ax.get('/api/v1/vocabulary')
    assert.equal(res.status, 200)
  })

  test('Get service info', async () => {
    const ax = testSuperadmin
    const res = await ax.get('/api/v1/admin/info')
    assert.equal(res.status, 200)
    assert.equal(res.data.version, 'development')
  })

  test('Check API format', async () => {
    const ax = testUser1
    const apiDoc = { ...geocoderApi }
    const res = await ax.post('/api/v1/_check-api', apiDoc)
    assert.equal(res.status, 200)
    delete apiDoc.openapi
    await assert.rejects(
      ax.post('/api/v1/_check-api', apiDoc),
      { status: 400 }
    )
  })

  test('serves streamsaver resources', async () => {
    const ax = anonymous
    const mitm = await ax.get('/streamsaver/mitm.html')
    assert.equal(mitm.status, 200)
    assert.equal(mitm.headers['content-type'], 'text/html; charset=utf-8')
    assert.ok(mitm.data.includes('mitm.html is the lite "man in the middle"'))

    const sw = await ax.get('/streamsaver/sw.js')
    assert.equal(sw.status, 200)
    assert.equal(sw.headers['content-type'], 'text/javascript; charset=utf-8')
    assert.ok(sw.data.includes('self.onmessage'))
  })

  test('Get status', async () => {
    await assert.rejects(anonymous.get('/api/v1/admin/status'), (err: any) => err.status === 401)
    await assert.rejects(testSuperadminPersonal.get('/api/v1/admin/status'), (err: any) => err.status === 403)
    const res = await testSuperadmin.get('/api/v1/admin/status')
    assert.equal(res.status, 200)
    // data-fair's own dependencies only: no check of simple-directory
    assert.deepEqual(res.data.details.map((d: any) => d.name), ['mongodb', 'elasticsearch', 'data-dir', 'clamav'])
    // the single node elasticsearch of the dev environment is yellow: a warning, never an error
    assert.ok(res.data.details.every((d: any) => d.status !== 'error'))
    assert.notEqual(res.data.status, 'error')
  })

  test('Ping service', async () => {
    const res = await anonymous.get('/api/v1/ping')
    assert.equal(res.status, 200)
    assert.equal(res.data, 'ok')
    assert.match(String(res.headers['cache-control']), /no-store/)
  })

  test('Platform ping', async () => {
    const res = await anonymous.get('/api/v1/platform/ping')
    assert.equal(res.status, 200)
    assert.equal(res.data, 'ok')
    assert.match(String(res.headers['cache-control']), /no-store/)
  })

  test('Check identities secret key', async () => {
    const ax = anonymous
    await assert.rejects(
      ax.post(`${apiUrl}/api/v1/identities/user/test`, { name: 'Another Name' }, { headers: { 'x-secret-key': 'bad key' } }),
      { status: 401 }
    )
    // identity webhooks are internal calls, a request coming through the public proxy is refused
    await assert.rejects(
      ax.post('/api/v1/identities/user/test', { name: 'Another Name' }, { headers: { 'x-secret-key': config.secretKeys.identities } }),
      { status: 421 }
    )
  })

  test('Propagate name change to a dataset owner identity', async () => {
    const ax = testUser1
    let dataset = await sendDataset('datasets/dataset1.csv', ax)
    assert.equal(dataset.owner.name, 'Test User1')
    const res = await ax.post(`${apiUrl}/api/v1/identities/user/${dataset.owner.id}`, { name: 'Another Name' }, { headers: { 'x-secret-key': config.secretKeys.identities } })
    assert.equal(res.status, 200)
    dataset = await getRawDataset(dataset.id)
    assert.equal(dataset.owner.name, 'Another Name')
  })

  test('Delete an identity completely', async () => {
    const ax = testUser10
    const dataset = await sendDataset('datasets/dataset1.csv', ax)
    assert.equal(dataset.owner.name, 'Test User10')

    // check that the user directory exists via test-env endpoint
    let fileExistsRes = await anonymousAx.get(`${apiUrl}/api/v1/test-env/file-exists`, { params: { path: 'user/test_datafair_user10' } })
    assert.ok(fileExistsRes.data.exists)

    const res = await ax.delete(`${apiUrl}/api/v1/identities/user/test_datafair_user10`, { headers: { 'x-secret-key': config.secretKeys.identities } })
    assert.equal(res.status, 200)
    await assert.rejects(
      ax.get(`/api/v1/datasets/${dataset.id}`),
      { status: 404 }
    )

    fileExistsRes = await anonymousAx.get(`${apiUrl}/api/v1/test-env/file-exists`, { params: { path: 'user/test_datafair_user10' } })
    assert.ok(!fileExistsRes.data.exists)
  })

  test('Connect to web socket server', async () => {
    const log = { info: async (...args: any[]) => {}, error: console.error, debug: () => {} }
    const wsClient = new WsClient({ url: wsUrl, log })
    // If we can subscribe to a channel, the connection works
    await wsClient.subscribe('test_channel')
    wsClient.close()
  })

  test('Receive error from websocker server when sending bad input', async () => {
    const WebSocket = (await import('ws')).default
    const wsServerUrl = wsUrl.replace('/data-fair', '/data-fair/')
    const cli = new WebSocket(wsServerUrl)
    await new Promise<void>((resolve, reject) => {
      cli.on('open', resolve)
      cli.on('error', reject)
    })
    cli.send('{blabla}')
    const msg: any = await new Promise(resolve => cli.on('message', (data: any) => resolve(JSON.parse(data.toString()))))
    assert.equal(msg.type, 'error')
    cli.close()
  })

  test('Subscribe to channel', async () => {
    const WebSocket = (await import('ws')).default
    const wsServerUrl = wsUrl.replace('/data-fair', '/data-fair/')
    const cli = new WebSocket(wsServerUrl)
    await new Promise<void>((resolve, reject) => {
      cli.on('open', resolve)
      cli.on('error', reject)
    })
    cli.send(JSON.stringify({ type: 'subscribe', channel: 'test_channel' }))
    const msg: any = await new Promise(resolve => cli.on('message', (data: any) => resolve(JSON.parse(data.toString()))))
    assert.equal(msg.type, 'subscribe-confirm')
    assert.equal(msg.channel, 'test_channel')
    const [, msg2] = await Promise.all([
      wsEmit('test_channel', 'test_data'),
      new Promise(resolve => cli.on('message', (data: any) => resolve(JSON.parse(data.toString()))))
    ]) as [void, any]
    assert.equal(msg2.type, 'message')
    assert.equal(msg2.channel, 'test_channel')
    assert.equal(msg2.data, 'test_data')
    cli.close()
  })

  // DCAT unit tests moved to dcat.unit.spec.ts
})

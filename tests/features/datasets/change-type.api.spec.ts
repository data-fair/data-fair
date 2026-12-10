import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks, mockAppUrl } from '../../support/axios.ts'
import { doAndWaitForFinalize, sendDataset, patchRawDataset, waitForFinalize, clearDatasetCache } from '../../support/workers.ts'
import { collectNotifs, expectNotif } from '../../support/notifications.ts'
import fs from 'fs-extra'
import FormData from 'form-data'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const testUser2 = await axiosAuth('test_datafair_user2@test.com')

const createMetaOnly = async (id: string) => {
  const ax = testUser1
  await ax.put(`/api/v1/datasets/${id}`, { isMetaOnly: true, title: 'meta ' + id, description: 'kept description' })
  await ax.put(`/api/v1/datasets/${id}/permissions`, [
    { type: 'user', id: 'test_datafair_user2', classes: ['read'] },
    { type: 'user', id: 'test_datafair_user3', operations: ['readDescription', 'createLine'] },
    { type: 'user', id: 'test_datafair_user4', operations: ['createLine'] }
  ])
  return (await ax.get(`/api/v1/datasets/${id}`)).data
}

const fileForm = () => {
  const form = new FormData()
  form.append('type', 'file')
  form.append('file', fs.readFileSync('./tests/resources/datasets/dataset1.csv'), 'dataset1.csv')
  return form
}

test.describe('datasets - change type', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('metadata-only to file keeps the dataset and filters the permissions', async () => {
    const ax = testUser1
    const meta = await createMetaOnly('meta2file')
    const notifs = await collectNotifs()

    const form = fileForm()
    const dataset = await doAndWaitForFinalize(ax, 'meta2file', () => ax.post('/api/v1/datasets/meta2file/type', form, { headers: { 'Content-Length': form.getLengthSync(), ...form.getHeaders() } }))
    assert.equal(dataset.isMetaOnly, undefined)
    assert.equal(dataset.status, 'finalized')
    assert.equal(dataset.slug, meta.slug)
    assert.equal(dataset.createdAt, meta.createdAt)
    assert.equal(dataset.description, 'kept description')
    assert.equal(dataset.file.name, 'dataset1.csv')
    assert.ok(dataset.count > 0)

    const permissions = (await ax.get('/api/v1/datasets/meta2file/permissions')).data
    assert.deepEqual(permissions.map((p: any) => [p.id, p.classes, p.operations]), [
      ['test_datafair_user2', ['read'], undefined],
      ['test_datafair_user3', undefined, ['readDescription']]
    ])
    assert.equal((await testUser2.get('/api/v1/datasets/meta2file/lines')).data.total, dataset.count)

    const journal = (await ax.get('/api/v1/datasets/meta2file/journal')).data
    assert.ok(journal.find((e: any) => e.type === 'type-changed'))
    const notif = expectNotif(await notifs.waitFor(1, { keyPrefix: 'data-fair:dataset-type-changed' }), 'data-fair:dataset-type-changed:meta2file')
    assert.ok(notif.body.fr.includes('« métadonnées seules » à « fichier »'))
  })

  test('metadata-only to REST keeps the dataset and accepts lines', async () => {
    const ax = testUser1
    await createMetaOnly('meta2rest')

    const dataset = await doAndWaitForFinalize(ax, 'meta2rest', () => ax.post('/api/v1/datasets/meta2rest/type', { type: 'rest' }))
    assert.equal(dataset.isRest, true)
    assert.equal(dataset.isMetaOnly, undefined)
    assert.equal(dataset.description, 'kept description')

    await ax.patch('/api/v1/datasets/meta2rest', { schema: [{ key: 'name', type: 'string' }] })
    await doAndWaitForFinalize(ax, 'meta2rest', () => ax.post('/api/v1/datasets/meta2rest/lines', { name: 'a line' }))
    assert.equal((await ax.get('/api/v1/datasets/meta2rest/lines')).data.total, 1)

    const permissions = (await ax.get('/api/v1/datasets/meta2rest/permissions')).data
    assert.equal(permissions.length, 3)
  })

  test('takes the creation options of the target type', async () => {
    const ax = testUser1
    await createMetaOnly('meta2restopts')
    const attachmentColumn = { key: 'attachmentPath', type: 'string', title: 'Attachment', 'x-refersTo': 'http://schema.org/DigitalDocument' }
    const dataset = await doAndWaitForFinalize(ax, 'meta2restopts', () => ax.post('/api/v1/datasets/meta2restopts/type', {
      type: 'rest', rest: { history: true, lineOwnership: true }, schema: [attachmentColumn], attachmentsAsImage: true
    }))
    assert.equal(dataset.rest.history, true)
    assert.equal(dataset.rest.lineOwnership, true)
    assert.equal(dataset.attachmentsAsImage, true)
    assert.ok(dataset.schema.find((p: any) => p.key === 'attachmentPath' && p['x-refersTo'] === 'http://schema.org/DigitalDocument'))

    await createMetaOnly('meta2fileopts')
    const form = new FormData()
    form.append('body', JSON.stringify({ type: 'file', analysis: { escapeKeyAlgorithm: 'compat-ods' } }))
    form.append('file', fs.readFileSync('./tests/resources/datasets/dataset1.csv'), 'dataset1.csv')
    const fileDataset = await doAndWaitForFinalize(ax, 'meta2fileopts', () => ax.post('/api/v1/datasets/meta2fileopts/type', form, { headers: { 'Content-Length': form.getLengthSync(), ...form.getHeaders() } }))
    assert.equal(fileDataset.analysis.escapeKeyAlgorithm, 'compat-ods')

    await createMetaOnly('meta-badopts')
    await assert.rejects(ax.post('/api/v1/datasets/meta-badopts/type', { type: 'rest', analysis: { escapeKeyAlgorithm: 'slug' } }), { status: 400 })
    await assert.rejects(ax.post('/api/v1/datasets/meta-badopts/type', { type: 'rest', rest: { history: 'yes' } }), { status: 400 })
  })

  test('refuses an unsupported conversion', async () => {
    const ax = testUser1
    await createMetaOnly('meta-refused')
    await assert.rejects(ax.post('/api/v1/datasets/meta-refused/type', { type: 'virtual' }), { status: 400 })
    await assert.rejects(ax.post('/api/v1/datasets/meta-refused/type', { type: 'file' }), { status: 400 })
    await assert.rejects(testUser2.post('/api/v1/datasets/meta-refused/type', { type: 'rest' }), { status: 403 })

    await doAndWaitForFinalize(ax, 'meta-refused', () => ax.post('/api/v1/datasets/meta-refused/type', { type: 'rest' }))
    await assert.rejects(ax.post('/api/v1/datasets/meta-refused/type', { type: 'rest' }), { status: 400 })
  })

  test('refuses a metadata-only dataset that has fragments', async () => {
    const ax = testUser1
    await createMetaOnly('meta-parent')
    await ax.post('/api/v1/datasets', { isRest: true, title: 'fragment', partOf: { type: 'dataset', id: 'meta-parent' } })
    await assert.rejects(ax.post('/api/v1/datasets/meta-parent/type', { type: 'rest' }), { status: 409 })
  })

  test('file to REST copies the lines and drops the file', async () => {
    const ax = testUser1
    const file = await sendDataset('datasets/dataset1.csv', ax)
    await ax.patch(`/api/v1/datasets/${file.id}`, { description: 'kept description' })
    const notifs = await collectNotifs()

    const dataset = await doAndWaitForFinalize(ax, file.id, () => ax.post(`/api/v1/datasets/${file.id}/type`, { type: 'rest' }))
    assert.equal(dataset.isRest, true)
    assert.equal(dataset.file, undefined)
    assert.equal(dataset.originalFile, undefined)
    assert.ok(!dataset.initFrom)
    assert.equal(dataset.slug, file.slug)
    assert.equal(dataset.description, 'kept description')
    assert.equal(dataset.count, file.count)
    assert.deepEqual(dataset.schema.filter((p: any) => !p['x-calculated']).map((p: any) => p.key), file.schema.filter((p: any) => !p['x-calculated']).map((p: any) => p.key))

    const lines = (await ax.get(`/api/v1/datasets/${file.id}/lines`)).data
    assert.equal(lines.total, file.count)
    await doAndWaitForFinalize(ax, file.id, () => ax.post(`/api/v1/datasets/${file.id}/lines`, { id: 'new', adr: 'a new line' }))
    assert.equal((await ax.get(`/api/v1/datasets/${file.id}/lines`)).data.total, file.count + 1)

    const notif = expectNotif(await notifs.waitFor(1, { keyPrefix: 'data-fair:dataset-type-changed' }), `data-fair:dataset-type-changed:${file.id}`)
    assert.ok(notif.body.fr.includes('« fichier » à « éditable »'))
  })

  test('file and REST to metadata-only remove the data and keep the metadata', async () => {
    const ax = testUser1
    const file = await sendDataset('datasets/dataset1.csv', ax)
    await ax.patch(`/api/v1/datasets/${file.id}`, { description: 'kept description' })
    const app = (await ax.post('/api/v1/applications', { url: mockAppUrl('monapp1') })).data
    // an application using the dataset does not block the change
    await ax.put(`/api/v1/applications/${app.id}/config`, { datasets: [{ href: file.href, id: file.id }] })

    const meta = (await ax.post(`/api/v1/datasets/${file.id}/type`, { type: 'metaOnly' })).data
    assert.equal(meta.isMetaOnly, true)
    assert.equal(meta.file, undefined)
    assert.equal(meta.count, undefined)
    assert.equal(meta.status, undefined)
    assert.equal(meta.slug, file.slug)
    assert.equal(meta.description, 'kept description')
    assert.deepEqual(meta.schema, [])
    await assert.rejects(ax.get(`/api/v1/datasets/${file.id}/lines`), (err: any) => err.status >= 400)
    assert.equal((await ax.get(`/api/v1/datasets/${file.id}`)).data.storage.size, 0)

    const rest = (await ax.post('/api/v1/datasets', { isRest: true, title: 'rest', schema: [{ key: 'name', type: 'string' }] })).data
    await doAndWaitForFinalize(ax, rest.id, () => ax.post(`/api/v1/datasets/${rest.id}/lines`, { name: 'a line' }))
    const restMeta = (await ax.post(`/api/v1/datasets/${rest.id}/type`, { type: 'metaOnly' })).data
    assert.equal(restMeta.isMetaOnly, true)
    assert.equal(restMeta.isRest, undefined)
    assert.equal(restMeta.rest, undefined)
    await assert.rejects(ax.get(`/api/v1/datasets/${rest.id}/lines`), (err: any) => err.status >= 400)

    await doAndWaitForFinalize(ax, rest.id, () => ax.post(`/api/v1/datasets/${rest.id}/type`, { type: 'rest' }))
    assert.equal((await ax.get(`/api/v1/datasets/${rest.id}/lines`)).data.total, 0)
  })

  test('a REST dataset changed between two worker steps becomes REST again', async () => {
    const ax = testUser1
    const rest = (await ax.post('/api/v1/datasets', { isRest: true, title: 'rest', schema: [{ key: 'name', type: 'string' }] })).data
    await doAndWaitForFinalize(ax, rest.id, () => ax.post(`/api/v1/datasets/${rest.id}/lines`, { name: 'a line' }))
    // the state a REST dataset is in after a line write, before the worker indexes it
    await patchRawDataset(rest.id, { _partialRestStatus: 'updated', _needsHistorizingLines: true })
    await ax.post(`/api/v1/datasets/${rest.id}/type`, { type: 'metaOnly' })
    const dataset = await doAndWaitForFinalize(ax, rest.id, () => ax.post(`/api/v1/datasets/${rest.id}/type`, { type: 'rest' }))
    assert.equal(dataset.status, 'finalized')
  })

  test('refuses to remove the data a virtual dataset uses', async () => {
    const ax = testUser1
    const file = await sendDataset('datasets/dataset1.csv', ax)
    const virtual = (await ax.post('/api/v1/datasets', { isVirtual: true, title: 'parent', virtual: { children: [file.id] } })).data

    await assert.rejects(ax.post(`/api/v1/datasets/${file.id}/type`, { type: 'metaOnly' }), { status: 409 })

    await ax.delete(`/api/v1/datasets/${virtual.id}`)
    assert.equal((await ax.post(`/api/v1/datasets/${file.id}/type`, { type: 'metaOnly' })).data.isMetaOnly, true)
  })

  test('a virtual parent in the bin does not block its child, and skips it once restored', async () => {
    const ax = testUser1
    const childA = await sendDataset('datasets/dataset1.csv', ax)
    const childB = await sendDataset('datasets/dataset1.csv', ax)
    const virtual = (await ax.post('/api/v1/datasets', { isVirtual: true, title: 'parent', virtual: { children: [childA.id, childB.id] } })).data
    await waitForFinalize(ax, virtual.id)

    await patchRawDataset(virtual.id, { shelved: { at: new Date().toISOString(), by: { id: 'test_datafair_user1', name: 'x' } } })
    await clearDatasetCache()
    assert.equal((await ax.post(`/api/v1/datasets/${childA.id}/type`, { type: 'metaOnly' })).data.isMetaOnly, true)

    await patchRawDataset(virtual.id, { $unset: { shelved: '' } })
    await clearDatasetCache()
    const lines = await ax.get(`/api/v1/datasets/${virtual.id}/lines`)
    assert.equal(lines.status, 200)
    assert.equal(lines.data.total, childB.count)
  })
})

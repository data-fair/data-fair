import { test } from '../../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import FormData from 'form-data'
import { axiosAuth, clean, checkPendingTasks } from '../../../support/axios.ts'
import { waitForFinalize, datasetEsMappingProperties, patchRawDataset, restCollectionUpdateOne, restCollectionFindOne, clearDatasetCache } from '../../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const yearConcept = 'https://www.w3.org/TR/owl-time/#time:year'

test.describe('concepts forcing a column type', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('file dataset: adding then removing the year concept reindexes with the column type', async () => {
    const ax = testUser1
    const form = new FormData()
    form.append('file', 'label,annee\na,2020\nb,2021', 'years.csv')
    let dataset = (await ax.post('/api/v1/datasets', form, { headers: { 'Content-Length': form.getLengthSync(), ...form.getHeaders() } })).data
    dataset = await waitForFinalize(ax, dataset.id)
    assert.equal(dataset.schema.find((p: any) => p.key === 'annee').type, 'integer')
    let lines = (await ax.get(`/api/v1/datasets/${dataset.id}/lines`, { params: { sort: 'annee' } })).data.results
    assert.equal(lines[0].annee, 2020)

    let schema = dataset.schema.filter((p: any) => !p['x-calculated'])
    schema.find((p: any) => p.key === 'annee')['x-refersTo'] = yearConcept
    await ax.patch(`/api/v1/datasets/${dataset.id}`, { schema })
    dataset = await waitForFinalize(ax, dataset.id)
    assert.equal(dataset.schema.find((p: any) => p.key === 'annee').type, 'string')
    assert.equal((await datasetEsMappingProperties(dataset.id)).annee.type, 'keyword')
    lines = (await ax.get(`/api/v1/datasets/${dataset.id}/lines`, { params: { sort: 'annee' } })).data.results
    assert.equal(lines[0].annee, '2020')

    schema = dataset.schema.filter((p: any) => !p['x-calculated'])
    delete schema.find((p: any) => p.key === 'annee')['x-refersTo']
    await ax.patch(`/api/v1/datasets/${dataset.id}`, { schema })
    dataset = await waitForFinalize(ax, dataset.id)
    assert.equal(dataset.schema.find((p: any) => p.key === 'annee').type, 'integer')
    assert.equal((await datasetEsMappingProperties(dataset.id)).annee.type, 'long')
    lines = (await ax.get(`/api/v1/datasets/${dataset.id}/lines`, { params: { sort: 'annee' } })).data.results
    assert.equal(lines[0].annee, 2020)
  })

  test('rest dataset with lines: a concept cannot change the type of a column', async () => {
    const ax = testUser1
    let dataset = (await ax.post('/api/v1/datasets/rest-years', {
      isRest: true,
      title: 'rest-years',
      schema: [{ key: 'label', type: 'string' }, { key: 'annee', type: 'integer' }]
    })).data
    await ax.post('/api/v1/datasets/rest-years/_bulk_lines', [{ label: 'a', annee: 2020 }, { label: 'b', annee: 2021 }])
    dataset = await waitForFinalize(ax, 'rest-years')

    const schema = dataset.schema.filter((p: any) => !p['x-calculated'])
    schema.find((p: any) => p.key === 'annee')['x-refersTo'] = yearConcept
    await assert.rejects(ax.patch('/api/v1/datasets/rest-years', { schema }), (err: any) => {
      assert.equal(err.status, 400)
      assert.match(err.data, /annee/)
      return true
    })
    dataset = (await ax.get('/api/v1/datasets/rest-years')).data
    assert.equal(dataset.status, 'finalized')
    assert.equal(dataset.schema.find((p: any) => p.key === 'annee').type, 'integer')
    const lines = (await ax.get('/api/v1/datasets/rest-years/lines', { params: { sort: 'annee' } })).data.results
    assert.equal(lines[0].annee, 2020)
  })

  test('rest dataset with lines: the type of a column cannot be changed directly either', async () => {
    const ax = testUser1
    await ax.post('/api/v1/datasets/rest-types', {
      isRest: true,
      title: 'rest-types',
      schema: [{ key: 'annee', type: 'integer' }]
    })
    await ax.post('/api/v1/datasets/rest-types/lines', { annee: 2020 })
    await waitForFinalize(ax, 'rest-types')
    await assert.rejects(ax.patch('/api/v1/datasets/rest-types', { schema: [{ key: 'annee', type: 'string' }] }), { status: 400 })
  })

  test('rest dataset without lines: a concept still sets the type of a column', async () => {
    const ax = testUser1
    await ax.post('/api/v1/datasets/rest-empty', {
      isRest: true,
      title: 'rest-empty',
      schema: [{ key: 'annee', type: 'integer' }]
    })
    await waitForFinalize(ax, 'rest-empty')
    const dataset = (await ax.patch('/api/v1/datasets/rest-empty', { schema: [{ key: 'annee', type: 'integer', 'x-refersTo': yearConcept }] })).data
    assert.equal(dataset.schema.find((p: any) => p.key === 'annee').type, 'string')
    await waitForFinalize(ax, 'rest-empty')
  })

  test('rest dataset with lines: a column without values can change its type', async () => {
    const ax = testUser1
    await ax.post('/api/v1/datasets/rest-novalues', {
      isRest: true,
      title: 'rest-novalues',
      schema: [{ key: 'label', type: 'string' }, { key: 'annee', type: 'integer' }]
    })
    await ax.post('/api/v1/datasets/rest-novalues/lines', { label: 'a' })
    await waitForFinalize(ax, 'rest-novalues')
    const dataset = (await ax.patch('/api/v1/datasets/rest-novalues', { schema: [{ key: 'label', type: 'string' }, { key: 'annee', type: 'string' }] })).data
    assert.equal(dataset.schema.find((p: any) => p.key === 'annee').type, 'string')
    await waitForFinalize(ax, 'rest-novalues')
  })

  test('rest dataset already broken by a concept: patches that do not worsen it are accepted, and it can be repaired', async () => {
    const ax = testUser1
    let dataset = (await ax.post('/api/v1/datasets/rest-broken', {
      isRest: true,
      title: 'rest-broken',
      schema: [{ key: 'label', type: 'string' }, { key: 'annee', type: 'integer' }]
    })).data
    await ax.post('/api/v1/datasets/rest-broken/_bulk_lines', [{ label: 'a', annee: 2020 }, { label: 'b', annee: 2021 }])
    dataset = await waitForFinalize(ax, 'rest-broken')
    // the state left by the bug: the concept imposed string on a column holding numbers
    const brokenSchema = dataset.schema.map((p: any) => p.key === 'annee'
      ? { ...p, type: 'string', 'x-refersTo': yearConcept, 'x-concept': { id: 'year', title: 'Année', primary: true } }
      : p)
    await patchRawDataset('rest-broken', { schema: brokenSchema })
    await clearDatasetCache()

    // metadata and schema patches that keep the broken column as it is
    await ax.patch('/api/v1/datasets/rest-broken', { title: 'rest-broken 2' })
    let schema = brokenSchema.filter((p: any) => !p['x-calculated'])
    schema.find((p: any) => p.key === 'label').title = 'Libellé'
    dataset = (await ax.patch('/api/v1/datasets/rest-broken', { schema })).data
    assert.equal(dataset.status, 'finalized')

    // repair: the concept removed and the column back to the type of its stored values
    schema = structuredClone(schema)
    delete schema.find((p: any) => p.key === 'annee')['x-refersTo']
    schema.find((p: any) => p.key === 'annee').type = 'integer'
    await ax.patch('/api/v1/datasets/rest-broken', { schema })
    dataset = await waitForFinalize(ax, 'rest-broken')
    assert.equal(dataset.schema.find((p: any) => p.key === 'annee').type, 'integer')
    assert.equal((await datasetEsMappingProperties('rest-broken')).annee.type, 'long')
    const lines = (await ax.get('/api/v1/datasets/rest-broken/lines', { params: { sort: 'annee' } })).data.results
    assert.deepEqual(lines.map((l: any) => l.annee), [2020, 2021])
  })

  test('rest dataset already broken with mixed values: a type change that does not fit every value is refused', async () => {
    const ax = testUser1
    let dataset = (await ax.post('/api/v1/datasets/rest-mixed', {
      isRest: true,
      title: 'rest-mixed',
      schema: [{ key: 'label', type: 'string' }, { key: 'annee', type: 'integer' }]
    })).data
    await ax.post('/api/v1/datasets/rest-mixed/_bulk_lines', [{ label: 'a', annee: 2020 }, { label: 'b', annee: 2021 }])
    dataset = await waitForFinalize(ax, 'rest-mixed')
    const brokenSchema = dataset.schema.map((p: any) => p.key === 'annee' ? { ...p, type: 'string' } : p)
    await patchRawDataset('rest-mixed', { schema: brokenSchema })
    await restCollectionUpdateOne('rest-mixed', { label: 'b' }, { $set: { annee: 'vers 2021' } })
    await clearDatasetCache()

    const schema = brokenSchema.filter((p: any) => !p['x-calculated'])
    schema.find((p: any) => p.key === 'annee').type = 'integer'
    await assert.rejects(ax.patch('/api/v1/datasets/rest-mixed', { schema }), { status: 400 })
  })

  test('rest dataset: values written while a concept imposed string are seen by the guard', async () => {
    const ax = testUser1
    await ax.post('/api/v1/datasets/rest-onoff', {
      isRest: true,
      title: 'rest-onoff',
      schema: [{ key: 'label', type: 'string' }, { key: 'annee', type: 'integer' }]
    })
    await ax.post('/api/v1/datasets/rest-onoff/lines', { label: 'a' })
    await waitForFinalize(ax, 'rest-onoff')
    // no values yet: the concept may impose string
    let dataset = (await ax.patch('/api/v1/datasets/rest-onoff', { schema: [{ key: 'label', type: 'string' }, { key: 'annee', type: 'integer', 'x-refersTo': yearConcept }] })).data
    assert.equal(dataset.schema.find((p: any) => p.key === 'annee').type, 'string')
    await waitForFinalize(ax, 'rest-onoff')
    // while the column is a string, the api only accepts strings (no coercion)
    await ax.post('/api/v1/datasets/rest-onoff/lines', { label: 'b', annee: '2022' })
    await waitForFinalize(ax, 'rest-onoff')
    const stored = await restCollectionFindOne('rest-onoff', { label: 'b' })
    assert.equal(typeof stored.annee, 'string')
    // concept off, back to integer: refused, the stored value is a string
    await assert.rejects(ax.patch('/api/v1/datasets/rest-onoff', { schema: [{ key: 'label', type: 'string' }, { key: 'annee', type: 'integer' }] }), { status: 400 })
    dataset = (await ax.get('/api/v1/datasets/rest-onoff')).data
    assert.equal(dataset.schema.find((p: any) => p.key === 'annee').type, 'string')
  })
})

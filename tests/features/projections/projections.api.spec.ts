// Projections registry: conversions, imports and the search endpoint
import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import fs from 'fs-extra'
import FormData from 'form-data'
import { axiosAuth, clean, checkPendingTasks } from '../../support/axios.ts'
import { waitForFinalize } from '../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')

test.describe('projections registry', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('geojson crs EPSG:3943 imports', async () => {
    const form = new FormData()
    form.append('file', fs.readFileSync('./tests/resources/geo/geojson-crs-3943.geojson'), 'geojson-crs-3943.geojson')
    const ax = testUser1
    let res = await ax.post('/api/v1/datasets', form, { headers: { 'Content-Length': form.getLengthSync(), ...form.getHeaders() } })
    assert.equal(res.status, 201)
    const dataset = await waitForFinalize(ax, res.data.id)
    assert.equal(dataset.projection.code, 'EPSG:3943')
    res = await ax.get(`/api/v1/datasets/${dataset.id}/lines`, { params: { select: '_geopoint' } })
    // 43.59999999... in floating point
    assert.equal(Number(res.data.results[0]._geopoint.split(',')[0]).toFixed(3), '43.600')
  })

  test('search', async () => {
    const ax = testUser1
    let res = await ax.get('/api/v1/projections', { params: { q: '3943' } })
    assert.equal(res.data[0].code, 'EPSG:3943')
    res = await ax.get('/api/v1/projections')
    assert.equal(res.data.length, 18)
    assert.equal(res.data[0].code, 'EPSG:27572')
    res = await ax.get('/api/v1/projections', { params: { q: 'lambert', size: 500 } })
    assert.ok(res.data.length > 0 && res.data.length <= 100)
  })

  test('patch unknown code', async () => {
    const ax = testUser1
    const id = (await ax.post('/api/v1/datasets', { isRest: true, title: 'rest proj', schema: [{ key: 'a', type: 'string' }] })).data.id
    await assert.rejects(ax.patch(`/api/v1/datasets/${id}`, { projection: { code: 'EPSG:999999' } }), { status: 400 })
    let res = await ax.patch(`/api/v1/datasets/${id}`, { projection: { code: 'EPSG:3943' } })
    assert.equal(res.status, 200)
    assert.equal(res.data.projection.title, (await ax.get('/api/v1/projections', { params: { q: 'EPSG:3943' } })).data[0].title)
    await assert.rejects(ax.patch(`/api/v1/datasets/${id}`, { projection: {} }), { status: 400 })
    res = await ax.patch(`/api/v1/datasets/${id}`, { projection: null })
    assert.equal(res.status, 200)
  })

  test('create unknown code', async () => {
    await assert.rejects(
      testUser1.post('/api/v1/datasets', { isRest: true, title: 'rest proj bad', projection: { code: 'EPSG:999999' } }),
      { status: 400 }
    )
  })

  test('old stored title', async () => {
    const ax = testUser1
    const id = (await ax.post('/api/v1/datasets', {
      isRest: true,
      title: 'rest proj old',
      projection: { title: 'RGF93 / Lambert-93 -- France', code: 'EPSG:2154' },
      schema: [{ key: 'geom', type: 'string', 'x-refersTo': 'http://data.ign.fr/def/geometrie#Geometry' }]
    })).data.id
    const res = await ax.post(`/api/v1/datasets/${id}/_bulk_lines`, [{ geom: '{ "type": "Point", "coordinates": [652000, 6862000] }' }])
    assert.equal(res.data.nbOk, 1)
    await waitForFinalize(ax, id)
    const lines = (await ax.get(`/api/v1/datasets/${id}/lines`, { params: { select: 'geom,_geopoint' } })).data
    assert.ok(lines.results[0]._geopoint)
  })
})

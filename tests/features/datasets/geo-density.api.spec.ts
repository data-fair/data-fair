import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks } from '../../support/axios.ts'
import { waitForFinalize, getRawDataset, patchRawDataset } from '../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const adminUser = await axiosAuth('test_datafair_superadmin@test.com', undefined, true)

// The geographic density computed at finalize (_geoDensity), the vertices of the geometries counted at
// full indexing (_geoVertices), and the drain that backfills the density of the datasets flagged
// _needsGeoDensity. Internal fields: never in API responses. See docs/architecture/map-tiles.md.

const pointsSchema = [
  { key: 'lat', type: 'number', 'x-refersTo': 'http://schema.org/latitude' },
  { key: 'lon', type: 'number', 'x-refersTo': 'http://schema.org/longitude' },
  { key: 'nb', type: 'integer' }
]
const points = [{ lat: 45.0, lon: 5.0, nb: 1 }, { lat: 45.001, lon: 5.001, nb: 2 }, { lat: 45.002, lon: 5.002, nb: 3 }, { lat: 48.8, lon: 2.3, nb: 4 }]

const geomSchema = [
  { key: 'geom', type: 'string', 'x-refersTo': 'https://purl.org/geojson/vocab#geometry' },
  { key: 'nb', type: 'integer' }
]
const square = (x: number, y: number) => JSON.stringify({ type: 'Polygon', coordinates: [[[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]]] })
const triangle = (x: number, y: number) => JSON.stringify({ type: 'Polygon', coordinates: [[[x, y], [x + 1, y], [x, y + 1], [x, y]]] })

const createRest = async (id: string, schema: any[], lines: any[]) => {
  await testUser1.put(`/api/v1/datasets/${id}`, { isRest: true, title: id, schema })
  await testUser1.post(`/api/v1/datasets/${id}/_bulk_lines`, lines)
  await waitForFinalize(testUser1, id)
}

const waitFor = async (predicate: () => Promise<boolean>, timeout = 15000) => {
  const start = Date.now()
  while (!(await predicate())) {
    if (Date.now() - start > timeout) throw new Error('timeout')
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}

test.describe('geo density', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('a geolocated dataset gets its density at finalize, a non-geolocated one gets null', async () => {
    await createRest('geo-density-points', pointsSchema, points)
    const raw = await getRawDataset('geo-density-points')
    const density = raw._geoDensity
    assert.ok(density.computedAt)
    assert.equal(density.maxPageSize, 10000)
    assert.deepEqual(density.zooms.map((z: any) => z.z), [6, 8, 10, 12])
    // the 3 close points share their zoom 6 tile, the 4th is far away
    assert.equal(density.zooms[0].maxCount, 3)
    for (const z of density.zooms) {
      assert.ok(z.maxCount >= 1 && z.maxCount <= 3)
      assert.equal(z.saturatedTiles, 0)
    }
    assert.equal(Math.floor(density.rank), 0)
    assert.equal(raw._needsGeoDensity, undefined)

    // internal: not in API responses
    const dataset = (await testUser1.get('/api/v1/datasets/geo-density-points')).data
    assert.equal(dataset._geoDensity, undefined)
    assert.equal(dataset._geoVertices, undefined)

    await createRest('geo-density-none', [{ key: 'nb', type: 'integer' }], [{ nb: 1 }])
    assert.equal((await getRawDataset('geo-density-none'))._geoDensity ?? null, null)
  })

  test('a dataset loaded in batches gets the density of all its lines', async () => {
    await createRest('geo-density-batches', pointsSchema, points)
    assert.equal((await getRawDataset('geo-density-batches'))._geoDensity.count, 4)
    // a partial update within a day: recomputed because the line count moved by more than 10%
    await testUser1.post('/api/v1/datasets/geo-density-batches/_bulk_lines', Array.from({ length: 8 }, (_, i) => ({ lat: 45.0005, lon: 5.0005 + i * 0.0001, nb: 10 + i })))
    await waitForFinalize(testUser1, 'geo-density-batches')
    const density = (await getRawDataset('geo-density-batches'))._geoDensity
    assert.equal(density.count, 12)
    assert.equal(density.zooms[0].maxCount, 11)
  })

  test('a full indexing of a geometry dataset counts the vertices, a points dataset gets none', async () => {
    await createRest('geo-density-shapes', geomSchema, [{ geom: square(0, 0), nb: 1 }, { geom: triangle(10, 10), nb: 2 }])
    // the lines of a REST dataset are partial updates of its index: only a full indexing measures them
    assert.equal((await getRawDataset('geo-density-shapes'))._geoVertices, undefined)
    await adminUser.post('/api/v1/datasets/geo-density-shapes/_reindex')
    await waitForFinalize(testUser1, 'geo-density-shapes')
    const raw = await getRawDataset('geo-density-shapes')
    // 5 and 4 positions (closed rings)
    assert.equal(raw._geoVertices.avg, 4.5)
    assert.equal(raw._geoVertices.max, 5)
    assert.ok(raw._geoVertices.indexedAt)
    assert.ok(raw._geoDensity)

    await createRest('geo-density-points', pointsSchema, points)
    await adminUser.post('/api/v1/datasets/geo-density-points/_reindex')
    await waitForFinalize(testUser1, 'geo-density-points')
    assert.equal((await getRawDataset('geo-density-points'))._geoVertices, undefined)
  })

  test('the drain computes the density of a flagged dataset and clears the flag', async () => {
    await createRest('geo-density-drain', pointsSchema, points)
    await patchRawDataset('geo-density-drain', { $unset: { _geoDensity: 1 }, _needsGeoDensity: true })
    await waitFor(async () => !(await getRawDataset('geo-density-drain'))._needsGeoDensity)
    const raw = await getRawDataset('geo-density-drain')
    assert.equal(raw._geoDensity.zooms[0].maxCount, 3)
    assert.equal(raw.status, 'finalized')
  })
})

import { test } from '../../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { VectorTile } from '@mapbox/vector-tile'
import Protobuf from 'pbf'
import { axiosAuth, clean, checkPendingTasks, anonymousAx, apiUrl } from '../../../support/axios.ts'
import { waitForFinalize, doAndWaitForFinalize, getRawDataset, datasetEsMappingProperties, clearDatasetCache } from '../../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')

// The tiles prepared at index time (vtPrepare) are stored in a layout that depends on the generation of
// the index (`_indexShape.vtPreparedByKey`, api/src/datasets/utils/prepared-tiles.ts). An index is never
// rebuilt for it: a legacy one keeps being written and read in the legacy layout until its next full
// indexing. A fresh index always has the new layout: the legacy one is built by a test-env route.
test.describe('prepared vector tiles - index generations', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  const square = (x: number, y: number) => JSON.stringify({ type: 'Polygon', coordinates: [[[x, y], [x + 5, y], [x + 5, y + 5], [x, y + 5], [x, y]]] })
  const schema = [
    { key: 'geom', type: 'string', 'x-refersTo': 'https://purl.org/geojson/vocab#geometry', 'x-capabilities': { vtPrepare: true } },
    { key: 'nb', type: 'integer' }
  ]

  // a select of its own for each call: the tiles are cached by query for a state of the dataset
  let call = 0
  const getTile = async (id: string, xyz = '0,0,0') => {
    const select = ['nb', '_i', '_id'].slice(0, 1 + (call++ % 3)).join(',')
    const res = await testUser1.get(`/api/v1/datasets/${id}/lines`, { params: { format: 'pbf', xyz, select, count: 'true', t: call }, responseType: 'arraybuffer' })
    if (res.status === 204) return { features: [], sampling: undefined }
    assert.equal(res.headers['x-tilesmode'], 'es/max/prepared')
    const layer = new VectorTile(new Protobuf(res.data)).layers.results
    const features = Array.from({ length: layer?.length ?? 0 }, (_, i) => layer.feature(i))
      .map(f => ({ nb: f.properties.nb, geometry: f.loadGeometry() })).sort((a, b) => Number(a.nb) - Number(b.nb))
    // the lines read / the lines that match
    return { features, sampling: res.headers['x-tilesampling'] }
  }
  // too small to be drawn at zoom 0: no tile prepared there, and the line is not read for that tile
  const small = JSON.stringify({ type: 'Polygon', coordinates: [[[40, 40], [40.01, 40], [40.01, 40.01], [40, 40.01], [40, 40]]] })

  test('a legacy index is read and written in its layout, and gets the new one when it is rebuilt', async () => {
    const ax = testUser1
    const id = 'vt-generations'
    await ax.put(`/api/v1/datasets/${id}`, { isRest: true, title: id, schema })
    await ax.post(`/api/v1/datasets/${id}/_bulk_lines`, [{ geom: square(0, 0), nb: 1 }, { geom: square(10, 10), nb: 2 }, { geom: square(20, 20), nb: 3 }, { geom: small, nb: 0 }])
    await waitForFinalize(ax, id)

    // a fresh index: the tiles by key, not indexed, and their keys
    assert.equal((await getRawDataset(id))._indexShape.vtPreparedByKey, true)
    let mappings = await datasetEsMappingProperties(id)
    assert.deepEqual(mappings._vt_prepared, { type: 'object', enabled: false })
    assert.deepEqual(mappings._vt_prepared_keys, { type: 'keyword', doc_values: false })
    const tile = await getTile(id)
    assert.deepEqual(tile.features.map(f => f.nb), [1, 2, 3])
    assert.ok(tile.features.every(f => f.geometry[0].length >= 4))
    assert.equal(tile.sampling, '3/3')
    assert.deepEqual((await getTile(id, '625,387,10')).features.map(f => f.nb), [0])

    // the same lines in a legacy index
    await anonymousAx.post(`${apiUrl}/api/v1/test-env/es-legacy-prepared-tiles/${id}`)
    await clearDatasetCache()
    mappings = await datasetEsMappingProperties(id)
    assert.equal(mappings._vt_prepared.properties.xyz.type, 'keyword')
    assert.equal(mappings._vt_prepared_keys, undefined)
    assert.deepEqual(await getTile(id), tile)

    // a line added to it
    await ax.post(`/api/v1/datasets/${id}/lines`, { geom: square(30, 30), nb: 4 })
    await waitForFinalize(ax, id)
    assert.equal((await getRawDataset(id))._indexShape.vtPreparedByKey, undefined)
    const legacyTile = await getTile(id)
    assert.deepEqual(legacyTile.features.map(f => f.nb), [1, 2, 3, 4])
    assert.deepEqual(legacyTile.features.slice(0, 3), tile.features)
    assert.equal(legacyTile.sampling, '4/4')

    // a full indexing: the new layout again
    await doAndWaitForFinalize(ax, id, () => ax.patch(`/api/v1/datasets/${id}`, {
      schema: [schema[0], { ...schema[1], 'x-capabilities': { values: false } }]
    }))
    assert.equal((await getRawDataset(id))._indexShape.vtPreparedByKey, true)
    assert.deepEqual((await datasetEsMappingProperties(id))._vt_prepared, { type: 'object', enabled: false })
    assert.deepEqual(await getTile(id), legacyTile)
  })

  test('a collapse or a select of _attachment_url gets a tile rendered from the geometries', async () => {
    const ax = testUser1
    const id = 'vt-buffered'
    await ax.put(`/api/v1/datasets/${id}`, { isRest: true, title: id, schema })
    await ax.post(`/api/v1/datasets/${id}/_bulk_lines`, [{ geom: square(0, 0), nb: 1 }, { geom: square(10, 10), nb: 1 }, { geom: square(20, 20), nb: 3 }])
    await waitForFinalize(ax, id)
    const res = await ax.get(`/api/v1/datasets/${id}/lines`, { params: { format: 'pbf', xyz: '0,0,0', collapse: 'nb' }, responseType: 'arraybuffer' })
    assert.equal(res.headers['x-tilesmode'], 'es/max')
    assert.equal(new VectorTile(new Protobuf(res.data)).layers.results.length, 2)
  })
})

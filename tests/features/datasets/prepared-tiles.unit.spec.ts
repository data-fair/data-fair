import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { VectorTile } from '@mapbox/vector-tile'
import Protobuf from 'pbf'
import { prepareTiles, selectPreparedTile, preparedFeatures, tileKey } from '../../../api/src/datasets/utils/prepared-tiles.ts'
import { encodePreparedTile } from '../../../api/src/datasets/utils/mvt-encode.ts'
import { buildIndexMappings, LEGACY_INDEX_SHAPE, NEW_INDEX_SHAPE } from '../../../api/src/datasets/es/operations.ts'

// The tiles prepared at index time are stored with each line, in one of two layouts, according to the
// generation of the index (`_indexShape.vtPreparedByKey`):
// - by key (indexes built since): `_vt_prepared`, an object `{ "x-y-z": base64 }` that is not indexed, of
//   which one key is read at query time, and `_vt_prepared_keys`, its keys, indexed to filter on them;
// - legacy: `_vt_prepared`, a list `[{ xyz, pbf }]` from which a script picks the tile of each hit.

const square = (x: number, y: number, size: number) => [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]]
const polygon = { type: 'Polygon', coordinates: [square(2, 46, 2)] }
const options = { maxZoom: 6, tolerance: 3 }
const identity = (o: Record<string, any>) => o

test.describe('prepared tiles', () => {
  test('the same tiles in both layouts', () => {
    const byKey = prepareTiles(polygon, options, true)
    const legacy = prepareTiles(polygon, options, false)
    assert.deepEqual(Object.keys(byKey), ['_vt_prepared', '_vt_prepared_keys'])
    assert.deepEqual(Object.keys(legacy), ['_vt_prepared'])
    const tiles = byKey._vt_prepared as Record<string, string>
    const list = legacy._vt_prepared as { xyz: string, pbf: string }[]
    assert.ok(list.length > 6, 'at least one tile per zoom from 0 to 6')
    assert.deepEqual(Object.keys(tiles).sort(), list.map(t => t.xyz).sort())
    assert.deepEqual(byKey._vt_prepared_keys, Object.keys(tiles))
    for (const tile of list) assert.equal(tiles[tile.xyz], tile.pbf)
    const layer = new VectorTile(new Protobuf(Buffer.from(tiles[tileKey(0, 0, 0)], 'base64'))).layers.f
    assert.equal(layer.length, 1)
  })

  test('a geometry too small for the low zooms has no tile there', () => {
    const small = { type: 'Polygon', coordinates: [square(2, 46, 0.01)] }
    const keys = prepareTiles(small, options, true)._vt_prepared_keys as string[]
    assert.ok(keys.length > 0)
    assert.ok(!keys.includes(tileKey(0, 0, 0)))
    assert.ok(keys.every(key => Number(key.split('-')[2]) >= 4))
  })

  test('only the lines with a tile are asked for, each with its tile', () => {
    const query = () => ({ _source: ['_i', 'nom'], query: { bool: { filter: [{ term: { nom: 'a' } }] } } }) as any
    const byKey = query()
    selectPreparedTile(byKey, '8-5-4', true)
    assert.deepEqual(byKey._source, ['_i', 'nom', '_vt_prepared.8-5-4'])
    assert.equal(byKey.script_fields, undefined)
    assert.deepEqual(byKey.query.bool.filter, [{ term: { nom: 'a' } }, { term: { _vt_prepared_keys: '8-5-4' } }])

    // a legacy dataset may be a virtual one with children of both generations: both ways are asked for
    const legacy = query()
    selectPreparedTile(legacy, '8-5-4', false)
    assert.deepEqual(legacy._source, ['_i', 'nom', '_vt_prepared.8-5-4'])
    assert.match(legacy.script_fields._vt.script.source, /instanceof List/)
    assert.match(legacy.script_fields._vt.script.source, /"8-5-4"/)
    assert.deepEqual(legacy.query.bool.filter[1], {
      bool: { should: [{ term: { '_vt_prepared.xyz': '8-5-4' } }, { term: { _vt_prepared_keys: '8-5-4' } }], minimum_should_match: 1 }
    })
  })

  test('the features of a page, whatever the layout of each hit', () => {
    const tiles = prepareTiles(polygon, options, true)._vt_prepared as Record<string, string>
    const key = tileKey(0, 0, 0)
    const esResponse = () => ({
      hits: {
        hits: [
          // by key: the stored line holds the one key asked for
          { _id: 'a', _source: { _i: 1, nom: 'A', _vt_prepared: { [key]: tiles[key] } } },
          // legacy: the script field
          { _id: 'b', _source: { _i: 2, nom: 'B' }, fields: { _vt: [{ xyz: key, pbf: tiles[key] }] } },
          // a line that matched the filter and has no tile there
          { _id: 'c', _source: { _i: 3, nom: 'C' }, fields: { _vt: [null] } },
          { _id: 'd', _source: { _i: 4, nom: 'D' } }
        ]
      }
    })
    const features = preparedFeatures(esResponse(), key, identity)
    assert.deepEqual(features.map((f: any) => f.properties), [
      { _i: 1, nom: 'A', _id: 'a', _vt: tiles[key] },
      { _i: 2, nom: 'B', _id: 'b', _vt: tiles[key] },
      { _i: 3, nom: 'C', _id: 'c', _vt: undefined },
      { _i: 4, nom: 'D', _id: 'd', _vt: undefined }
    ])

    const layer = new VectorTile(new Protobuf(encodePreparedTile({ features: preparedFeatures(esResponse(), key, identity) }))).layers.results
    assert.equal(layer.length, 2)
    assert.deepEqual({ ...layer.feature(0).properties }, { _i: 1, nom: 'A', _id: 'a' })
    assert.deepEqual({ ...layer.feature(1).properties }, { _i: 2, nom: 'B', _id: 'b' })
    assert.deepEqual(layer.feature(0).loadGeometry(), layer.feature(1).loadGeometry())
  })

  test('the mapping of each generation', () => {
    const schema = [{ key: '_geoshape', type: 'object', 'x-capabilities': { vtPrepare: true } }]
    const dataset: any = { id: 'geo', schema, extensions: [] }
    const analyzers = { search: 'a', index: 'a-repeat' }
    const byKey = buildIndexMappings(dataset, schema, analyzers, NEW_INDEX_SHAPE).properties
    assert.deepEqual(byKey._vt_prepared, { type: 'object', enabled: false })
    assert.deepEqual(byKey._vt_prepared_keys, { type: 'keyword', doc_values: false })
    assert.equal(buildIndexMappings(dataset, schema, analyzers, LEGACY_INDEX_SHAPE).properties._vt_prepared_keys, undefined)
    assert.deepEqual(buildIndexMappings(dataset, schema, analyzers, LEGACY_INDEX_SHAPE).properties._vt_prepared, {
      properties: {
        xyz: { type: 'keyword', index: true, doc_values: false },
        pbf: { type: 'binary', store: false, doc_values: false }
      }
    })
  })
})

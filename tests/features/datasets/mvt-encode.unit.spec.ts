import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import GeoJSONVT from 'geojson-vt'
import vtpbf from 'vt-pbf'
import { encodeTile } from '../../../api/src/datasets/utils/mvt-encode.ts'
import { hit2feature } from '../../../api/src/datasets/utils/geo-features.ts'

// The tile encoder reads geojson-vt's raw tile (flat typed coordinate arrays). The reference is vt-pbf over
// the materialized tile of the same index: both must give the same bytes, whatever the geometry or the
// property values.

const square = (x: number, y: number, size: number) => [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]]

const features = [
  { type: 'Feature', id: 'p1', geometry: { type: 'Point', coordinates: [2.35, 48.85] }, properties: { _id: 'p1', label: 'Paris', n: 1, ok: true, tags: ['a', 'b'] } },
  { type: 'Feature', id: 'p2', geometry: { type: 'Point', coordinates: [-1.55, 47.21] }, properties: { _id: 'p2', label: 'Nantes', n: -3, ok: false, ratio: 0.25, empty: null, nested: { a: 1 } } },
  // same values as p1 and p2: one entry each in the layer's value table
  { type: 'Feature', id: 'p3', geometry: { type: 'Point', coordinates: [5.37, 43.29] }, properties: { _id: 'p3', label: 'Paris', n: 1, ok: true, tags: ['a', 'b'], ratio: 0.25, nested: { a: 1 } } },
  // the string '1' and the number 1 are distinct values
  { type: 'Feature', id: 7, geometry: { type: 'Point', coordinates: [7.75, 48.57] }, properties: { _id: '7', label: '1', n: 1, big: 12345678901, neg: -0.5 } },
  { type: 'Feature', id: 'mp', geometry: { type: 'MultiPoint', coordinates: [[2.1, 48.1], [2.2, 48.2], [2.3, 48.3]] }, properties: { _id: 'mp' } },
  { type: 'Feature', id: 'l', geometry: { type: 'LineString', coordinates: [[1, 45], [2, 46], [3, 45.5], [4, 47]] }, properties: { _id: 'l', label: 'line "q"' } },
  { type: 'Feature', id: 'ml', geometry: { type: 'MultiLineString', coordinates: [[[0, 44], [1, 44.5]], [[2, 44], [3, 44.5], [4, 44]]] }, properties: { _id: 'ml' } },
  { type: 'Feature', id: 'poly', geometry: { type: 'Polygon', coordinates: [square(2, 46, 2), square(2.5, 46.5, 0.5).reverse()] }, properties: { _id: 'poly', n: 0 } },
  { type: 'Feature', id: 'mpoly', geometry: { type: 'MultiPolygon', coordinates: [[square(-4, 47, 1)], [square(6, 44, 1), square(6.2, 44.2, 0.2).reverse()]] }, properties: { _id: 'mpoly', label: '' } }
]

const reference = (index: any, [x, y, z]: number[]) => {
  const tile = index.getTile(z, x, y)
  return Buffer.from(vtpbf.fromGeojsonVt(tile ? { results: tile } : {}, { version: 2 }))
}

test.describe('vector tile encoder', () => {
  // the whole world, a tile that clips the polygons and the lines, a tile at the index's maxZoom, an empty tile
  for (const xyz of [[0, 0, 0], [16, 11, 5], [32, 22, 6], [129, 88, 8], [0, 0, 8]]) {
    test(`tile ${xyz.join('/')} has the same bytes as vt-pbf`, () => {
      for (const tolerance of [0, 4]) {
        const index: any = new GeoJSONVT({ type: 'FeatureCollection', features } as any, { indexMaxZoom: 0, tolerance, maxZoom: 8 })
        const expected = reference(index, xyz)
        const actual = Buffer.from(encodeTile(index.getTileRaw(xyz[2], xyz[0], xyz[1])))
        assert.ok(actual.equals(expected), `tolerance ${tolerance}: expected ${expected.length} bytes, got ${actual.length}`)
      }
    })
  }

  test('the tiles of the test are not all empty', () => {
    const index: any = new GeoJSONVT({ type: 'FeatureCollection', features } as any, { indexMaxZoom: 0, maxZoom: 8 })
    assert.equal(index.getTileRaw(0, 0, 0).features.length, features.length)
    assert.ok(index.getTileRaw(5, 16, 11).features.length > 3)
    assert.equal(index.getTileRaw(8, 0, 0), null)
  })
})

test.describe('hit2feature', () => {
  const identity = (o: any) => o

  test('a point comes from _geopoint, which leaves the properties', () => {
    const hit = { _id: 'a', _source: { label: 'x', _geopoint: '48.85,2.35', n: 1 } }
    assert.deepEqual(hit2feature(hit, identity), {
      type: 'Feature',
      id: 'a',
      geometry: { type: 'Point', coordinates: [2.35, 48.85] },
      properties: { label: 'x', n: 1, _id: 'a' }
    })
  })

  test('_geoshape wins over _geopoint, which then stays a property', () => {
    const shape = { type: 'LineString', coordinates: [[1, 45], [2, 46]] }
    const hit = { _id: 'b', _source: { _geoshape: shape, _geopoint: '45.5,1.5', label: 'y' } }
    const feature = hit2feature(hit, identity)
    assert.deepEqual(feature, { type: 'Feature', id: 'b', geometry: shape, properties: { _geopoint: '45.5,1.5', label: 'y', _id: 'b' } })
    assert.deepEqual(Object.keys(feature.properties), ['_geopoint', 'label', '_id'])
  })

  test('a hit without geometry keeps its properties', () => {
    const feature = hit2feature({ _id: 'c', _source: { label: 'z', _geopoint: '' } }, identity)
    assert.deepEqual(feature, { type: 'Feature', id: 'c', geometry: undefined, properties: { label: 'z', _geopoint: '', _id: 'c' } })
  })

  test('the hit is left as it was read', () => {
    const hit = { _id: 'a', _source: { label: 'x', _geopoint: '48.85,2.35' } }
    hit2feature(hit, identity)
    assert.deepEqual(hit, { _id: 'a', _source: { label: 'x', _geopoint: '48.85,2.35' } })
  })
})

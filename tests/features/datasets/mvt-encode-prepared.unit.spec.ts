import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import GeoJSONVT from 'geojson-vt'
import vtpbf from 'vt-pbf'
import { VectorTile } from '@mapbox/vector-tile'
import Protobuf from 'pbf'
import { encodeTile, encodePreparedTile } from '../../../api/src/datasets/utils/mvt-encode.ts'

// Tiles of features prepared at index time: each line stores, for each tile it crosses, a small tile of
// its own geometry (`_vt`, base64). The tile of a page puts these geometries back together with the
// properties of the lines. The reference is what the worker did before, with @mapbox/vector-tile to read
// the stored tiles and vt-pbf to write the result: the bytes must be the same, but for the feature id,
// which is no longer written (it was the line's _id read as a number: 0 for most lines).

const square = (x: number, y: number, size: number) => [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]]

const geometries: Record<string, any> = {
  point: { type: 'Point', coordinates: [2.35, 48.85] },
  multiPoint: { type: 'MultiPoint', coordinates: [[2.1, 48.1], [2.2, 48.2], [2.3, 48.3]] },
  line: { type: 'LineString', coordinates: [[1, 45], [2, 46], [3, 45.5], [4, 47]] },
  multiLine: { type: 'MultiLineString', coordinates: [[[0, 44], [1, 44.5]], [[2, 44], [3, 44.5], [4, 44]]] },
  polygon: { type: 'Polygon', coordinates: [square(2, 46, 2), square(2.5, 46.5, 0.5).reverse()] },
  multiPolygon: { type: 'MultiPolygon', coordinates: [[square(-4, 47, 1)], [square(6, 44, 1), square(6.2, 44.2, 0.2).reverse()]] }
}

// the tile stored for a geometry, as vt-pbf wrote it at index time (geometry2fields); undefined when the
// geometry does not cross the tile
const storedTile = (geometry: any, [x, y, z]: number[]): string | undefined => {
  const index: any = new GeoJSONVT(
    { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry }] } as any,
    { indexMaxZoom: 6, tolerance: 4, maxZoom: 6, indexMaxPoints: 0 }
  )
  const tile = index.getTile(z, x, y)
  if (!tile || !tile.features.length) return
  return Buffer.from(vtpbf.fromGeojsonVt({ f: tile }, { version: 2 })).toString('base64')
}

const page = (xyz: number[], ids?: any[]) => ({
  type: 'FeatureCollection',
  features: Object.entries(geometries).map(([name, geometry], i) => {
    const _id = ids ? ids[i] : `id-${name}`
    const properties: Record<string, any> = { label: name, n: i, shared: 'same', ok: i % 2 === 0, tags: ['a', 'b'], empty: null, _id }
    const _vt = storedTile(geometry, xyz)
    if (_vt) properties._vt = _vt
    return { type: 'Feature', id: _id, geometry: undefined, properties }
  })
})

// the render of the worker before encodePreparedTile
class PseudoFeature {
  f: any
  type: any
  properties: any
  id: any
  constructor (properties: any, tile: any, i: number) {
    this.properties = properties
    this.f = tile.layers.f.feature(i)
    this.type = this.f.type
  }

  loadGeometry () {
    return this.f.loadGeometry()
  }
}
class PseudoTileLayer {
  version = 2
  name = 'results'
  extent = 4096
  length: number
  queue: any[] = []
  geojson: any
  constructor (geojson: any) {
    this.geojson = geojson
    for (let f = 0; f < geojson.features.length; f++) {
      const feature = geojson.features[f]
      if (feature.properties._vt) {
        const tile = new VectorTile(new Protobuf(Buffer.from(feature.properties._vt, 'base64')))
        delete feature.properties._vt
        for (let ff = 0; ff < tile.layers.f.length; ff++) this.queue.push([f, ff, tile])
      }
    }
    this.length = this.queue.length
  }

  feature (i: number) {
    const item = this.queue[i]
    return new PseudoFeature(this.geojson.features[item[0]].properties, item[2], item[1])
  }
}
const reference = (geojson: any) => Buffer.from(vtpbf.fromVectorTileJs({ layers: { results: new PseudoTileLayer(geojson) } }))

test.describe('vector tile encoder, features prepared at index time', () => {
  for (const xyz of [[0, 0, 0], [16, 11, 5], [32, 22, 6], [0, 0, 6]]) {
    test(`tile ${xyz.join('/')} has the same bytes as before`, () => {
      const expected = reference(page(xyz))
      const actual = Buffer.from(encodePreparedTile(page(xyz)))
      assert.ok(actual.equals(expected), `expected ${expected.length} bytes, got ${actual.length}`)
    })
  }

  test('the tiles of the test hold every kind of geometry', () => {
    assert.equal(page([0, 0, 0]).features.filter(f => f.properties._vt).length, 6)
    assert.ok(page([16, 11, 5]).features.filter(f => f.properties._vt).length >= 4)
    assert.equal(page([0, 0, 6]).features.filter(f => f.properties._vt).length, 0)
  })

  test('a feature has no id, the identifier of its line is the _id property', () => {
    const ids = ['42', 7, '-5', '1.5', '12345678901', 'abc']
    const layer = new VectorTile(new Protobuf(encodePreparedTile(page([0, 0, 0], ids)))).layers.results
    assert.equal(layer.length, 6)
    for (let i = 0; i < layer.length; i++) {
      assert.equal(layer.feature(i).id, undefined)
      assert.equal(layer.feature(i).properties._id, ids[i])
    }
  })

  test('the stored tile of a line is released once read', () => {
    const geojson = page([0, 0, 0])
    encodePreparedTile(geojson)
    for (const feature of geojson.features) assert.ok(!feature.properties._vt)
  })

  test('the tile stored at index time has the same bytes as with vt-pbf', () => {
    for (const geometry of Object.values(geometries)) {
      const index: any = new GeoJSONVT(
        { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry }] } as any,
        { indexMaxZoom: 6, tolerance: 4, maxZoom: 6, indexMaxPoints: 0 }
      )
      const tiles = Object.values(index.tiles).filter((t: any) => t.features.length) as any[]
      assert.ok(tiles.length > 0)
      for (const { x, y, z } of tiles) {
        const expected = Buffer.from(vtpbf.fromGeojsonVt({ f: index.getTile(z, x, y) }, { version: 2 }))
        const actual = Buffer.from(encodeTile(index.getTileRaw(z, x, y), 'f'))
        assert.ok(actual.equals(expected), `${geometry.type} ${z}/${x}/${y}`)
      }
    }
  })
})

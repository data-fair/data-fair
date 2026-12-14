import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { VectorTile } from '@mapbox/vector-tile'
import Protobuf from 'pbf'
import GeoJSONVT from 'geojson-vt'

// A tile rendered on demand (features not prepared at index time) is simplified to its zoom, with
// tiles.geojsonvtTolerance, like the tiles prepared at index time. From zoom 14 the geometries are kept
// whole: a map that stops asking for tiles at some zoom and keeps zooming in needs every vertex.

// the worker reads node-config (tiles.geojsonvtTolerance): dynamic-imported after pointing at api/config
process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')

// a circle of 3,600 vertices and a radius of 0.01 degree, around 2.35, 48.85
const center = [2.35, 48.85]
const ring = Array.from({ length: 3600 }, (_, i) => [center[0] + 0.01 * Math.cos(i * Math.PI / 1800), center[1] + 0.01 * Math.sin(i * Math.PI / 1800)])
ring.push(ring[0])
const geojson = () => ({
  type: 'FeatureCollection',
  features: [{ type: 'Feature', id: 'a', geometry: { type: 'Polygon', coordinates: [ring] }, properties: { _id: 'a' } }]
})

// the tile that holds the center of the circle
const tileAt = (z: number) => {
  const n = 2 ** z
  const lat = center[1] * Math.PI / 180
  return [Math.floor((center[0] + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2 * n), z]
}

const vertices = async (z: number) => {
  const geojson2pbf = (await import('../../../api/src/datasets/threads/geojson2pbf.ts')).default as any
  const layer = new VectorTile(new Protobuf(geojson2pbf({ geojson: geojson(), xyz: tileAt(z) }))).layers.results
  assert.equal(layer.length, 1)
  return layer.feature(0).loadGeometry().reduce((sum: number, r: any[]) => sum + r.length, 0)
}

// every vertex of the circle in the tile: geojson-vt keeps them all at its maxZoom
const allVertices = (z: number) => {
  const [x, y] = tileAt(z)
  const tile: any = new GeoJSONVT(geojson() as any, { indexMaxZoom: 0, maxZoom: z }).getTile(z, x, y)
  return tile.features[0].geometry.reduce((sum: number, r: any[]) => sum + r.length, 0)
}

test.describe('simplification of the tiles rendered on demand', () => {
  test('below zoom 14 the geometry is simplified to the zoom of the tile', async () => {
    // at zoom 10 the circle is about 120 units of the tile wide: a few dozen vertices draw it
    const z10 = await vertices(10)
    assert.ok(z10 > 8 && z10 < 100, `${z10} vertices at zoom 10`)
    assert.ok(allVertices(10) > 3000)
    const z13 = await vertices(13)
    assert.ok(z13 > z10 && z13 < allVertices(13) / 4, `${z13} vertices of ${allVertices(13)} at zoom 13`)
  })

  test('from zoom 14 every vertex is kept', async () => {
    assert.ok(allVertices(14) > 500)
    assert.equal(await vertices(14), allVertices(14))
    assert.equal(await vertices(16), allVertices(16))
  })
})

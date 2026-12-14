import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { DENSITY_ZOOMS, densityAggs, densityFromAggs, countVertices, drainGeoDensity, densityIsFresh } from '../../../api/src/datasets/utils/geo-density.ts'

// The geographic density of a dataset, computed at finalize: per zoom, the features of its densest
// tile and the tiles holding more than maxPageSize features (served sampled). See
// docs/architecture/map-tiles.md, "Density and prepared tiles".

const buckets = (...counts: number[]) => ({ buckets: counts.map((c, i) => ({ key: `z/${i}/0`, doc_count: c })) })

test.describe('geo density', () => {
  test('one geotile_grid per zoom, sized to return every saturated tile', () => {
    const aggs = densityAggs(2000000, 10000)
    assert.deepEqual(Object.keys(aggs), DENSITY_ZOOMS.map(z => 'z' + z))
    assert.deepEqual(aggs.z10, { geotile_grid: { field: '_geopoint', precision: 10, size: 201, shard_size: 804 } })
    // a small dataset still gets its densest tile
    assert.equal(densityAggs(5, 10000).z6.geotile_grid.size, 2)
    // capped
    assert.equal(densityAggs(1e10, 10000).z6.geotile_grid.size, 10000)
  })

  test('the densest tile and the saturated tiles of each zoom', () => {
    const density = densityFromAggs({
      z6: buckets(50000, 30000, 12000, 800),
      z8: buckets(20000, 9000),
      z10: buckets(9000, 10),
      z12: { buckets: [] }
    }, 10000)
    assert.equal(density.maxPageSize, 10000)
    assert.deepEqual(density.zooms, [
      { z: 6, maxCount: 50000, saturatedTiles: 3 },
      { z: 8, maxCount: 20000, saturatedTiles: 1 },
      { z: 10, maxCount: 9000, saturatedTiles: 0 },
      { z: 12, maxCount: 0, saturatedTiles: 0 }
    ])
  })

  test('rank: the saturated tiles at zoom <= 10, then the densest zoom 10 tile; rankAll counts zoom 12 too', () => {
    const d = (z6: number[], z8: number[], z10: number[], z12: number[]) => densityFromAggs({ z6: buckets(...z6), z8: buckets(...z8), z10: buckets(...z10), z12: buckets(...z12) }, 100)
    const a = d([500, 300], [200], [150], [90]) // 4 saturated at z <= 10
    const b = d([500, 300], [200], [120], [99]) // 4 too, lighter densest z10 tile
    const c = d([500], [200], [90], [500, 400]) // 2 at z <= 10, but 2 more at z12
    const e = d([90], [90], [90], [500]) // saturated at z12 only
    assert.ok(a.rank > b.rank && b.rank > c.rank && c.rank > e.rank)
    assert.equal(Math.floor(a.rank), 4)
    assert.equal(Math.floor(e.rank), 0)
    assert.equal(Math.floor(c.rankAll), 4)
    assert.equal(Math.floor(e.rankAll), 1)
  })

  test('vertices of every geometry type', () => {
    assert.equal(countVertices({ type: 'Point', coordinates: [1, 2] }), 1)
    assert.equal(countVertices({ type: 'MultiPoint', coordinates: [[1, 2], [3, 4]] }), 2)
    assert.equal(countVertices({ type: 'LineString', coordinates: [[1, 2], [3, 4], [5, 6]] }), 3)
    assert.equal(countVertices({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]], [[0.2, 0.2], [0.3, 0.2], [0.2, 0.3], [0.2, 0.2]]] }), 8)
    assert.equal(countVertices({ type: 'MultiPolygon', coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]], [[[5, 5], [6, 5], [6, 6], [5, 5]]]] }), 8)
    assert.equal(countVertices({ type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [1, 2] }, { type: 'LineString', coordinates: [[1, 2], [3, 4]] }] }), 3)
    assert.equal(countVertices(null), 0)
  })

  // a partial REST finalize skips the computation while the stored density is fresh: computed less than
  // a day ago, on a line count within 10% of the current one (a dataset loaded in several batches)
  test('freshness of a stored density', () => {
    const now = Date.parse('2026-12-14T12:00:00Z')
    const computed = (hoursAgo: number, count: number) => ({ computedAt: new Date(now - hoursAgo * 3600000).toISOString(), count })
    assert.equal(densityIsFresh(computed(1, 1000), 1050, now), true)
    assert.equal(densityIsFresh(computed(1, 1000), 1200, now), false)
    assert.equal(densityIsFresh(computed(1, 1000), 800, now), false)
    assert.equal(densityIsFresh(computed(25, 1000), 1000, now), false)
    assert.equal(densityIsFresh(undefined, 1000, now), false)
    // stored before the count was recorded
    assert.equal(densityIsFresh({ computedAt: new Date(now).toISOString() } as any, 1000, now), false)
  })

  // the drain is selected on the flag alone: a failure must clear it too, or the worker would select
  // the dataset again in a tight loop (same contract as the search index drain)
  test('the drain writes the density and clears the flag, also when the computation fails', async () => {
    const writes: any[] = []
    const errors: any[] = []
    const update = async (u: any) => { writes.push(u) }
    const logError = (err: any) => { errors.push(err) }
    await drainGeoDensity({ compute: async () => ({ rank: 1 }) as any, update, logError })
    assert.deepEqual(writes, [{ $set: { _geoDensity: { rank: 1 } }, $unset: { _needsGeoDensity: '' } }])

    writes.length = 0
    await drainGeoDensity({ compute: async () => { throw new Error('boom') }, update, logError })
    assert.deepEqual(writes, [{ $unset: { _needsGeoDensity: '' } }])
    assert.equal(errors.length, 1)

    // the dataset was deleted meanwhile: nothing to write
    writes.length = 0
    await drainGeoDensity({ compute: async () => undefined, update, logError })
    assert.deepEqual(writes, [])
  })
})

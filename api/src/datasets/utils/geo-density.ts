// The geographic density of a dataset, to find the datasets whose tiles are served sampled (see
// docs/architecture/map-tiles.md, "Density and prepared tiles"). Config-free: unit tested, and used by
// the finalize worker and the drain task through datasets/es/geo-density.ts.
//
// Per zoom, from one geotile_grid aggregation on _geopoint (a polygon counts once, in the tile of its
// point): the features of the densest tile, and the tiles holding more than maxPageSize features,
// which a vector tile request reads sampled today.

export const DENSITY_ZOOMS = [6, 8, 10, 12] as const
// zooms covered by the tiles prepared at index time (config tiles.vtPrepareMaxZoom)
const PREPARED_MAX_ZOOM = 10
// average vertices per geometry from which prepared tiles pay off whatever the density: without them each
// tile reads and cuts the whole geometries it crosses, with them the small pieces cut at indexing
export const HEAVY_GEOMETRY_VERTICES = 100
// the densest-tile tie-break stays a fraction of a saturated tile
const TIE_BREAK_SCALE = 1e9

export type GeoDensityZoom = { z: number, maxCount: number, saturatedTiles: number }
export type GeoDensity = {
  maxPageSize: number
  zooms: GeoDensityZoom[]
  // sort keys of the admin view: the saturated tiles at zoom <= 10 (rank) or at every zoom (rankAll),
  // plus a fraction for the densest tile at zoom 10 (rank) or at the highest zoom (rankAll)
  rank: number
  rankAll: number
}

// At most count / maxPageSize tiles can exceed maxPageSize: asking for that many buckets (plus the
// densest one when none is saturated) returns every saturated tile without the full grid.
export const densityAggs = (count: number, maxPageSize: number) => {
  const size = Math.min(Math.ceil(count / maxPageSize) + 1, 10000)
  return Object.fromEntries(DENSITY_ZOOMS.map(z => ['z' + z, {
    geotile_grid: { field: '_geopoint', precision: z, size, shard_size: size * 4 }
  }])) as Record<string, { geotile_grid: { field: string, precision: number, size: number, shard_size: number } }>
}

const tieBreak = (maxCount: number) => Math.min(maxCount, TIE_BREAK_SCALE - 1) / TIE_BREAK_SCALE

export const densityFromAggs = (aggregations: Record<string, { buckets: { doc_count: number }[] }>, maxPageSize: number): GeoDensity => {
  const zooms = DENSITY_ZOOMS.map(z => {
    const buckets = aggregations['z' + z]?.buckets ?? []
    return {
      z,
      maxCount: buckets[0]?.doc_count ?? 0,
      saturatedTiles: buckets.filter(b => b.doc_count > maxPageSize).length
    }
  })
  const prepared = zooms.filter(z => z.z <= PREPARED_MAX_ZOOM)
  const lastPrepared = prepared[prepared.length - 1]
  const last = zooms[zooms.length - 1]
  const sum = (list: GeoDensityZoom[]) => list.reduce((s, z) => s + z.saturatedTiles, 0)
  return {
    maxPageSize,
    zooms,
    rank: sum(prepared) + tieBreak(lastPrepared.maxCount),
    rankAll: sum(zooms) + tieBreak(last.maxCount)
  }
}

// A partial REST finalize recomputes the density only when the stored one is stale: computed more than a
// day ago, or on a line count more than 10% away from the current one (a dataset loaded in batches).
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const MAX_COUNT_DRIFT = 0.1
export const densityIsFresh = (stored: { computedAt?: string, count?: number } | null | undefined, count: number, now = Date.now()) => {
  if (!stored?.computedAt || typeof stored.count !== 'number') return false
  if (now - new Date(stored.computedAt).getTime() >= MAX_AGE_MS) return false
  return Math.abs(count - stored.count) <= stored.count * MAX_COUNT_DRIFT
}

// The backfill drain of one dataset flagged _needsGeoDensity. The task is selected on the flag alone, so
// a failure clears it too: otherwise the worker would select the dataset again in a tight loop. The
// dataset keeps no density until its next finalize (same tradeoff as the search index drain).
// compute resolves undefined when the dataset was deleted meanwhile, null when it is not geolocated.
export const drainGeoDensity = async (deps: {
  compute: () => Promise<(GeoDensity & { computedAt: string, count: number }) | null | undefined>
  update: (update: Record<string, any>) => Promise<void>
  logError: (err: unknown) => void
}) => {
  let density: Awaited<ReturnType<typeof deps.compute>>
  try {
    density = await deps.compute()
  } catch (err) {
    deps.logError(err)
    await deps.update({ $unset: { _needsGeoDensity: '' } })
    return
  }
  if (density === undefined) return
  await deps.update({ $set: { _geoDensity: density }, $unset: { _needsGeoDensity: '' } })
}

const countPositions = (coordinates: any, depth: number): number => {
  if (!Array.isArray(coordinates)) return 0
  if (depth === 0) return 1
  let n = 0
  for (const c of coordinates) n += countPositions(c, depth - 1)
  return n
}

const positionsDepth: Record<string, number> = { Point: 0, MultiPoint: 1, LineString: 1, MultiLineString: 2, Polygon: 2, MultiPolygon: 3 }

// a walk of the coordinates, no serialization: called on every line of a full indexing
export const countVertices = (geometry: any): number => {
  if (!geometry) return 0
  if (geometry.type === 'GeometryCollection') {
    let n = 0
    for (const g of geometry.geometries ?? []) n += countVertices(g)
    return n
  }
  const depth = positionsDepth[geometry.type]
  return depth === undefined ? 0 : countPositions(geometry.coordinates, depth)
}

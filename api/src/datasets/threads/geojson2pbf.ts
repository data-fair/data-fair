// this is run in a thread as it is quite cpu and memory intensive

import GeoJSONVT from 'geojson-vt'
import _config from 'config'
import { rawEsBuffer2geojson } from '../utils/geo-features.ts'
import { encodeTile, encodePreparedTile } from '../utils/mvt-encode.ts'
import type { ApiConfig } from '#config'

// no #config in this thread: it would validate again what the main process already validated
const config = _config as unknown as ApiConfig

// geojson-vt applies its tolerance below its maxZoom and keeps every vertex at maxZoom. Up to this zoom a
// tile is simplified to its own zoom, from this zoom the geometries are whole: a map that stops asking for
// tiles at some zoom and keeps zooming in needs every vertex. 14 is geojson-vt's own default.
const FULL_DETAIL_ZOOM = 14
// Below it the index gets the next zoom as maxZoom, the lowest that simplifies the tile: a higher one
// gives the same tile, but geojson-vt then ranks the vertices down to that zoom's precision (twice the
// time to build the index on 544,000 vertices at zoom 5 with maxZoom 14).
const indexMaxZoom = (z: number) => z < FULL_DETAIL_ZOOM ? z + 1 : z

// A tile of features that were not prepared at index time. indexMaxZoom=0 -> do not pre-render tiles.
// The tile is read as geojson-vt stores it (getTileRaw) and encoded from there.
const renderTile = (geojson: any, xyz: number[]): Uint8Array => {
  const index = new GeoJSONVT(geojson, {
    indexMaxZoom: 0,
    tolerance: config.tiles.geojsonvtTolerance,
    maxZoom: indexMaxZoom(xyz[2])
  })
  return encodeTile(index.getTileRaw(xyz[2], xyz[0], xyz[1]))
}

type Params = { geojson?: any, xyz: number[], vtPrepared?: any, rawBuffers?: Uint8Array[][], dataset?: any }

export default ({ geojson, xyz, vtPrepared, rawBuffers, dataset }: Params) => {
  // Zero-copy raw-buffer path (neighbors/non-vtPrepared vector tiles): the main thread transferred the raw
  // ES response bytes here (one response per chunk of the page) — parse them, build geojson (rawEsBuffer2geojson is config-free, safe in a
  // worker) and render with the SAME non-vtPrepared pipeline used below (renderTile), returning a
  // plain result object so the wrapper can reuse the ES count/total for headers + cache.
  if (rawBuffers) {
    const { esResponse, geojson: geojsonFC } = rawEsBuffer2geojson(rawBuffers, dataset)
    const pbf = Buffer.from(renderTile(geojsonFC, xyz))
    return { pbf, count: geojsonFC.features.length, total: esResponse.hits.total?.value }
  }

  return Buffer.from(vtPrepared ? encodePreparedTile(geojson) : renderTile(geojson, xyz))
}

// this is run in a thread as it is quite cpu and memory intensive

import GeoJSONVT from 'geojson-vt'
import vtpbf from 'vt-pbf'
import _config from 'config'
import { VectorTile } from '@mapbox/vector-tile'
import Protobuf from 'pbf'
import { rawEsBuffer2geojson } from '../utils/geo-features.ts'
import type { ApiConfig } from '#config'

// no #config in this thread: it would validate again what the main process already validated
const config = _config as unknown as ApiConfig

type Params = { geojson?: any, xyz: number[], vtPrepared?: any, rawBuffers?: Uint8Array[][], dataset?: any }

export default ({ geojson, xyz, vtPrepared, rawBuffers, dataset }: Params) => {
  // Zero-copy raw-buffer path (neighbors/non-vtPrepared vector tiles): the main thread transferred the raw
  // ES response bytes here (one response per chunk of the page) — parse them, build geojson (rawEsBuffer2geojson is config-free, safe in a
  // worker) and render with the SAME non-vtPrepared geojson-vt + vt-pbf pipeline used below, returning a
  // plain result object so the wrapper can reuse the ES count/total for headers + cache.
  if (rawBuffers) {
    const { esResponse, geojson: geojsonFC } = rawEsBuffer2geojson(rawBuffers, dataset)
    const tile = new GeoJSONVT(geojsonFC, { indexMaxZoom: 0, tolerance: config.tiles.geojsonvtTolerance, maxZoom: xyz[2] })
      .getTile(xyz[2], xyz[0], xyz[1])
    const layers: Record<string, any> = {}
    if (tile) layers.results = tile
    const pbf = Buffer.from(vtpbf.fromGeojsonVt(layers, { version: 2 }))
    return { pbf, count: geojsonFC.features.length, total: esResponse.hits.total?.value }
  }

  let pbf
  if (vtPrepared) {
    const tile = {
      layers: {
        results: new PseudoTileLayer(geojson)
      }
    }
    pbf = vtpbf.fromVectorTileJs(tile)
  } else {
    // indexMaxZoom=0 -> do not pre-render tiles
    const tile = new GeoJSONVT(geojson, { indexMaxZoom: 0, tolerance: config.tiles.geojsonvtTolerance, maxZoom: xyz[2] })
      .getTile(xyz[2], xyz[0], xyz[1])
    const layers: Record<string, any> = {}
    if (tile) layers.results = tile
    pbf = vtpbf.fromGeojsonVt(layers, { version: 2 })
  }

  return Buffer.from(pbf)
}

class PseudoTileLayer {
  version = 2
  name = 'results'
  extent = 4096
  length: number
  queue: any[]
  geojson: any
  constructor (geojson: any) {
    this.geojson = geojson
    this.queue = []
    for (let f = 0; f < geojson.features.length; f++) {
      const feature = geojson.features[f]
      let tile: any
      if (feature.properties._vt) {
        tile = new VectorTile(new Protobuf(Buffer.from(feature.properties._vt, 'base64')))
        delete feature.properties._vt
        if (tile) {
          for (let ff = 0; ff < tile.layers.f.length; ff++) {
            this.queue.push([f, ff, tile])
          }
        }
      }
    }
    this.length = this.queue.length
  }

  lastI = -1
  feature (i: number) {
    if (i !== this.lastI + 1) throw new Error('PseudoTileLayer can only be read sequentially')
    const item = this.queue[i]
    this.lastI = i
    const feat = new PseudoFeature(this.geojson.features[item[0]].properties, item[2], item[1])
    item[2] = 0 // facilitate memory cleaning
    return feat
  }
}

class PseudoFeature {
  f: any
  type: any
  properties: any
  id: any
  constructor (properties: any, tile: any, i: number) {
    this.properties = properties
    this.f = tile.layers.f.feature(i)
    this.type = this.f.type
    this.id = properties._id
  }

  loadGeometry () {
    return this.f.loadGeometry()
  }
}

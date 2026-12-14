import path from 'path'
import { Piscina } from 'piscina'
import config from '#config'
import { transferableRawBuffers, slimDatasetForFlatten } from './worker-transfer.ts'
import log from '@data-fair/lib-node/log.js'

export const geojson2pbfPiscina = new Piscina({
  filename: path.resolve(import.meta.dirname, '../../datasets/threads/geojson2pbf.ts'),
  minThreads: 0,
  idleTimeout: 60 * 60 * 1000,
  maxThreads: config.tiles.maxThreads
})
// a pool emits 'error' when a thread dies with no task in flight; without a listener it crashes the process
geojson2pbfPiscina.on('error', (err) => log.error('geojson2pbf worker error', { code: 'piscina-geojson2pbf', err }))

function tile2long (x, z) {
  return (x / Math.pow(2, z) * 360 - 180)
}

function tile2lat (y, z) {
  const n = Math.PI - 2 * Math.PI * y / Math.pow(2, z)
  return (180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))))
}

// cf https://wiki.openstreetmap.org/wiki/Slippy_map_tilenames#ECMAScript_.28JavaScript.2FActionScript.2C_etc..29
export const xyz2bbox = (x, y, z) => {
  // left ,bottom,right,top
  return [tile2long(x, z), tile2lat(y + 1, z), tile2long(x + 1, z), tile2lat(y, z)]
}

export const geojson2pbf = async (geojson: any, xyz: any) => {
  if (!geojson || !geojson.features || !geojson.features.length) return null
  const buf = Buffer.from(await geojson2pbfPiscina.run({ geojson, xyz }))
  return buf
}

// Zero-copy variant for the neighbors/non-vtPrepared vector-tile hot path: transfer the RAW ES response
// buffer to the worker (which parses + builds geojson + renders), rather than parsing/structured-cloning a
// geojson object graph on the main thread. Returns the ES count/total alongside the tile so the caller can
// set the same x-tilesampling header and VT cache entry the esResponse path produced.
// preparedKey: the hits carry the tile prepared for their line (utils/prepared-tiles.ts), put together as is
export const geojson2pbfFromBuffer = async (rawBuffers: Buffer[][], xyz: any, dataset: any, preparedKey?: string): Promise<{ tile: Buffer | null, count: number, total: number | undefined }> => {
  const { payload, transferList } = transferableRawBuffers(rawBuffers)
  const { pbf, count, total } = await geojson2pbfPiscina.run({ rawBuffers: payload, xyz, dataset: slimDatasetForFlatten(dataset), preparedKey }, { transferList })
  return { tile: count ? Buffer.from(pbf) : null, count, total }
}

export const defaultSelect = (dataset) => {
  return dataset.schema.filter(prop => {
    if (prop.key === '_id') return true
    if (prop.key === '_i') return true
    if (prop.key.startsWith('_')) return false
    if (prop.type === 'integer') return true
    if (prop.type === 'number') return true
    if (prop.type === 'boolean') return true
    if (prop.type === 'string' && prop.format === 'date-time') return true
    if (prop.type === 'string' && prop.format === 'date') return true
    if (prop.type === 'string' && prop['x-refersTo'] === 'https://purl.org/geojson/vocab#geometry') return false
    if (prop.type === 'string' && 'x-cardinality' in prop && prop['x-cardinality'] <= 50) return true
    if (prop.type === 'string' && prop['x-refersTo'] === 'http://www.w3.org/2000/01/rdf-schema#label') return true
    return false
  }).map(prop => prop.key)
}

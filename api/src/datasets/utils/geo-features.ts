// Config-free per-hit GeoJSON builders extracted from geo.ts so they can be imported by lightweight
// contexts (the streamed geojson pipeline and the geojson2pbf render worker) WITHOUT pulling in geo.ts's
// heavy deps (config/turf/proj4/child-process). geo.ts re-exports them so existing importers
// (shp/tiles/wkt) keep working unchanged.
import { geojsonToWKT } from '@terraformer/wkt'
import { getFlatten } from './flatten.ts'

// Per-hit GeoJSON Feature builder — shared by result2geojson (buffered: geojson2shp, vector tiles) and the
// streamed geojson pipeline (lines-pipeline.ts streamGeojson), so both produce identical features.
export const hit2feature = (hit: any, flatten: (o: Record<string, any>) => Record<string, any>) => {
  const source = hit._source
  let geometry = source._geoshape
  // the properties are a copy without the geometry keys: removing them from the hit with `delete` would turn
  // each object into a slow dictionary for everything that reads it afterwards (flatten, the tile encoder)
  let properties: Record<string, any>
  if (!geometry && source._geopoint) {
    const [lat, lon] = source._geopoint.split(',')
    geometry = { type: 'Point', coordinates: [Number(lon), Number(lat)] }
    const { _geoshape, _geopoint, ...rest } = source
    properties = rest
  } else {
    const { _geoshape, ...rest } = source
    properties = rest
  }
  properties._id = hit._id
  return {
    type: 'Feature',
    id: hit._id,
    geometry,
    properties: flatten(properties)
  }
}

export const result2geojson = (esResponse: any, flatten: (o: Record<string, any>) => Record<string, any>) => {
  return {
    type: 'FeatureCollection',
    total: esResponse.hits.total?.value,
    features: esResponse.hits.hits.map((hit: any) => hit2feature(hit, flatten))
  }
}

// Shared prelude of the zero-copy workers (geojson2pbf, geojson2shp, results2sheet): the TRANSFERRED bytes
// (after transfer the worker owns them exclusively) assembled and parsed here, off the main thread. A page
// arrives as one raw response per chunk (searchRawChunks), each as the parts read from ES: a response in
// one part is wrapped without copying, a response in several is concatenated once. The first response
// is kept whole (hits.total, aggregations and the other envelope keys come from it — later chunks run with
// track_total_hits:false) and every later chunk's hits are appended to its hits.hits, so the page parses to
// what one response would have given.
export type RawResponse = Uint8Array[]
const asBuffer = (part: Uint8Array) => Buffer.from(part.buffer, part.byteOffset, part.byteLength)
const parseRawEsResponse = (parts: RawResponse) => JSON.parse((parts.length === 1 ? asBuffer(parts[0]) : Buffer.concat(parts)).toString())
export const parseRawEsResponses = (raw: RawResponse[]): any => {
  const esResponse = parseRawEsResponse(raw[0])
  const hits = esResponse.hits.hits
  for (let i = 1; i < raw.length; i++) {
    for (const hit of parseRawEsResponse(raw[i]).hits.hits) hits.push(hit)
  }
  return esResponse
}

// parse the raw responses and build the FeatureCollection
export const rawEsBuffer2geojson = (raw: RawResponse[], dataset: any, preserveArrays = true): { esResponse: any, geojson: any } => {
  const esResponse = parseRawEsResponses(raw)
  return { esResponse, geojson: result2geojson(esResponse, getFlatten(dataset, preserveArrays)) }
}

// format=wkt page builder — config-free so the render worker (threads/geojson2shp.ts `wkt` export) and
// unit tests can import it without geo.ts's heavy deps. geo.ts re-exports result2wkt for compatibility.
export const result2wkt = (esResponse: any): string => {
  const geometryCollection = {
    type: 'GeometryCollection',
    geometries: esResponse.hits.hits.map((hit: any) => {
      let geometry = hit._source._geoshape
      if (!geometry && hit._source._geopoint) {
        const [lat, lon] = hit._source._geopoint.split(',')
        geometry = { type: 'Point', coordinates: [Number(lon), Number(lat)] }
      }
      return geometry
    }).filter((geometry: any) => !!geometry)
  }
  return geojsonToWKT(geometryCollection)
}

// Zero-copy format=wkt prelude: parse the TRANSFERRED raw responses (see parseRawEsResponses) and
// serialize the page to WKT. count + lastHitSort go back to read.ts so it reproduces the exact
// Link header the buffered path built from esResponse.
export const rawEsBuffer2wkt = (raw: RawResponse[]): { wkt: Buffer, count: number, lastHitSort?: any[] } => {
  const esResponse = parseRawEsResponses(raw)
  const hits = esResponse.hits.hits
  return { wkt: Buffer.from(result2wkt(esResponse)), count: hits.length, lastHitSort: hits[hits.length - 1]?.sort }
}

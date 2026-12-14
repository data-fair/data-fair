// The tiles prepared at index time (capability vtPrepare of a geometry): written with each line, asked
// for at query time, read back in the render worker. Config-free: imported by the worker and unit tests.
//
// Each line stores, for every tile its geometry crosses up to tiles.vtPrepareMaxZoom, a small vector tile
// of that geometry alone (base64). A geometry too small for a zoom has no tile there (geojson-vt drops a
// polygon smaller than its tolerance). Two layouts, according to the generation of the index
// (`_indexShape.vtPreparedByKey`, see IndexShape):
// - by key: `_vt_prepared` is `{ "x-y-z": base64 }`, an object that elasticsearch does not index
//   (`enabled: false`), and `_vt_prepared_keys` its keys, indexed. The tile of a hit is one more key of
//   the stored line to return (source filtering), nothing else is read;
// - legacy, every index until its next full indexing: `_vt_prepared` is `[{ xyz, pbf }]`, `xyz` indexed.
//   A script picks the tile of each hit: it makes elasticsearch build the whole stored line in memory for
//   each hit (geometry and tiles of every zoom included), 2.8 times the time of the read by key on a page
//   of 10,000 polygons the size of a commune.
// In both, the query keeps the lines that have the tile asked for: without it a tile at a zoom where most
// geometries are too small reads pages of lines to find nothing in them.
import GeoJSONVT from 'geojson-vt'
import { encodeTile } from './mvt-encode.ts'

export const PREPARED_TILES_FIELD = '_vt_prepared'
export const PREPARED_KEYS_FIELD = '_vt_prepared_keys'

export const tileKey = (x: number, y: number, z: number) => `${x}-${y}-${z}`

// the mapping of the fields, in the layout of the index
export const preparedTilesMappings = (byKey: boolean): Record<string, any> => byKey
  ? { [PREPARED_TILES_FIELD]: { type: 'object', enabled: false }, [PREPARED_KEYS_FIELD]: { type: 'keyword', doc_values: false } }
  : {
      [PREPARED_TILES_FIELD]: {
        properties: {
          xyz: { type: 'keyword', index: true, doc_values: false },
          pbf: { type: 'binary', store: false, doc_values: false }
        }
      }
    }

// index time: the fields of one line for its geometry, in the layout of the index they go to
export const prepareTiles = (geometry: any, options: { maxZoom: number, tolerance: number }, byKey: boolean): Record<string, any> => {
  const vt: any = new GeoJSONVT(
    { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry }] } as any,
    { indexMaxZoom: options.maxZoom, tolerance: options.tolerance, maxZoom: options.maxZoom, indexMaxPoints: 0 }
  )
  const tiles: Record<string, string> = {}
  const list: { xyz: string, pbf: string }[] = []
  for (const tile of Object.values<any>(vt.tiles)) {
    if (!tile.features.length) continue
    const xyz = tileKey(tile.x, tile.y, tile.z)
    const pbf = Buffer.from(encodeTile(vt.getTileRaw(tile.z, tile.x, tile.y), 'f')).toString('base64')
    if (byKey) tiles[xyz] = pbf
    else list.push({ xyz, pbf })
  }
  return byKey ? { [PREPARED_TILES_FIELD]: tiles, [PREPARED_KEYS_FIELD]: Object.keys(tiles) } : { [PREPARED_TILES_FIELD]: list }
}

// query time: keep the lines that have the tile, and ask for it with each hit. Without byKey the index is
// a legacy one, or the alias of a virtual dataset with at least one legacy child: both ways are asked for,
// each hit answers in its own.
export const selectPreparedTile = (esQuery: any, key: string, byKey: boolean) => {
  esQuery._source = [...esQuery._source, `${PREPARED_TILES_FIELD}.${key}`]
  const byKeyFilter = { term: { [PREPARED_KEYS_FIELD]: key } }
  if (byKey) {
    esQuery.query.bool.filter.push(byKeyFilter)
  } else {
    esQuery.query.bool.filter.push({ bool: { should: [{ term: { [`${PREPARED_TILES_FIELD}.xyz`]: key } }, byKeyFilter], minimum_should_match: 1 } })
    esQuery.script_fields = {
      _vt: {
        script: {
          lang: 'painless',
          source: `def tiles = params['_source']['${PREPARED_TILES_FIELD}']; return tiles instanceof List ? tiles.find(p -> p.xyz == "${key}") : null`
        }
      }
    }
  }
}

// render time: the features of a page for encodePreparedTile, each with its tile in properties._vt
export const preparedFeatures = (esResponse: any, key: string, flatten: (o: Record<string, any>) => Record<string, any>) => {
  return esResponse.hits.hits.map((hit: any) => {
    // a copy without the tiles: `delete` would turn the object into a slow dictionary
    const { [PREPARED_TILES_FIELD]: tiles, ...rest } = hit._source
    rest._id = hit._id
    const properties = flatten(rest)
    properties._vt = tiles?.[key] ?? hit.fields?._vt?.[0]?.pbf
    return { properties }
  })
}

import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'

process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')
const { prepareResultContext, prepareResultItem, prepareQuery, sourceKeys } = await import('../../../api/src/datasets/es/commons.ts') as any
const { compactColumns, rowValues } = await import('../../../api/src/datasets/utils/compact-json.ts') as any
const { getFlatten } = await import('../../../api/src/datasets/utils/flatten.ts') as any

const dataset: any = {
  id: 'compact-ds',
  slug: 'compact-ds',
  finalizedAt: '2024-01-01T00:00:00.000Z',
  bbox: [-5, 40, 10, 50],
  schema: [
    { key: '_id', type: 'string' },
    { key: '_i', type: 'integer', 'x-calculated': true, title: 'Line number' },
    { key: '_rand', type: 'integer', 'x-calculated': true },
    { key: 'str', type: 'string', title: 'A string', 'x-originalName': 'Str', enum: ['a', 'b'], 'x-cardinality': 2 },
    { key: 'int', type: 'integer' },
    { key: 'img', type: 'string', format: 'uri-reference', 'x-refersTo': 'http://schema.org/image' },
    { key: 'tags', type: 'string', separator: ',', description: 'not exported' },
    { key: '_geopoint', type: 'string', 'x-calculated': true, 'x-refersTo': 'http://www.w3.org/2003/01/geo/wgs84_pos#lat_long' },
    { key: '_geoshape', type: 'object', 'x-calculated': true }
  ]
}

const hitFixture = { _id: 'h1', _score: 1.5, sort: [1], _source: { str: 'x', int: 3, img: 'http://test/a.png', tags: 'a,b', _geopoint: '47,2', _i: 1 }, highlight: { 'str.text': ['<em class="highlighted">x</em>'] } }

const queries = [{}, { select: 'str,int' }, { q: 'x' }, { q: 'x', highlight: 'str' }, { thumbnail: '100x100', select: 'str' }, { geo_distance: '2,47,1km' }, { agent_text: 'true' }]

for (const query of queries) {
  test(`every prepared key is a column (${JSON.stringify(query)})`, () => {
    const ctx = prepareResultContext(dataset, query)
    const columns = compactColumns(dataset, query, ctx)
    // like ES, the hit holds the `_source` keys only
    const fixtureSource: Record<string, any> = hitFixture._source
    const _source = Object.fromEntries(sourceKeys(dataset, query).filter((k: string) => k in fixtureSource).map((k: string) => [k, fixtureSource[k]]))
    const item = prepareResultItem({ ...hitFixture, _source }, dataset, query, getFlatten(dataset, false), 'http://test', ctx)
    for (const key of Object.keys(item)) assert.ok(columns.some((c: any) => c.key === key), key)
    assert.equal(rowValues(columns, item).length, columns.length)
  })

  test(`sourceKeys matches prepareQuery._source (${JSON.stringify(query)})`, () => {
    assert.deepEqual(sourceKeys(dataset, query), prepareQuery(dataset, query)._source)
  })
}

test('a selected field absent from the hit is a null value', () => {
  const query = { select: 'str,int' }
  const ctx = prepareResultContext(dataset, query)
  const columns = compactColumns(dataset, query, ctx)
  const item = prepareResultItem({ _id: 'h2', _score: null, _source: { str: 'x' } }, dataset, query, getFlatten(dataset, false), 'http://test', ctx)
  const keys = columns.map((c: any) => c.key)
  assert.equal(rowValues(columns, item)[keys.indexOf('int')], null)
  assert.equal(rowValues(columns, item)[keys.indexOf('str')], 'x')
})

test('columns carry the allowed annotations only', () => {
  const columns = compactColumns(dataset, { select: 'str,img,tags' }, prepareResultContext(dataset, { select: 'str,img,tags' }))
  assert.deepEqual(columns.slice(0, 3), [
    { key: 'str', type: 'string', title: 'A string', 'x-originalName': 'Str' },
    { key: 'img', type: 'string', format: 'uri-reference', 'x-refersTo': 'http://schema.org/image' },
    { key: 'tags', type: 'string', separator: ',' }
  ])
  for (const c of columns) {
    assert.ok(!('enum' in c))
    assert.ok(!('x-cardinality' in c))
  }
})

test('special columns follow the schema ones, in order, with their type, without duplicating a schema key', () => {
  const query = { q: 'x', highlight: 'str', thumbnail: '100x100', geo_distance: '2,47,1km', select: 'str,_id' }
  const columns = compactColumns(dataset, query, prepareResultContext(dataset, query))
  assert.deepEqual(columns.map((c: any) => c.key), ['str', '_id', 'img', '_geopoint', '_score', '_highlight', '_thumbnail', '_geo_distance'])
  const types = Object.fromEntries(columns.map((c: any) => [c.key, c.type]))
  assert.equal(types._score, 'number')
  assert.equal(types._geo_distance, 'number')
  assert.equal(types._thumbnail, 'string')
  assert.equal(types._highlight, 'object')
})

test('wkt=true: the geometry columns are strings, without format', () => {
  const geoDataset = {
    ...dataset,
    schema: [...dataset.schema, { key: 'geom', type: 'string', format: 'geojson', 'x-refersTo': 'https://purl.org/geojson/vocab#geometry' }]
  }
  const query = { select: 'geom,_geoshape,str', wkt: 'true' }
  const columns = compactColumns(geoDataset, query, prepareResultContext(geoDataset, query))
  const byKey = Object.fromEntries(columns.map((c: any) => [c.key, c]))
  assert.deepEqual(byKey.geom, { key: 'geom', type: 'string', 'x-refersTo': 'https://purl.org/geojson/vocab#geometry' })
  assert.deepEqual(byKey._geoshape, { key: '_geoshape', type: 'string', 'x-calculated': true })
  assert.equal(byKey.str.type, 'string')
  // without wkt the geometry keeps its schema description
  const plainQuery = { select: 'geom,_geoshape' }
  const plain = compactColumns(geoDataset, plainQuery, prepareResultContext(geoDataset, plainQuery))
  assert.equal(plain.find((c: any) => c.key === '_geoshape').type, 'object')
  assert.equal(plain.find((c: any) => c.key === 'geom').format, 'geojson')
})

test('sourceKeys keeps the unknown field 400', () => {
  assert.throws(() => sourceKeys(dataset, { select: 'nope' }), /nope/)
})

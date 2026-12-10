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
    // _score is a column only when ES ranks the rows (q, or a sort by _score): it is always null otherwise
    for (const key of Object.keys(item)) assert.ok(columns.includes(key) || (key === '_score' && !('q' in query)), key)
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
  const keys = columns
  assert.equal(rowValues(columns, item)[keys.indexOf('int')], null)
  assert.equal(rowValues(columns, item)[keys.indexOf('str')], 'x')
})

test('special columns follow the schema ones, in order, with their type, without duplicating a schema key', () => {
  const query = { q: 'x', highlight: 'str', thumbnail: '100x100', geo_distance: '2,47,1km', select: 'str,_id' }
  const columns = compactColumns(dataset, query, prepareResultContext(dataset, query))
  assert.deepEqual(columns, ['str', '_id', 'img', '_geopoint', '_score', '_highlight', '_thumbnail', '_geo_distance'])
})

test('_score is a column only with q or a sort by _score', () => {
  const has = (query: Record<string, string>) => compactColumns(dataset, query, prepareResultContext(dataset, query)).includes('_score')
  assert.equal(has({}), false)
  assert.equal(has({ select: 'str', sort: 'int' }), false)
  assert.equal(has({ q: 'x' }), true)
  assert.equal(has({ sort: '-_score' }), true)
  assert.equal(has({ sort: 'int,_score' }), true)
  assert.equal(has({ agent_text: 'true' }), false)
  assert.equal(has({ agent_text: 'true', q: 'x' }), true)
})

test('sourceKeys keeps the unknown field 400', () => {
  assert.throws(() => sourceKeys(dataset, { select: 'nope' }), /nope/)
})

import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { compileCsv } from '@data-fair/data-fair-shared/compact-json/csv.ts'
import { getCsvSerializer } from '../../../api/src/datasets/utils/csv-jit.ts'

const schema = [
  { key: 'str', type: 'string', 'x-originalName': 'Str "col"' },
  { key: 'int', type: 'integer' },
  { key: 'num', type: 'number', 'x-originalName': 'Num, col' },
  { key: 'bool', type: 'boolean' },
  { key: 'geom', type: 'object' },
  { key: 'untyped' },
  { key: 'dt', type: 'string', format: 'date-time' }
]
const dataset = { id: 'ds1', schema }

// the same data feeds both sides: an absent key is undefined for the server serializer, null in a compact-json row
const items: Record<string, any>[] = [
  { str: 'plain', int: 1, num: 1.5, bool: true, geom: { type: 'Point', coordinates: [1, 2] }, untyped: 'x', dt: '2020-01-01T00:00:00Z', _id: 'a1', _score: 3.2, _highlight: { str: ['<em>a</em>, b'] } },
  { str: 'with "quotes", commas;\nand newline\r', int: -2, num: 0, bool: false, geom: { a: 'q"uote,' }, untyped: 'he said "hi";', _id: 'a,2', _score: 0 },
  { str: 'nul\0char', int: 0, num: -1e21, untyped: 3, _id: 'a3' },
  { untyped: true, geom: [1, 'a;b'], bool: true },
  {}
]
const columns = ['str', 'int', 'num', 'bool', 'geom', 'untyped', 'dt', '_id', '_score', '_highlight']
const rows = items.map(item => columns.map(c => item[c] ?? null))

for (const sep of [',', ';']) {
  test(`byte-identical to csv-jit (sep ${sep})`, () => {
    const server = getCsvSerializer({ dataset, selectKeys: columns, useTitle: false, delimiter: sep, header: true, cache: false })
    const expected = server.prologue + items.map(server.row).join('')
    const client = compileCsv(columns, schema, { sep, header: true, bom: true })
    assert.equal(client.prologue + rows.map(client.row).join(''), expected)
    assert.ok(expected.startsWith('﻿"Str ""col"""'))
  })
}

test('header false and bom false', () => {
  const client = compileCsv(['int'], schema, { sep: ',', header: false, bom: false })
  assert.equal(client.prologue, '')
  assert.equal(client.row([3]), '3\n')
  assert.equal(client.row([null]), '\n')
})

test('bom only, and header only', () => {
  assert.equal(compileCsv(['int'], schema, { sep: ',', header: false, bom: true }).prologue, '﻿')
  assert.equal(compileCsv(['int'], schema, { sep: ',', header: true, bom: false }).prologue, '"int"\n')
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateRow, indexMapping, indexName } from './rows.ts'

test('generateRow is deterministic', () => {
  assert.deepEqual(generateRow(42, 6000), generateRow(42, 6000))
})

test('generateRow hits the target size within 15 %', () => {
  for (const size of [6000, 25000]) {
    for (const i of [0, 1, 999]) {
      const n = Buffer.byteLength(JSON.stringify(generateRow(i, size)))
      assert.ok(Math.abs(n - size) / size < 0.15, `${size}: ${n}`)
    }
  }
})

test('generateRow carries the sort fields and a geometry string', () => {
  const r = generateRow(7, 6000)
  assert.equal(r._i, 7)
  assert.equal(typeof r._rand, 'number')
  assert.equal(typeof r._updatedAt, 'string')
  assert.equal(JSON.parse(r.geometry as string).type, 'Polygon')
})

test('indexName', () => {
  assert.equal(indexName(6000), 'lp-6k')
  assert.equal(indexName(25000), 'lp-25k')
})

test('indexMapping declares every row field', () => {
  const props = (indexMapping() as any).properties
  for (const k of Object.keys(generateRow(0, 6000))) assert.ok(props[k], `missing ${k}`)
  assert.equal(props._i.type, 'long')
})

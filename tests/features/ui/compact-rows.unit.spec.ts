import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { pageRowBuilder, rowToObject } from '../../../ui/src/composables/dataset/compact-rows.ts'

test.describe('the rows of a table page', () => {
  test('are accessor rows over the arrays', () => {
    const build = pageRowBuilder(['commune', 'population'])
    const row = build(['Brest', null])
    assert.equal(row.commune, 'Brest')
    assert.equal(row.population, null)
    assert.deepEqual(Object.keys(row), [])
    assert.deepEqual(rowToObject(row), { commune: 'Brest' })
  })

  test('fall back to plain objects for a column the accessor class refuses', () => {
    const build = pageRowBuilder(['commune', 'toJSON', '__proto__'])
    const row = build(['Brest', 'x', 'y'])
    assert.equal(row.commune, 'Brest')
    assert.equal(row.toJSON, 'x')
    assert.deepEqual(rowToObject(row), { commune: 'Brest', toJSON: 'x', ['__proto__']: 'y' })
    assert.equal(Object.getPrototypeOf(rowToObject(row)), Object.prototype)
    assert.deepEqual(Object.keys(build(['Quimper', null, null])), ['commune'])
  })
})

import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { timestamp3Indice } from '../../../../api/src/datasets/utils/line-indice.ts'

const year = 365.25 * 24 * 60 * 60 * 1000
const bulk = (elapsed: number, rand: number) => Array.from({ length: 1000 }, (_, i) => timestamp3Indice(elapsed, i + rand, 6))

test.describe('line indices of the rest datasets', () => {
  for (const age of [0, 1, 2.8, 2.9, 4.2, 6, 12, 22]) {
    test(`should be distinct and increasing in a dataset of ${age} years`, () => {
      for (const rand of [0, 1, 50003, 99999]) {
        const indices = bulk(age * year, rand)
        for (let i = 1; i < indices.length; i++) assert.ok(indices[i] > indices[i - 1], `${indices[i]} after ${indices[i - 1]}`)
        // the next hundredth of a second comes after the whole bulk
        assert.ok(timestamp3Indice(age * year + 10, 0, 6) > indices[999])
        // elasticsearch reads the digits of the JSON as a 64 bits integer
        assert.equal(new Set(indices.map(i => BigInt(JSON.stringify(i)))).size, 1000)
      }
    })
  }

  test('should come after the indices written before the step', () => {
    const previous = Number(Math.floor(4.2 * year / 10) + '100998')
    assert.ok(timestamp3Indice(4.2 * year + 10, 0, 6) > previous)
  })
})

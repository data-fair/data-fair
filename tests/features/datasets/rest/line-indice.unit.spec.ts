import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { timestamp3Indice, timestamp4Indice, indiceTickSize, reserveIndices, skipCollidedIndices } from '../../../../api/src/datasets/utils/line-indice.ts'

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

test.describe('timestamp4 line indices', () => {
  let n = 0
  // each test works on its own dataset id: the guard keeps its state per dataset for the whole process
  const datasetId = () => `t4-${n++}-${Math.random()}`

  test('should be the hundredths of a second times 1000 plus the rank', () => {
    assert.equal(timestamp4Indice(0, 0), 0)
    assert.equal(timestamp4Indice(12345, 7), 1234007)
    assert.equal(indiceTickSize, 1000)
  })

  test('should stay exact and below the integrity cap for a century', () => {
    const elapsed = 100 * year
    const indices = Array.from({ length: 1000 }, (_, i) => timestamp4Indice(elapsed, i))
    for (let i = 1; i < indices.length; i++) assert.equal(indices[i], indices[i - 1] + 1)
    assert.ok(indices[999] < 10 ** 16)
    assert.ok(Number.isSafeInteger(indices[999]))
  })

  test('should give a new tick its first index', () => {
    const id = datasetId()
    assert.equal(reserveIndices(id, 10_000, 10), timestamp4Indice(10_000, 0))
    assert.equal(reserveIndices(id, 20_000, 10), timestamp4Indice(20_000, 0))
  })

  test('should give successive writes in the same tick disjoint increasing ranges', () => {
    const id = datasetId()
    const first = reserveIndices(id, 10_000, 600)
    const second = reserveIndices(id, 10_000, 600)
    assert.equal(second, first + 600)
    // the second range overflows the tick: the next write of the following tick continues after it
    assert.equal(reserveIndices(id, 10_010, 1), first + 1200)
  })

  test('should run ahead for a bulk bigger than a tick and continue after it', () => {
    const id = datasetId()
    const start = reserveIndices(id, 10_000, 5000)
    assert.equal(reserveIndices(id, 10_020, 1), start + 5000)
    assert.equal(reserveIndices(id, 10_100, 1), timestamp4Indice(10_100, 0))
  })

  test('should keep the datasets apart', () => {
    const a = datasetId()
    const b = datasetId()
    reserveIndices(a, 10_000, 600)
    assert.equal(reserveIndices(b, 10_000, 1), timestamp4Indice(10_000, 0))
  })

  test('should continue in the tick after a collision, at an offset in its first half', () => {
    for (const random of [0, 0.5, 0.999]) {
      const id = datasetId()
      reserveIndices(id, 10_000, 10)
      const collided = timestamp4Indice(10_000, 3)
      skipCollidedIndices(id, collided, () => random)
      const next = reserveIndices(id, 10_000, 1)
      assert.ok(next >= timestamp4Indice(10_010, 0), `${next} in the tick after ${collided}`)
      assert.ok(next < timestamp4Indice(10_010, 500))
    }
  })

  test('should not go back when the collision is behind the last issued index', () => {
    const id = datasetId()
    const start = reserveIndices(id, 10_000, 3000)
    skipCollidedIndices(id, start, () => 0)
    assert.equal(reserveIndices(id, 10_000, 1), start + 3000)
  })
})

import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { timestamp3Indice, timestamp4Indice, indiceTickSize, reserveIndices, indiceRetryDelay, setLastIssued } from '../../../../api/src/datasets/utils/line-indice.ts'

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

  test('should wait 10 to 100ms before a retry, so that two processes retry in different ticks', () => {
    assert.equal(indiceRetryDelay(() => 0), 10)
    assert.equal(indiceRetryDelay(() => 0.999), 100)
    for (let k = 0; k < 100; k++) {
      const delay = indiceRetryDelay()
      assert.ok(Number.isInteger(delay) && delay >= 10 && delay <= 100, String(delay))
    }
  })

  test('should reserve after the last index forced by a test', () => {
    const id = datasetId()
    setLastIssued(id, timestamp4Indice(10_000, 41))
    assert.equal(reserveIndices(id, 10_000, 1), timestamp4Indice(10_000, 42))
  })
})

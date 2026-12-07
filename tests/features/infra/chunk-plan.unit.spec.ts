import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { firstChunkRows, estimateHitBytes, nextChunkRows, firstChunkQuery, nextChunkQuery, chunkDone, durationMs, iterRequestSize } from '../../../api/src/datasets/es/chunk-plan.ts'

test.describe('chunk-plan', () => {
  test('first chunk is min(1000, size)', () => {
    assert.equal(firstChunkRows(10000), 1000); assert.equal(firstChunkRows(20), 20); assert.equal(firstChunkRows(0), 0)
  })
  test('first chunk fills chunkBytes from the estimated hit weight, never below 1000 rows', () => {
    const MB = 1024 * 1024
    assert.equal(firstChunkRows(10000, 16 * MB, 668), 10000) // small rows: the whole page in one request
    assert.equal(firstChunkRows(10000, 16 * MB, 4000), 4194)
    assert.equal(firstChunkRows(10000, 16 * MB, 50000), 1000) // wide rows: the fixed first chunk
    assert.equal(firstChunkRows(10000, 16 * MB, undefined), 1000) // no estimate: the fixed first chunk
    assert.equal(firstChunkRows(20, 16 * MB, 668), 20)
  })
  test('hit weight estimate: the stored csv row, plus the envelope and the keys, doubled', () => {
    // 2 * (200 envelope + 100 csv bytes per row + (1 + 16) * 2 keys)
    assert.equal(estimateHitBytes(100 * 1000, 1000, ['a', 'b']), 668)
    assert.equal(estimateHitBytes(undefined, 1000, ['a']), undefined)
    assert.equal(estimateHitBytes(0, 1000, ['a']), undefined)
    assert.equal(estimateHitBytes(100 * 1000, 0, ['a']), undefined)
    assert.equal(estimateHitBytes(100 * 1000, undefined, ['a']), undefined)
  })
  test('next chunk targets chunkBytes from the measured bytes per row, clamped', () => {
    const MB = 1024 * 1024
    assert.equal(nextChunkRows(16 * MB, 9000, { bytes: 25 * 1024 * 1000, rows: 1000 }), 655) // 25 KB rows
    assert.equal(nextChunkRows(16 * MB, 9000, { bytes: 1 * MB, rows: 1000 }), 9000)
    assert.equal(nextChunkRows(16 * MB, 9000, { bytes: 400 * MB, rows: 1000 }), 100)
    assert.equal(nextChunkRows(16 * MB, 40, { bytes: 400 * MB, rows: 1000 }), 40)
    assert.equal(nextChunkRows(16 * MB, 9000, { bytes: 0, rows: 1000 }), 9000)
  })
  test('next chunk query chains search_after and drops total and aggs', () => {
    const first = { size: 1000, from: 0, track_total_hits: true, sort: ['_i'], aggs: { a: {} }, query: { match_all: {} } }
    const q = nextChunkQuery(first, { rowsRead: 1000, size: 655, lastSort: [999], collapsed: false, pageFrom: 0 })
    assert.deepEqual(q, { size: 655, track_total_hits: false, sort: ['_i'], query: { match_all: {} }, search_after: [999] })
    assert.equal(first.size, 1000)
  })
  test('collapsed next chunk goes by offset from the page from', () => {
    const first = { size: 1000, from: 2000, track_total_hits: true, sort: ['_i'], collapse: { field: 'g' }, aggs: { totalCollapse: {} } }
    const q = nextChunkQuery(first, { rowsRead: 1000, size: 500, lastSort: [5], collapsed: true, pageFrom: 2000 })
    assert.deepEqual(q, { size: 500, from: 3000, track_total_hits: false, sort: ['_i'], collapse: { field: 'g' } })
  })
  test('first chunk query is a copy with the first size', () => {
    const q = { size: 5000, from: 3, sort: ['_i'] }
    assert.deepEqual(firstChunkQuery(q), { size: 1000, from: 3, sort: ['_i'] })
    assert.deepEqual(firstChunkQuery(q, 5000), { size: 5000, from: 3, sort: ['_i'] })
    assert.equal(q.size, 5000)
  })
  test('chunkDone on page full or short chunk', () => {
    assert.equal(chunkDone({ rowsRead: 10000, pageSize: 10000, lastRequested: 655, lastReturned: 655 }), true)
    assert.equal(chunkDone({ rowsRead: 1300, pageSize: 10000, lastRequested: 655, lastReturned: 300 }), true)
    assert.equal(chunkDone({ rowsRead: 1655, pageSize: 10000, lastRequested: 655, lastReturned: 655 }), false)
    assert.equal(chunkDone({ rowsRead: 0, pageSize: 0, lastRequested: 0, lastReturned: 0 }), true)
  })
  test('iterRequestSize sizes the next iterHits request from the last measured one', () => {
    assert.equal(iterRequestSize(1000, 64 * 1024), 1000)
    assert.equal(iterRequestSize(1000, 64 * 1024, { bytes: 25 * 1024 * 1000, rows: 1000 }), 100)
    assert.equal(iterRequestSize(1000, 64 * 1024, { bytes: 100 * 1000, rows: 1000 }), 655)
    assert.equal(iterRequestSize(1000, 16 * 1024 * 1024, { bytes: 100 * 1000, rows: 1000 }), 1000)
    assert.equal(iterRequestSize(50, 64 * 1024, { bytes: 25 * 1024 * 50, rows: 50 }), 50)
  })
  test('durationMs', () => {
    assert.equal(durationMs('45s'), 45000); assert.equal(durationMs('500ms'), 500); assert.equal(durationMs('2m'), 120000); assert.equal(durationMs(1234), 1234)
  })
})

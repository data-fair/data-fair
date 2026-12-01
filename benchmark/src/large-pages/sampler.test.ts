import { test } from 'node:test'
import assert from 'node:assert/strict'
import { summarize } from './sampler.ts'

test('summarize: peaks, baseline from the first sample, deltas of counters', () => {
  const s = summarize([
    { t: 0, heapUsed: 100, request: 0, parent: 100, tripped: 2, youngGc: 10, oldGc: 1 },
    { t: 50, heapUsed: 900, request: 500, parent: 950, tripped: 3, youngGc: 14, oldGc: 1 },
    { t: 100, heapUsed: 300, request: 0, parent: 300, tripped: 3, youngGc: 15, oldGc: 2 }
  ])
  assert.deepEqual(s, { heapBase: 100, heapPeak: 900, requestPeak: 500, parentPeak: 950, trips: 1, youngGc: 5, oldGc: 1, dead: false })
})

test('summarize: a dead sample marks the run dead', () => {
  assert.equal(summarize([{ t: 0, heapUsed: 1, request: 0, parent: 1, tripped: 0, youngGc: 0, oldGc: 0 }, { t: 50, dead: true }]).dead, true)
})

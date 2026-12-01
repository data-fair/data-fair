import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runOutcome, startPoints, median } from './run.ts'
import type { PageResult } from './variants.ts'
import type { NodeSummary } from './sampler.ts'

const aliveNode: NodeSummary = { heapBase: 1, heapPeak: 2, requestPeak: 0, inflightPeak: 0, parentPeak: 0, trips: 0, youngGc: 0, oldGc: 0, dead: false, pollErrors: 0 }

test('runOutcome priorities', () => {
  const ok = { outcome: 'ok' } as PageResult
  const tooMany = { outcome: '429' } as PageResult
  const failed = { outcome: 'error' } as PageResult
  assert.equal(runOutcome([ok, tooMany], aliveNode, false), '429')
  assert.equal(runOutcome([failed, tooMany], aliveNode, false), '429')
  assert.equal(runOutcome([ok, failed], aliveNode, false), 'error')
  assert.equal(runOutcome([ok], { ...aliveNode, dead: true }, false), 'OOM')
  assert.equal(runOutcome([ok], { ...aliveNode, dead: true }, true), 'data-node')
  assert.equal(runOutcome([ok, ok], aliveNode, false), 'ok')
})

test('startPoints are distinct and leave room for a page', () => {
  const p = startPoints(16, 50000, 10000)
  assert.equal(new Set(p).size, 16)
  assert.ok(p.every(x => x >= 0 && x + 10000 <= 50000))
  assert.deepEqual(startPoints(1, 12000, 10000), [0])
  assert.throws(() => startPoints(2, 10000, 10000))
})

test('median', () => {
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([1, 2, 3, 4]), 2.5)
  assert.equal(median([]), 0)
})

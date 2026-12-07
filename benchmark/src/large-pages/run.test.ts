import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runOutcome, startPoints, median, deathCause, shouldReset, parseInspect, hasOutOfMemoryError, isHung, worstErrorType } from './run.ts'
import type { PageResult } from './variants.ts'
import type { NodeSummary } from './sampler.ts'

const aliveNode: NodeSummary = { heapBase: 1, heapPeak: 2, requestPeak: 0, inflightPeak: 0, parentPeak: 0, trips: 0, youngGc: 0, oldGc: 0, dead: false, pollErrors: 0, samples: 10, maxGapMs: 60 }

const up = { running: true, oomKilled: false, oomInLogs: false }

test('runOutcome priorities', () => {
  const ok = { outcome: 'ok' } as PageResult
  const tooMany = { outcome: '429' } as PageResult
  const failed = { outcome: 'error' } as PageResult
  assert.equal(runOutcome([ok, tooMany], aliveNode, false, up), '429')
  assert.equal(runOutcome([failed, tooMany], aliveNode, false, up), '429')
  assert.equal(runOutcome([ok, failed], aliveNode, false, up), 'error')
  assert.equal(runOutcome([ok], { ...aliveNode, dead: true }, true, { ...up, running: false }), 'data-node')
  assert.equal(runOutcome([ok, ok], aliveNode, false, up), 'ok')
})

test('runOutcome: OOM only with a stopped container or an OutOfMemoryError in its logs', () => {
  const ok = { outcome: 'ok' } as PageResult
  const dead = { ...aliveNode, dead: true }
  assert.equal(runOutcome([ok], dead, false, { ...up, running: false }), 'OOM')
  assert.equal(runOutcome([ok], dead, false, { ...up, oomInLogs: true }), 'OOM')
  assert.equal(runOutcome([ok], dead, false, { ...up, oomKilled: true }), 'OOM')
  assert.equal(runOutcome([ok], aliveNode, false, { ...up, oomInLogs: true }), 'OOM')
  // the sampler lost the connection but the container runs and its logs are clean
  assert.equal(runOutcome([ok], dead, false, up), 'error')
})

test('isHung and worstErrorType', () => {
  const page = (outcome: PageResult['outcome'], errorType?: string) => ({ outcome, errorType }) as PageResult
  assert.equal(isHung([page('ok'), page('error', 'timeout')]), true)
  assert.equal(isHung([page('error', 'connection')]), true)
  assert.equal(isHung([page('error', 'short-page'), page('429', 'circuit_breaking_exception')]), false)
  assert.equal(worstErrorType([page('ok')]), undefined)
  assert.equal(worstErrorType([page('error', 'timeout'), page('429', 'circuit_breaking_exception')]), 'circuit_breaking_exception')
  assert.equal(worstErrorType([page('error', 'timeout')]), 'timeout')
})

test('deathCause describes the containers', () => {
  const gone = { running: false, exitCode: 127, oomKilled: false, oomInLogs: true }
  const alive = { running: true, exitCode: 0, oomKilled: false, oomInLogs: false }
  assert.equal(deathCause(gone, null, null), 'exit 127, OutOfMemoryError in logs')
  assert.equal(deathCause(alive, null, 'connection lost'), 'running, connection lost')
  assert.equal(deathCause(alive, gone, null), 'running, data node: exit 127, OutOfMemoryError in logs')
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

test('parseInspect reads a running and an exited container', () => {
  assert.deepEqual(parseInspect('true 0 false\n'), { running: true, exitCode: 0, oomKilled: false })
  assert.deepEqual(parseInspect('false 127 false\n'), { running: false, exitCode: 127, oomKilled: false })
  assert.deepEqual(parseInspect('false 137 true\n'), { running: false, exitCode: 137, oomKilled: true })
})

test('hasOutOfMemoryError ignores the JVM flag of the startup line', () => {
  const startup = '{"message":"JVM arguments [-Xms1g, -Xmx1g, -XX:+HeapDumpOnOutOfMemoryError, -XX:HeapDumpPath=data]"}'
  assert.equal(hasOutOfMemoryError(startup), false)
  assert.equal(hasOutOfMemoryError(startup + '\nException in thread "elasticsearch[x]" java.lang.OutOfMemoryError: Java heap space\n'), true)
})

test('shouldReset: an OOM seen only in the logs of a live node still resets', () => {
  assert.equal(shouldReset('OOM', aliveNode, true, false), true)
  assert.equal(shouldReset('error', { ...aliveNode, dead: true }, true, false), true)
  assert.equal(shouldReset('error', aliveNode, true, true), true)
  assert.equal(shouldReset('ok', aliveNode, false, false), true)
  assert.equal(shouldReset('429', aliveNode, true, false), false)
  assert.equal(shouldReset('ok', aliveNode, true, false), false)
})

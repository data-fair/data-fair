import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { poolSnapshot, PeakTracker } from '../../../api/src/datasets/es/pool-metrics.ts'

const fakeClient = () => {
  const a = { running: 1, pending: 2, queued: 3, connected: 4, free: 5, size: 9 }
  const b = { running: 0, pending: 0, queued: 0, connected: 1, free: 1, size: 0 }
  return {
    a,
    b,
    client: {
      connectionPool: {
        connections: [
          { url: new URL('http://es1:9200'), pool: { stats: a } },
          { url: new URL('http://es2:9200'), pool: { stats: b } }
        ]
      }
    }
  }
}

test.describe('elasticsearch pool metrics', () => {
  test('poolSnapshot returns one entry per node', () => {
    const { client } = fakeClient()
    assert.deepEqual(poolSnapshot(client), [
      { node: 'es1:9200', running: 1, pending: 2, queued: 3, connected: 4, free: 5 },
      { node: 'es2:9200', running: 0, pending: 0, queued: 0, connected: 1, free: 1 }
    ])
  })

  test('PeakTracker keeps maxima since the last take and restarts from the latest sample', () => {
    const { client, a } = fakeClient()
    const tracker = new PeakTracker()
    for (const running of [3, 9, 4]) {
      a.running = running
      tracker.sample(poolSnapshot(client))
    }
    assert.equal(tracker.take().get('es1:9200')?.running, 9)
    assert.equal(tracker.take().get('es1:9200')?.running, 4)
  })
})

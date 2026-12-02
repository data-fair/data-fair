// metrics of the Elasticsearch connection pool, per coordination node (no #config import: unit-testable)
import { Gauge } from 'prom-client'
import type { Client } from '@elastic/elasticsearch'

export type PoolEntry = { node: string, running: number, pending: number, queued: number, connected: number, free: number }

export const poolSnapshot = (client: { connectionPool: { connections: any[] } }): PoolEntry[] => {
  return client.connectionPool.connections.map((connection: any) => {
    const stats = connection.pool.stats
    return {
      node: connection.url.host as string,
      running: stats.running,
      pending: stats.pending,
      queued: stats.queued,
      connected: stats.connected,
      free: stats.free
    }
  })
}

export class PeakTracker {
  private peaks = new Map<string, { running: number, queued: number }>()
  private latest = new Map<string, { running: number, queued: number }>()

  sample (snap: PoolEntry[]): void {
    for (const { node, running, queued } of snap) {
      this.latest.set(node, { running, queued })
      const peak = this.peaks.get(node)
      if (!peak) this.peaks.set(node, { running, queued })
      else {
        peak.running = Math.max(peak.running, running)
        peak.queued = Math.max(peak.queued, queued)
      }
    }
  }

  take (): Map<string, { running: number, queued: number }> {
    const result = this.peaks
    this.peaks = new Map()
    for (const [node, value] of this.latest) this.peaks.set(node, { ...value })
    return result
  }
}

const tracker = new PeakTracker()
let currentClient: Client | undefined
let currentLimit = 256
let started = false
const gauges: Gauge[] = [] // keeps the registered gauges referenced

export const startEsPoolMetrics = (client: Client, limit: number): void => {
  currentClient = client
  currentLimit = limit
  if (started) return
  started = true

  gauges.push(new Gauge({
    name: 'df_es_pool',
    help: 'Elasticsearch connection pool state per coordination node',
    labelNames: ['node', 'state'],
    collect () {
      this.reset()
      if (!currentClient) return
      for (const entry of poolSnapshot(currentClient as any)) {
        for (const state of ['running', 'pending', 'queued', 'connected', 'free'] as const) {
          this.set({ node: entry.node, state }, entry[state])
        }
        this.set({ node: entry.node, state: 'limit' }, currentLimit)
      }
    }
  }))

  gauges.push(new Gauge({
    name: 'df_es_pool_peak',
    help: 'Elasticsearch connection pool peaks per coordination node since the previous scrape',
    labelNames: ['node', 'state'],
    collect () {
      this.reset()
      for (const [node, peak] of tracker.take()) {
        this.set({ node, state: 'running' }, peak.running)
        this.set({ node, state: 'queued' }, peak.queued)
      }
    }
  }))

  setInterval(() => {
    if (currentClient) tracker.sample(poolSnapshot(currentClient as any))
  }, 1000).unref()
}

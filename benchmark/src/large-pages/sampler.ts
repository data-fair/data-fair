// Samples the coordinating node's heap, breakers and GC counters (default every 50 ms).

import { esJson } from './es-http.ts'

export type Sample =
  { t: number, heapUsed: number, request: number, parent: number, tripped: number, youngGc: number, oldGc: number } |
  { t: number, dead: true }

export type NodeSummary = { heapBase: number, heapPeak: number, requestPeak: number, parentPeak: number, trips: number, youngGc: number, oldGc: number, dead: boolean }

type LiveSample = Exclude<Sample, { dead: true }>

export function summarize (samples: Sample[]): NodeSummary {
  const live = samples.filter((s): s is LiveSample => !('dead' in s))
  const dead = samples.some(s => 'dead' in s)
  if (!live.length) return { heapBase: 0, heapPeak: 0, requestPeak: 0, parentPeak: 0, trips: 0, youngGc: 0, oldGc: 0, dead }
  const first = live[0]
  const last = live[live.length - 1]
  return {
    heapBase: first.heapUsed,
    heapPeak: Math.max(...live.map(s => s.heapUsed)),
    requestPeak: Math.max(...live.map(s => s.request)),
    parentPeak: Math.max(...live.map(s => s.parent)),
    trips: last.tripped - first.tripped,
    youngGc: last.youngGc - first.youngGc,
    oldGc: last.oldGc - first.oldGc,
    dead
  }
}

async function poll (base: string, coordId: string, t: number): Promise<LiveSample> {
  const res = await esJson(base, 'GET', `/_nodes/${coordId}/stats/jvm,breaker`)
  const node = res.nodes[coordId]
  const breakers = node.breakers as Record<string, { estimated_size_in_bytes: number, tripped: number }>
  const gc = node.jvm.gc.collectors
  return {
    t,
    heapUsed: node.jvm.mem.heap_used_in_bytes,
    request: breakers.request.estimated_size_in_bytes,
    parent: breakers.parent.estimated_size_in_bytes,
    tripped: Object.values(breakers).reduce((sum, b) => sum + b.tripped, 0),
    youngGc: gc.young.collection_count,
    oldGc: gc.old.collection_count
  }
}

export function startSampler (base: string, coordId: string, intervalMs = 50): { stop (): Promise<Sample[]> } {
  const samples: Sample[] = []
  const t0 = performance.now()
  const state = { stopping: false }
  const loop = (async () => {
    while (!state.stopping) {
      const started = performance.now()
      const t = Math.round(started - t0)
      try {
        samples.push(await poll(base, coordId, t))
      } catch {
        samples.push({ t, dead: true })
        return
      }
      const wait = intervalMs - (performance.now() - started)
      if (wait > 0 && !state.stopping) await new Promise(resolve => setTimeout(resolve, wait))
    }
  })()
  return {
    async stop () {
      state.stopping = true
      try { await loop } catch { /* the loop never rejects */ }
      return samples
    }
  }
}

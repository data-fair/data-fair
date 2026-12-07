// Samples the coordinating node's heap, breakers and GC counters (default every 50 ms).

import { esJson } from './es-http.ts'

export type Sample =
  { t: number, heapUsed: number, request: number, inflight: number, parent: number, tripped: number, youngGc: number, oldGc: number } |
  { t: number, dead: true } |
  { t: number, error: string }

export type NodeSummary = { heapBase: number, heapPeak: number, requestPeak: number, inflightPeak: number, parentPeak: number, trips: number, youngGc: number, oldGc: number, dead: boolean, pollErrors: number, samples: number, maxGapMs: number }

type LiveSample = Exclude<Sample, { dead: true } | { error: string }>

export function summarize (samples: Sample[]): NodeSummary {
  const live = samples.filter((s): s is LiveSample => !('dead' in s) && !('error' in s))
  const pollErrors = samples.filter(s => 'error' in s).length
  const dead = samples.some(s => 'dead' in s)
  // the largest interval between consecutive samples: a sampler starved by a busy client shows here
  let maxGapMs = 0
  for (let i = 1; i < samples.length; i++) maxGapMs = Math.max(maxGapMs, samples[i].t - samples[i - 1].t)
  const count = samples.length
  if (!live.length) return { heapBase: 0, heapPeak: 0, requestPeak: 0, inflightPeak: 0, parentPeak: 0, trips: 0, youngGc: 0, oldGc: 0, dead, pollErrors, samples: count, maxGapMs }
  const first = live[0]
  const last = live[live.length - 1]
  return {
    heapBase: first.heapUsed,
    heapPeak: Math.max(...live.map(s => s.heapUsed)),
    requestPeak: Math.max(...live.map(s => s.request)),
    inflightPeak: Math.max(...live.map(s => s.inflight)),
    parentPeak: Math.max(...live.map(s => s.parent)),
    trips: last.tripped - first.tripped,
    youngGc: last.youngGc - first.youngGc,
    oldGc: last.oldGc - first.oldGc,
    dead,
    pollErrors,
    samples: count,
    maxGapMs
  }
}

const POLL_TIMEOUT_MS = 2000
const DEAD_CODES = ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']

// A rejected fetch caused by a closed connection, as opposed to an error status or a timeout.
function isConnectionFailure (err: unknown): boolean {
  if (!(err instanceof TypeError)) return false
  const code = (err.cause as { code?: string } | undefined)?.code
  return code !== undefined && DEAD_CODES.includes(code)
}

async function poll (base: string, coordId: string, t: number): Promise<LiveSample> {
  const res = await esJson(base, 'GET', `/_nodes/${coordId}/stats/jvm,breaker`, undefined, POLL_TIMEOUT_MS)
  const node = res.nodes[coordId]
  const breakers = node.breakers as Record<string, { estimated_size_in_bytes: number, tripped: number }>
  // a renamed breaker must fail loudly, not read as 0
  for (const key of ['request', 'parent', 'in_flight_requests']) {
    if (!breakers[key]) throw new Error(`breaker ${key} missing from the node stats`)
  }
  const gc = node.jvm.gc.collectors
  return {
    t,
    heapUsed: node.jvm.mem.heap_used_in_bytes,
    request: breakers.request.estimated_size_in_bytes,
    inflight: breakers.in_flight_requests.estimated_size_in_bytes,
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
      } catch (err) {
        if (isConnectionFailure(err)) {
          samples.push({ t, dead: true })
          return
        }
        samples.push({ t, error: (err as Error).message })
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

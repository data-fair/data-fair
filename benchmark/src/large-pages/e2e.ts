// End to end large pages: pages read through a data-fair process pointed at the benchmark cluster.
// Pure helpers: the connection model, `k`, page outcomes, data-fair's /metrics.

// N = coordination heap × the share given to responses / (processes × k × bytes of a chunk)
export function modelConnections (opts: { coordHeapBytes: number, budgetShare: number, k: number, chunkBytes: number, processes: number }): number {
  return Math.floor(opts.coordHeapBytes * opts.budgetShare / (opts.processes * opts.k * opts.chunkBytes))
}

// k, heap held by the coordination node per running request per byte of chunk, seen two ways
export function kEstimates (opts: { requestBreakerPeak: number, heapBase: number, heapPeak: number, runningPeak: number, chunkBytes: number }): { breaker: number, heap: number } {
  const per = opts.runningPeak * opts.chunkBytes
  return { breaker: opts.requestBreakerPeak / per, heap: (opts.heapPeak - opts.heapBase) / per }
}

export type E2ePage = { status: number, bytes: number, ms: number, error?: string }
export type E2eOutcome = 'ok' | 'timeouts' | 'shed' | 'refusals' | 'errors' | 'OOM' | 'df-oom'

// 504 (deadline), 503 (bytes budget) and 429 (ES pressure) are page outcomes, anything else an error
export function e2eOutcome (pages: E2ePage[], coordDead: boolean, dfAlive: boolean): E2eOutcome {
  if (coordDead) return 'OOM'
  if (!dfAlive) return 'df-oom'
  if (pages.some(p => p.error || ![200, 504, 503, 429].includes(p.status))) return 'errors'
  if (pages.some(p => p.status === 429)) return 'refusals'
  if (pages.some(p => p.status === 503)) return 'shed'
  if (pages.some(p => p.status === 504)) return 'timeouts'
  return 'ok'
}

export type E2eMetrics = {
  poolPeak: Record<string, { running: number, queued: number }>
  errors: Record<string, number>
  chunksSum: number
  chunksCount: number
  bytesHeld: number
  bytesRefused: number
  cpuSeconds: number
  eventLoopLagP99: number
}

const LINE = /^([a-zA-Z_:][\w:]*)(?:\{(.*)\})?\s+(\S+)$/
const LABEL = /(\w+)="((?:[^"\\]|\\.)*)"/g

// Prometheus text format; a missing df_* family reads as 0, so the base commit's process is scraped the same way
export function parseMetrics (text: string): E2eMetrics {
  const m: E2eMetrics = { poolPeak: {}, errors: {}, chunksSum: 0, chunksCount: 0, bytesHeld: 0, bytesRefused: 0, cpuSeconds: 0, eventLoopLagP99: 0 }
  for (const line of text.split('\n')) {
    const match = LINE.exec(line.trim())
    if (!match) continue
    const [, name, rawLabels, rawValue] = match
    const labels: Record<string, string> = {}
    for (const [, k, v] of (rawLabels ?? '').matchAll(LABEL)) labels[k] = v
    const value = Number(rawValue)
    switch (name) {
      case 'df_es_pool_peak':
        if (labels.state === 'running' || labels.state === 'queued') (m.poolPeak[labels.node] ??= { running: 0, queued: 0 })[labels.state] = value
        break
      case 'df_es_errors_total': m.errors[labels.status] = value; break
      case 'df_lines_chunks_sum': m.chunksSum = value; break
      case 'df_lines_chunks_count': m.chunksCount = value; break
      case 'df_read_bytes_held': m.bytesHeld = value; break
      case 'df_read_bytes_refused_total': m.bytesRefused += value; break
      case 'process_cpu_seconds_total': m.cpuSeconds = value; break
      case 'nodejs_eventloop_lag_p99_seconds': m.eventLoopLagP99 = value; break
    }
  }
  return m
}

// the counters of a run; the pool peaks (reset on collect) and the gauges are the `after` scrape's
export function diffMetrics (before: E2eMetrics, after: E2eMetrics): E2eMetrics {
  const errors: Record<string, number> = {}
  for (const [status, n] of Object.entries(after.errors)) errors[status] = n - (before.errors[status] ?? 0)
  return {
    ...after,
    errors,
    chunksSum: after.chunksSum - before.chunksSum,
    chunksCount: after.chunksCount - before.chunksCount,
    bytesRefused: after.bytesRefused - before.bytesRefused,
    cpuSeconds: after.cpuSeconds - before.cpuSeconds
  }
}

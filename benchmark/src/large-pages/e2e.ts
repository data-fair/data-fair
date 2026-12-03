// End to end large pages: pages read through a data-fair process pointed at the benchmark cluster.
// Pure helpers: the connection model, `k`, page outcomes, data-fair's /metrics; then the seeding and reading.

import type { AxiosInstance } from 'axios'
import { esJson } from './es-http.ts'
import { generateRow } from './rows.ts'
import { coordNodeId } from './cluster.ts'
import { containerEvidence, deathCause, median } from './run.ts'
import { startSampler, summarize } from './sampler.ts'
import type { NodeSummary } from './sampler.ts'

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
export type E2eOutcome = 'ok' | 'timeouts' | 'shed' | 'refusals' | 'errors' | 'OOM' | 'data-node' | 'df-oom'

// one run of a ladder level: pages by status (0: no status), latency of the 200s, data-fair's pool and
// chunks, the coordination node's peaks, k (below the cap only), CPU of both sides
export type E2eRun = {
  outcome: E2eOutcome
  statuses: Record<string, number>
  msMedian: number
  msP95: number
  runningPeak: number
  queuedPeak: number
  chunksPerPage: number
  heapPeakMb: number
  requestPeakMb: number
  k?: { breaker: number, heap: number }
  dfCpuS: number
  loopLagMs: number
  coordCpuS: number
  note?: string
}
export type E2eCell = { label: string, rowBytes: number, size: number, format: string, concurrency: number, runs: E2eRun[] }

// 504 (deadline), 503 (bytes budget) and 429 (ES pressure) are page outcomes, anything else an error
export function e2eOutcome (pages: E2ePage[], coordDead: boolean, dfAlive: boolean, dataDead = false): E2eOutcome {
  if (coordDead) return 'OOM'
  if (dataDead) return 'data-node'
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

const MiB = 1024 ** 2

// nearest rank
export function p95 (values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil(0.95 * sorted.length) - 1]
}

export function e2eRunRecord (opts: { pages: E2ePage[], metrics: E2eMetrics, node: NodeSummary, coordCpuMs: number, coordDead: boolean, dataDead?: boolean, dfAlive: boolean, chunkBytes: number, deathCause?: string }): E2eRun {
  const { pages, metrics, node } = opts
  const statuses: Record<string, number> = {}
  for (const p of pages) statuses[p.status] = (statuses[p.status] ?? 0) + 1
  const okMs = pages.filter(p => p.status === 200).map(p => p.ms)
  const pools = Object.values(metrics.poolPeak)
  const runningPeak = Math.max(0, ...pools.map(p => p.running))
  const queuedPeak = Math.max(0, ...pools.map(p => p.queued))
  const errors: Record<string, number> = {}
  for (const p of pages) if (p.error) errors[p.error] = (errors[p.error] ?? 0) + 1
  // failed polls leave the heap and breaker columns empty: say so rather than show zeros
  if (node.pollErrors) errors['sampler poll errors'] = node.pollErrors
  // the containers' evidence (exit code, OOMKilled, OutOfMemoryError in logs) of a dead node
  const note = [...(opts.deathCause ? [`death: ${opts.deathCause}`] : []), ...Object.entries(errors).map(([e, n]) => `${e} x${n}`)].join(', ')
  return {
    outcome: e2eOutcome(pages, opts.coordDead, opts.dfAlive, opts.dataDead),
    statuses,
    msMedian: median(okMs),
    msP95: p95(okMs),
    runningPeak,
    queuedPeak,
    chunksPerPage: metrics.chunksCount ? metrics.chunksSum / metrics.chunksCount : 0,
    heapPeakMb: node.heapPeak / MiB,
    requestPeakMb: node.requestPeak / MiB,
    // k is read where every running request had its connection: once requests queue, the pool caps it
    k: queuedPeak === 0 && runningPeak > 0
      ? kEstimates({ requestBreakerPeak: node.requestPeak, heapBase: node.heapBase, heapPeak: node.heapPeak, runningPeak, chunkBytes: opts.chunkBytes })
      : undefined,
    dfCpuS: metrics.cpuSeconds,
    loopLagMs: metrics.eventLoopLagP99 * 1000,
    coordCpuS: opts.coordCpuMs / 1000,
    ...(note ? { note } : {})
  }
}

// ---- seeding and reading through data-fair ----

export function e2eDatasetId (rowBytes: number): string {
  return `lp-e2e-${rowBytes >= 1000 ? `${Math.round(rowBytes / 1000)}k` : rowBytes}`
}

// the row without its `_`-prefixed keys: data-fair computes its own
export function stripInternal (row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([k]) => !k.startsWith('_')))
}

// the columns of `generateRow`, typed by their prefix (num0, num2… are decimals, num1, num3… integers)
export function e2eSchema (rowBytes: number): any[] {
  return Object.keys(stripInternal(generateRow(0, rowBytes))).map(key => {
    if (key === 'geometry') return { key, type: 'string', 'x-refersTo': 'https://purl.org/geojson/vocab#geometry' }
    if (key.startsWith('num')) return { key, type: Number(key.slice(3)) % 2 ? 'integer' : 'number' }
    if (key.startsWith('date')) return { key, type: 'string', format: 'date' }
    return { key, type: 'string' }
  })
}

const SEED_BATCH = 200
const FINALIZE_TIMEOUT_S = 1800

// a REST dataset `lp-e2e-<size>` of `rows` rows, history off; skipped when it already has them
export async function seedE2e (ax: AxiosInstance, rowBytes: number, rows: number): Promise<string> {
  const id = e2eDatasetId(rowBytes)
  const count = async () => {
    try {
      const { data } = await ax.get(`/api/v1/datasets/${id}`)
      return { status: data.status as string, count: (data.count ?? 0) as number }
    } catch (err: any) {
      if ((err.response?.status ?? err.status) === 404) return null
      throw err
    }
  }
  // the lines are read too: a recreated cluster lost the index while mongo still counts the rows
  const indexed = async () => {
    try {
      return (await ax.get(`/api/v1/datasets/${id}/lines`, { params: { size: 0 } })).data.total as number
    } catch {
      return -1
    }
  }
  const existing = await count()
  if (existing?.status === 'finalized' && existing.count === rows && await indexed() === rows) {
    log(`${id} already has ${rows} rows`)
    return id
  }
  if (existing) await ax.delete(`/api/v1/datasets/${id}`)
  await ax.put(`/api/v1/datasets/${id}`, { isRest: true, title: id, rest: { history: false }, schema: e2eSchema(rowBytes) })
  for (let start = 0; start < rows; start += SEED_BATCH) {
    const batch = []
    for (let i = start; i < Math.min(rows, start + SEED_BATCH); i++) batch.push(stripInternal(generateRow(i, rowBytes)))
    await ax.post(`/api/v1/datasets/${id}/_bulk_lines`, batch, { maxBodyLength: Infinity, maxContentLength: Infinity })
    if ((start / SEED_BATCH) % 20 === 0) log(`${id}: ${start + batch.length}/${rows} rows sent`)
  }
  for (let s = 0; s < FINALIZE_TIMEOUT_S; s++) {
    const state = await count()
    // the status flips to finalized while the worker still indexes the bulk backlog: wait for the count too
    if (state?.status === 'finalized' && state.count >= rows) {
      log(`${id} ready (${state.count} rows)`)
      return id
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error(`${id} did not finalize within ${FINALIZE_TIMEOUT_S}s`)
}

// one page: the body is counted while read, never kept; any failure to get a status is a page error
export async function fetchE2ePage (url: string, cookie: string, timeoutMs: number): Promise<E2ePage> {
  const t0 = performance.now()
  let status = 0
  let bytes = 0
  try {
    const res = await fetch(url, { headers: { cookie, 'x-cache-bypass': '1' }, signal: AbortSignal.timeout(timeoutMs) })
    status = res.status
    if (res.body) {
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
      }
    }
    return { status, bytes, ms: Math.round(performance.now() - t0) }
  } catch (err: any) {
    const error = err.name === 'TimeoutError' ? 'timeout' : (err.cause?.code ?? err.code ?? err.message)
    return { status: 0, bytes, ms: Math.round(performance.now() - t0), error }
  }
}

export async function coordCpuMillis (esUrl: string, nodeId: string): Promise<number> {
  const res = await esJson(esUrl, 'GET', `/_nodes/${nodeId}/stats/process`, undefined, 5000)
  return res.nodes[nodeId].process.cpu.total_in_millis
}

export async function scrapeMetrics (observerUrl: string): Promise<E2eMetrics> {
  const res = await fetch(`${observerUrl}/metrics`, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`${observerUrl}/metrics answered ${res.status}`)
  return parseMetrics(await res.text())
}

// the process answers at all: its ping also reports Elasticsearch, a 500 there is not a dead process
export async function processAlive (apiBase: string): Promise<boolean> {
  try {
    const res = await fetch(`${apiBase}/api/v1/ping`, { signal: AbortSignal.timeout(10_000) })
    await res.arrayBuffer()
    return true
  } catch {
    return false
  }
}

export type LadderOptions = {
  ax: any // the setup.ts instance: its interceptor re-logs on 401, its cookie jar gives the session cookie
  apiBase: string
  observerUrl: string
  esUrl: string
  coordContainer: string
  dataContainer: string
  label: string
  rowBytes: number
  size: number
  format: string
  concurrency: number[]
  runs: number
  chunkBytes: number
  onCell: (cell: E2eCell) => void
}

const PAGE_TIMEOUT_MS = 90_000

// The ladder of one dataset. Stops after a level where a node or data-fair died: a coordination OOM
// leaves the cluster to recreate (`down`, `up`, then `e2e-seed` again), a dead data node to restart.
export async function runE2eLadder (opts: LadderOptions): Promise<E2eCell[]> {
  const id = e2eDatasetId(opts.rowBytes)
  const url = `${opts.apiBase}/api/v1/datasets/${id}/lines?size=${opts.size}&format=${opts.format}`
  const coordId = await coordNodeId(opts.esUrl)
  const cells: E2eCell[] = []
  for (const level of opts.concurrency) {
    const cell: E2eCell = { label: opts.label, rowBytes: opts.rowBytes, size: opts.size, format: opts.format, concurrency: level, runs: [] }
    let dead = false
    for (let r = 0; r < opts.runs && !dead; r++) {
      await new Promise(resolve => setTimeout(resolve, 2000))
      // a cheap authenticated call first: the setup interceptor renews an expired session
      await opts.ax.get(`/api/v1/datasets/${id}`)
      const cookie = opts.ax.cookieJar.getCookieStringSync(opts.apiBase)
      // the only scrapes of this process: df_es_pool_peak resets on collect
      const before = await scrapeMetrics(opts.observerUrl)
      const cpuBefore = await coordCpuMillis(opts.esUrl, coordId)
      const sampler = startSampler(opts.esUrl, coordId)
      const pages = await Promise.all(Array.from({ length: level }, () => fetchE2ePage(url, cookie, PAGE_TIMEOUT_MS)))
      const node = summarize(await sampler.stop())
      const coord = await containerEvidence(opts.coordContainer)
      const coordDead = !coord.running || coord.oomKilled || coord.oomInLogs
      const data = await containerEvidence(opts.dataContainer)
      // not its logs: they outlive a `docker start`, and ES exits on an OutOfMemoryError
      const dataDead = !data.running || data.oomKilled
      const dfAlive = await processAlive(opts.apiBase)
      const after = dfAlive ? await scrapeMetrics(opts.observerUrl) : before
      const cpuAfter = coordDead ? cpuBefore : await coordCpuMillis(opts.esUrl, coordId)
      const run = e2eRunRecord({ pages, metrics: diffMetrics(before, after), node, coordCpuMs: cpuAfter - cpuBefore, coordDead, dataDead, dfAlive, chunkBytes: opts.chunkBytes, ...(coordDead || dataDead ? { deathCause: deathCause(coord, data, null) } : {}) })
      cell.runs.push(run)
      dead = run.outcome === 'OOM' || run.outcome === 'data-node' || run.outcome === 'df-oom'
    }
    cells.push(cell)
    opts.onCell(cell)
    if (dead) break
  }
  return cells
}

export const log = (line: string) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${line}`)

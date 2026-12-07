// Run matrix: for each variant, concurrent 10000-row pages at rising concurrency against the coordinating node.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { esJson } from './es-http.ts'
import { clusterDown, clusterUp, coordNodeId, coordUrl, dataNodeAlive, loadIndex } from './cluster.ts'
import type { EsVersion } from './cluster.ts'
import { startSampler, summarize } from './sampler.ts'
import type { NodeSummary } from './sampler.ts'
import { fetchPage } from './variants.ts'
import type { PageResult, Variant } from './variants.ts'
import { indexName } from './rows.ts'

const execFileAsync = promisify(execFile)

export type RunResult = {
  outcome: 'ok' | '429' | 'OOM' | 'data-node' | 'error'
  pageMsMedian: number
  bytes: number
  node: NodeSummary
  chunkBytes: number[]
  // the most severe page's error type (circuit_breaking_exception, timeout, connection...)
  errorType?: string
  // what the containers looked like when a node was lost or stuck, see `deathCause`
  deathCause?: string
  // CPU time (user + system) the benchmark client spent during the run
  clientCpuMs: number
}
export type Cell = { es: EsVersion, rowBytes: number, variant: Variant, concurrency: number, runs: RunResult[] }

const PAGE_SIZE = 10_000

export function median (values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export type ContainerEvidence = { running: boolean, exitCode: number | null, oomKilled: boolean, oomInLogs: boolean }

// OOM only when the coordinating container is gone or says so; a sampler that lost the connection
// to a container that still runs and shows no OutOfMemoryError is a plain error.
export function runOutcome (pages: PageResult[], node: NodeSummary, dataNodeTripped: boolean, coord: Pick<ContainerEvidence, 'running' | 'oomKilled' | 'oomInLogs'>): RunResult['outcome'] {
  if (dataNodeTripped) return 'data-node'
  if (!coord.running || coord.oomKilled || coord.oomInLogs) return 'OOM'
  if (node.dead) return 'error'
  if (pages.some(p => p.outcome === '429')) return '429'
  if (pages.some(p => p.outcome === 'error')) return 'error'
  return 'ok'
}

// Any lost, stuck or OOM node is replaced before the next run: an OutOfMemoryError stays in the log tail
// and would otherwise condemn every later run of a node that still answers.
export function shouldReset (outcome: RunResult['outcome'], node: NodeSummary, dataAlive: boolean, hung: boolean): boolean {
  return node.dead || !dataAlive || hung || outcome === 'OOM'
}

export function worstErrorType (pages: PageResult[]): string | undefined {
  const withType = pages.filter(p => p.errorType)
  return (withType.find(p => p.outcome === '429') ?? withType[0])?.errorType
}

// A run whose pages timed out or lost their connection leaves a coordinating node that cannot be trusted
export function isHung (pages: PageResult[]): boolean {
  return pages.some(p => p.outcome === 'error' && (p.errorType === 'timeout' || p.errorType === 'connection'))
}

const describeContainer = (e: ContainerEvidence) =>
  [e.running ? 'running' : `exit ${e.exitCode}`, ...(e.oomKilled ? ['OOMKilled'] : []), ...(e.oomInLogs ? ['OutOfMemoryError in logs'] : [])].join(', ')

// e.g. `exit 127, OutOfMemoryError in logs` or `running, connection lost`; the data node is named only when it is the lost one
export function deathCause (coord: ContainerEvidence, data: ContainerEvidence | null, reason: string | null): string {
  const parts = [describeContainer(coord)]
  if (reason) parts.push(reason)
  if (data) parts.push(`data node: ${describeContainer(data)}`)
  return parts.join(', ')
}

// `_i` values to search after: the page then covers the next `pageSize` rows, all inside the index.
export function startPoints (clients: number, rows: number, pageSize: number): number[] {
  const span = rows - pageSize - 1
  if (span < 0 || span < clients - 1) throw new Error(`${rows} rows are too few for ${clients} distinct pages of ${pageSize}`)
  if (clients === 1) return [0]
  return Array.from({ length: clients }, (_, k) => Math.floor(k * span / (clients - 1)))
}

const short = (v: EsVersion) => v.replace('.', '')

// `docker inspect -f '{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}'`
export function parseInspect (out: string): Pick<ContainerEvidence, 'running' | 'exitCode' | 'oomKilled'> {
  const [running, exitCode, oomKilled] = out.trim().split(/\s+/)
  return { running: running === 'true', exitCode: Number(exitCode), oomKilled: oomKilled === 'true' }
}

// The JVM flag -XX:+HeapDumpOnOutOfMemoryError is in the startup line of every ES log: only the exception class counts.
export function hasOutOfMemoryError (logs: string): boolean {
  return logs.includes('java.lang.OutOfMemoryError')
}

export async function containerEvidence (name: string): Promise<ContainerEvidence> {
  const evidence: ContainerEvidence = { running: false, exitCode: null, oomKilled: false, oomInLogs: false }
  try {
    const { stdout } = await execFileAsync('docker', ['inspect', '-f', '{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}', name])
    Object.assign(evidence, parseInspect(stdout))
  } catch { /* absent container: not running */ }
  try {
    // the JVM writes to both streams of the container
    const { stdout, stderr } = await execFileAsync('docker', ['logs', '--tail', '200', name], { maxBuffer: 16 * 1024 * 1024 })
    evidence.oomInLogs = hasOutOfMemoryError(stdout + stderr)
  } catch { /* no logs */ }
  return evidence
}

async function heapUsed (base: string, coordId: string): Promise<number> {
  const res = await esJson(base, 'GET', `/_nodes/${coordId}/stats/jvm`, undefined, 5000)
  return res.nodes[coordId].jvm.mem.heap_used_in_bytes
}

async function dataNodeTrips (base: string, v: EsVersion): Promise<number | null> {
  try {
    const res = await esJson(base, 'GET', `/_nodes/bench-lp-${short(v)}-data/stats/breaker`, undefined, 5000)
    const node = Object.values(res.nodes)[0] as { breakers: Record<string, { tripped: number }> }
    return Object.values(node.breakers).reduce((sum, b) => sum + b.tripped, 0)
  } catch {
    return null
  }
}

async function waitHeapBack (base: string, coordId: string, baseline: number) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      if (await heapUsed(base, coordId) <= baseline * 1.1) return
    } catch { return }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
}

export type MatrixOptions = {
  es: EsVersion
  rowBytes: number
  // every index loaded on this ES version, by row size: all are rebuilt after a cluster reset
  loaded: Record<number, { rows: number, storeBytesPerDoc: number }>
  variants: Variant[]
  concurrency: number[]
  runs: number
  dataHeap?: string
  onCell?: (cell: Cell) => void
  // called after a cluster reset, once `loaded` holds the recomputed sizes
  onReset?: () => Promise<void> | void
}

export async function runMatrix (opts: MatrixOptions): Promise<Cell[]> {
  const { es, rowBytes, variants, concurrency, runs } = opts
  const target = opts.loaded[rowBytes]
  if (!target) throw new Error(`no loaded index for ${es}/${rowBytes}: run load first`)
  const { rows } = target
  const index = indexName(rowBytes)
  const base = coordUrl(es)
  try {
    const { count } = await esJson(base, 'GET', `/${index}/_count`, undefined, 10_000)
    if (count !== rows) throw new Error(`${count} documents instead of ${rows}`)
  } catch (err) {
    throw new Error(`index ${index} of ${es} is not loaded as recorded (${(err as Error).message}): run load again`)
  }
  let coordId = await coordNodeId(base)
  await new Promise(resolve => setTimeout(resolve, 2000))
  let baseline = await heapUsed(base, coordId)
  const cells: Cell[] = []

  for (const variant of variants) {
    for (const level of concurrency) {
      const cell: Cell = { es, rowBytes, variant, concurrency: level, runs: [] }
      let needsReset = false
      for (let r = 0; r < runs; r++) {
        await waitHeapBack(base, coordId, baseline)
        const starts = startPoints(level, rows, PAGE_SIZE)
        const tripsBefore = await dataNodeTrips(base, es)
        const cpuBefore = process.cpuUsage()
        const sampler = startSampler(base, coordId)
        const pages = await Promise.all(starts.map((s, k) =>
          fetchPage(base, index, variant, level === concurrency[0] && k === 0 ? null : [s], target.storeBytesPerDoc)))
        const cpu = process.cpuUsage(cpuBefore)
        const samples = await sampler.stop()
        const node = summarize(samples)
        const coord = await containerEvidence(`bench-lp-${short(es)}-coord`)
        node.dead = node.dead || !coord.running
        const dataAlive = await dataNodeAlive(es)
        const tripsAfter = coord.running ? await dataNodeTrips(base, es) : null
        const tripped = !dataAlive || (tripsBefore !== null && tripsAfter !== null && tripsAfter > tripsBefore)
        const outcome = runOutcome(pages, node, tripped, coord)
        const hung = isHung(pages)
        const lost = shouldReset(outcome, node, dataAlive, hung)
        let cause: string | undefined
        if (lost) {
          const reason = coord.running ? (node.dead ? 'connection lost' : hung ? 'hung' : null) : null
          cause = deathCause(coord, dataAlive ? null : await containerEvidence(`bench-lp-${short(es)}-data`), reason)
        }
        const okPages = pages.filter(p => p.outcome === 'ok')
        cell.runs.push({
          outcome,
          pageMsMedian: median(okPages.map(p => p.ms)),
          bytes: median(pages.map(p => p.bytes)),
          node,
          chunkBytes: pages.flatMap(p => p.chunkBytes),
          errorType: worstErrorType(pages),
          deathCause: cause,
          clientCpuMs: Math.round((cpu.user + cpu.system) / 1000)
        })
        if (lost) { needsReset = true; break }
        if (outcome === 'data-node') break
      }
      cells.push(cell)
      opts.onCell?.(cell)
      if (needsReset) {
        await clusterDown(es)
        await clusterUp(es, { dataHeap: opts.dataHeap })
        coordId = await coordNodeId(base)
        for (const [bytes, info] of Object.entries(opts.loaded)) {
          info.storeBytesPerDoc = (await loadIndex(base, Number(bytes), info.rows)).storeBytesPerDoc
        }
        await opts.onReset?.()
        await new Promise(resolve => setTimeout(resolve, 2000))
        baseline = await heapUsed(base, coordId)
      }
      if (cell.runs.some(r => r.outcome !== 'ok')) break
    }
  }
  return cells
}

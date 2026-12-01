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

export type RunResult = { outcome: 'ok' | '429' | 'OOM' | 'data-node' | 'error', pageMsMedian: number, bytes: number, node: NodeSummary, chunkBytes: number[] }
export type Cell = { es: EsVersion, rowBytes: number, variant: Variant, concurrency: number, runs: RunResult[] }

const PAGE_SIZE = 10_000

export function median (values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function runOutcome (pages: PageResult[], node: NodeSummary, dataNodeTripped: boolean): RunResult['outcome'] {
  if (dataNodeTripped) return 'data-node'
  if (node.dead) return 'OOM'
  if (pages.some(p => p.outcome === '429')) return '429'
  if (pages.some(p => p.outcome === 'error')) return 'error'
  return 'ok'
}

// `_i` values to search after: the page then covers the next `pageSize` rows, all inside the index.
export function startPoints (clients: number, rows: number, pageSize: number): number[] {
  const span = rows - pageSize - 1
  if (span < 0 || span < clients - 1) throw new Error(`${rows} rows are too few for ${clients} distinct pages of ${pageSize}`)
  if (clients === 1) return [0]
  return Array.from({ length: clients }, (_, k) => Math.floor(k * span / (clients - 1)))
}

const short = (v: EsVersion) => v.replace('.', '')

async function containerRunning (name: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('docker', ['inspect', '-f', '{{.State.Running}}', name])
    return stdout.trim() === 'true'
  } catch {
    return false
  }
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
        const sampler = startSampler(base, coordId)
        const pages = await Promise.all(starts.map((s, k) =>
          fetchPage(base, index, variant, level === concurrency[0] && k === 0 ? null : [s], target.storeBytesPerDoc)))
        const samples = await sampler.stop()
        const node = summarize(samples)
        const coordRunning = await containerRunning(`bench-lp-${short(es)}-coord`)
        node.dead = node.dead || !coordRunning
        const dataAlive = await dataNodeAlive(es)
        const tripsAfter = coordRunning ? await dataNodeTrips(base, es) : null
        const tripped = !dataAlive || (tripsBefore !== null && tripsAfter !== null && tripsAfter > tripsBefore)
        const outcome = runOutcome(pages, node, tripped)
        const okPages = pages.filter(p => p.outcome === 'ok')
        cell.runs.push({
          outcome,
          pageMsMedian: median(okPages.map(p => p.ms)),
          bytes: median(pages.map(p => p.bytes)),
          node,
          chunkBytes: pages.flatMap(p => p.chunkBytes)
        })
        if (node.dead || !dataAlive) { needsReset = true; break }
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
        await new Promise(resolve => setTimeout(resolve, 2000))
        baseline = await heapUsed(base, coordId)
      }
      if (cell.runs.some(r => r.outcome !== 'ok')) break
    }
  }
  return cells
}

// Markdown report of a large pages run: one table per ES version and row size.

import type { Cell, RunResult } from './run.ts'
import { median } from './run.ts'
import type { E2eCell } from './e2e.ts'

const SEVERITY: RunResult['outcome'][] = ['ok', 'error', '429', 'OOM', 'data-node']

export function worstOutcome (outcomes: RunResult['outcome'][]): RunResult['outcome'] {
  let worst: RunResult['outcome'] = 'ok'
  for (const o of outcomes) if (SEVERITY.indexOf(o) > SEVERITY.indexOf(worst)) worst = o
  return worst
}

const mb = (bytes: number) => Math.round(bytes / 1e6)
const groupKey = (c: Cell) => `${c.es}/${c.rowBytes}`

export function maxConcurrencyOk (cells: Cell[]): Record<string, number> {
  const result: Record<string, number> = {}
  for (const c of cells) {
    if (!c.runs.length || c.runs.some(r => r.outcome !== 'ok')) continue
    const key = `${groupKey(c)}/${c.variant}`
    result[key] = Math.max(result[key] ?? 0, c.concurrency)
  }
  return result
}

// a footnote per cell that has an error type or a death cause, so the table stays readable
function cellNote (c: Cell): string {
  const parts = c.runs.flatMap((r, i) => {
    const what = [r.errorType, r.deathCause].filter(Boolean).join('; ')
    return what ? [`run ${i + 1}: ${what}`] : []
  })
  return parts.join(' / ')
}

function row (c: Cell, noteIndex: number | null): string {
  const nodes = c.runs.map(r => r.node)
  const max = (f: (n: RunResult['node']) => number) => Math.max(0, ...nodes.map(f))
  const outcome = worstOutcome(c.runs.map(r => r.outcome))
  const chunk = median(c.runs.flatMap(r => r.chunkBytes))
  const pageMs = median(c.runs.map(r => r.pageMsMedian).filter(ms => ms > 0))
  const cpu = median(c.runs.map(r => r.clientCpuMs))
  const minSamples = Math.min(...c.runs.map(r => r.node.samples))
  return `| ${c.variant} | ${c.concurrency} | ${outcome} | ${pageMs ? Math.round(pageMs) : '-'} | ${mb(max(n => n.heapPeak))} | ${mb(max(n => n.requestPeak))} | ${mb(max(n => n.inflightPeak))} | ${max(n => n.trips)} | ${max(n => n.oldGc)} | ${max(n => n.pollErrors)} | ${chunk ? (chunk / 1e6).toFixed(1) : '-'} | ${Math.round(cpu)} | ${Number.isFinite(minSamples) ? minSamples : '-'} | ${max(n => n.maxGapMs)} | ${noteIndex === null ? '-' : `[${noteIndex}]`} |`
}

export function renderMarkdown (cells: Cell[], meta: { commit: string, date: string, rows: number | Record<string, number> }): string {
  const out: string[] = [
    `# Large pages benchmark, ${meta.date} (data-fair ${meta.commit})`,
    '',
    'Pages of 10000 rows read in `_i` order. Each client reads its own start point; the first client of the first concurrency level of a cell starts without `search_after` (exact count path). Outcome is the worst of the runs of the cell; `data-node` cells are excluded from the comparison. Peaks are the maximum over the runs; page ms, raw MB per chunk and client CPU ms are medians; samples is the minimum and max gap ms the maximum of the polls of the sampler.',
    ''
  ]
  const groups = new Map<string, Cell[]>()
  for (const c of cells) groups.set(groupKey(c), [...(groups.get(groupKey(c)) ?? []), c])
  for (const [, group] of groups) {
    const { es, rowBytes } = group[0]
    out.push(`## ES ${es} — rows of ${Math.round(rowBytes / 1000)} KB`, '')
    out.push(`Index of ${typeof meta.rows === 'number' ? meta.rows : meta.rows[groupKey(group[0])]} rows.`, '')
    out.push('| variant | concurrency | outcome | page ms | peak heap MB | peak request MB | peak inflight MB | trips | old GC | poll errors | raw MB per chunk | client CPU ms | samples | max gap ms | notes |')
    out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
    const notes: string[] = []
    for (const c of group) {
      const note = cellNote(c)
      if (note) notes.push(`${c.variant} x${c.concurrency}: ${note}`)
      out.push(row(c, note ? notes.length : null))
    }
    out.push('')
    notes.forEach((n, i) => out.push(`[${i + 1}] ${n}`, ''))
    const max = maxConcurrencyOk(group)
    out.push('Max concurrency with all runs ok: ' + (Object.keys(max).length ? Object.entries(max).map(([k, v]) => `${k.split('/').pop()} ${v}`).join(', ') : 'none'), '')
  }
  return out.join('\n')
}

// End to end: one row per ladder level; statuses are summed over the runs, peaks are maxima, the rest medians
export function renderE2eMarkdown (cells: E2eCell[], meta: { commit: string, date: string, budgetBytes: number }): string {
  const out: string[] = [
    `# Large pages end to end, ${meta.date} (data-fair ${meta.commit}, READ_BYTES_BUDGET ${mb(meta.budgetBytes)} MB)`,
    '',
    'Pages read through data-fair. Outcomes per run; pages by status (other: any other status or no answer); latency of the 200s; `df_es_pool_peak` running/queued; ES requests per page (`df_lines_chunks`); coordination heap and `request` breaker peaks; `k` only where nothing queued; data-fair CPU (`process_cpu_seconds_total` delta), its event-loop lag p99, the coordination node CPU delta.',
    '',
    '| label | row KB | size | format | concurrency | outcomes | 200/504/503/429/other | ms median | ms p95 | pool running/queued | chunks per page | coord heap peak MB | request breaker peak MB | k breaker/heap | df CPU s | loop lag p99 ms | coord CPU s |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'
  ]
  const notes: string[] = []
  for (const c of cells) {
    const runs = c.runs
    const sum = (s: string) => runs.reduce((n, r) => n + (r.statuses[s] ?? 0), 0)
    const known = ['200', '504', '503', '429']
    const other = runs.reduce((n, r) => n + Object.entries(r.statuses).filter(([s]) => !known.includes(s)).reduce((m, [, v]) => m + v, 0), 0)
    const max = (f: (r: typeof runs[number]) => number) => Math.max(0, ...runs.map(f))
    const med = (f: (r: typeof runs[number]) => number) => median(runs.map(f))
    const withK = runs.filter(r => r.k)
    const k = withK.length ? `${median(withK.map(r => r.k!.breaker)).toFixed(1)}/${median(withK.map(r => r.k!.heap)).toFixed(1)}` : '-'
    const ms = (v: number) => v ? String(Math.round(v)) : '-'
    for (const [i, r] of runs.entries()) if (r.note) notes.push(`${c.label} ${c.rowBytes} x${c.concurrency} run ${i + 1}: ${r.note}`)
    out.push(`| ${c.label} | ${Math.round(c.rowBytes / 1000)} | ${c.size} | ${c.format} | ${c.concurrency} | ${runs.map(r => r.outcome).join(', ')} | ${known.map(sum).join('/')}/${other} | ${ms(med(r => r.msMedian))} | ${ms(max(r => r.msP95))} | ${max(r => r.runningPeak)}/${max(r => r.queuedPeak)} | ${med(r => r.chunksPerPage).toFixed(1)} | ${Math.round(max(r => r.heapPeakMb))} | ${Math.round(max(r => r.requestPeakMb))} | ${k} | ${med(r => r.dfCpuS).toFixed(1)} | ${Math.round(max(r => r.loopLagMs))} | ${med(r => r.coordCpuS).toFixed(1)} |`)
  }
  out.push('')
  for (const n of notes) out.push(`- ${n}`)
  return out.join('\n')
}

// Markdown report of a large pages run: one table per ES version and row size.

import type { Cell, RunResult } from './run.ts'
import { median } from './run.ts'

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

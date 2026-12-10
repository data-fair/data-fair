// CLI of the large pages benchmark. Usage:
//   node --experimental-strip-types src/large-pages.ts up|load|run|down --es=7.17|8.19
//     [--row-bytes=6000,25000] [--rows=50000] [--variants=single,chunks-1000] [--concurrency=1,2,4,8,16]
//     [--runs=3] [--data-heap=8g]
//   node --experimental-strip-types src/large-pages.ts e2e-seed|e2e-run --es=7.17 [--row-bytes=25000] [--rows=20000]
//     [--concurrency=16,32,64,128] [--runs=3] [--size=10000] [--format=json] [--label=256] [--budget=<bytes>]
//     (BENCHMARK_URL and E2E_OBSERVER_URL name the e2e data-fair process, see README "End to end")

import { execFile } from 'node:child_process'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { clusterDown, clusterUp, coordUrl, loadIndex } from './large-pages/cluster.ts'
import type { EsVersion } from './large-pages/cluster.ts'
import { log, runE2eLadder, seedE2e } from './large-pages/e2e.ts'
import type { E2eCell } from './large-pages/e2e.ts'
import { renderE2eMarkdown, renderMarkdown } from './large-pages/report.ts'
import { runMatrix } from './large-pages/run.ts'
import type { Cell } from './large-pages/run.ts'
import { variants as allVariants } from './large-pages/variants.ts'
import type { Variant } from './large-pages/variants.ts'

const execFileAsync = promisify(execFile)
const resultsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'results')
// what `up` and `load` recorded, read back by `run` (and by its cluster resets):
// { "<es>": { dataHeap, indexes: { "<rowBytes>": { rows, storeBytesPerDoc } } } }
const stateFile = join(resultsDir, '.large-pages-state.json')
type EsState = { dataHeap: string, indexes: Record<string, { rows: number, storeBytesPerDoc: number }> }

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    es: { type: 'string' },
    'row-bytes': { type: 'string', default: '6000,25000' },
    rows: { type: 'string', default: '50000' },
    variants: { type: 'string', default: allVariants.join(',') },
    concurrency: { type: 'string', default: '1,2,4,8,16' },
    runs: { type: 'string', default: '3' },
    // `up` only: `run` reuses the heap recorded by `up` when it resets the cluster
    'data-heap': { type: 'string', default: '8g' },
    // `e2e-run` only: the page read, the run's name in the results, what the e2e process was given
    size: { type: 'string', default: '10000' },
    format: { type: 'string', default: 'json' },
    label: { type: 'string', default: 'e2e' },
    'chunk-bytes': { type: 'string', default: String(16 * 1024 * 1024) },
    budget: { type: 'string', default: '0' }
  }
})

const command = positionals[0]
const es = values.es as EsVersion
if (!['up', 'load', 'run', 'down', 'e2e-seed', 'e2e-run'].includes(command ?? '')) throw new Error('usage: large-pages up|load|run|down|e2e-seed|e2e-run --es=7.17|8.19 [options]')
if (es !== '7.17' && es !== '8.19') throw new Error('--es must be 7.17 or 8.19')

const numbers = (s: string) => s.split(',').map(Number)
const rowBytesList = numbers(values['row-bytes']!)
const rows = parseInt(values.rows!)

async function readState (): Promise<Record<string, EsState>> {
  try { return JSON.parse(await readFile(stateFile, 'utf8')) } catch { return {} }
}

async function writeState (state: Record<string, EsState>) {
  await mkdir(resultsDir, { recursive: true })
  await writeFile(stateFile, JSON.stringify(state, null, 2))
}

if (command === 'up') {
  await clusterUp(es, { dataHeap: values['data-heap'] })
  const state = await readState()
  state[es] = { dataHeap: values['data-heap']!, indexes: {} }
  await writeState(state)
  console.log(`cluster ${es} up on ${coordUrl(es)}`)
} else if (command === 'down') {
  await clusterDown(es)
  const state = await readState()
  delete state[es]
  await writeState(state)
  console.log(`cluster ${es} down`)
} else if (command === 'e2e-seed' || command === 'e2e-run') {
  // through the e2e data-fair process: BENCHMARK_URL is its api (http://<DEV_HOST>:<port>, the session
  // cookie is the stack's host's), E2E_OBSERVER_URL its observer (http://localhost:<port>)
  const { init, getAxios, getBaseUrl } = await import('./setup.ts')
  await init()
  const ax = getAxios() as any
  if (command === 'e2e-seed') {
    for (const rowBytes of rowBytesList) await seedE2e(ax, rowBytes, rows)
  } else {
    const observerUrl = process.env.E2E_OBSERVER_URL
    if (!observerUrl) throw new Error('E2E_OBSERVER_URL must name the e2e process observer, e.g. http://localhost:9091')
    const cells: E2eCell[] = []
    try {
      for (const rowBytes of rowBytesList) {
        await runE2eLadder({
          ax,
          apiBase: getBaseUrl(),
          observerUrl,
          esUrl: coordUrl(es),
          coordContainer: `bench-lp-${es.replace('.', '')}-coord`,
          dataContainer: `bench-lp-${es.replace('.', '')}-data`,
          label: values.label!,
          rowBytes,
          size: parseInt(values.size!),
          format: values.format!,
          concurrency: numbers(values.concurrency!),
          runs: parseInt(values.runs!),
          chunkBytes: parseInt(values['chunk-bytes']!),
          onCell: cell => {
            cells.push(cell)
            const runs = cell.runs.map(r => `${r.outcome} ${Object.entries(r.statuses).map(([s, n]) => `${s}:${n}`).join(' ')} ${Math.round(r.msMedian)}ms`)
            log(`${values.label} ${rowBytes} ${values.format} size=${values.size} x${cell.concurrency}: ${runs.join(' | ')}`)
          }
        })
      }
    } finally {
      if (cells.length) {
        const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'])
        const date = new Date().toISOString().slice(0, 10)
        const md = renderE2eMarkdown(cells, { commit: stdout.trim(), date, budgetBytes: Number(values.budget) })
        await mkdir(resultsDir, { recursive: true })
        const file = join(resultsDir, `large-pages-e2e-${date}.md`)
        await appendFile(file, md + '\n\n')
        // the raw cells, for the comparison tables of the write-up
        await appendFile(join(resultsDir, `large-pages-e2e-${date}.jsonl`), cells.map(c => JSON.stringify({ commit: stdout.trim(), ...c })).join('\n') + '\n')
        console.log(md)
        console.log(`appended to ${file}`)
      }
    }
  }
} else if (command === 'load') {
  const state = await readState()
  state[es] ??= { dataHeap: '8g', indexes: {} }
  for (const rowBytes of rowBytesList) {
    const { index, storeBytesPerDoc } = await loadIndex(coordUrl(es), rowBytes, rows)
    state[es].indexes[rowBytes] = { rows, storeBytesPerDoc }
    await writeState(state)
    console.log(`${index}: ${rows} rows, ${Math.round(storeBytesPerDoc)} stored bytes per doc`)
  }
} else {
  const fullState = await readState()
  const state = fullState[es]
  if (!state) throw new Error(`nothing recorded for ${es}: run up and load first`)
  const variantList = values.variants!.split(',') as Variant[]
  for (const v of variantList) if (!allVariants.includes(v)) throw new Error(`unknown variant ${v}`)
  const cells: Cell[] = []
  const loaded: Record<number, { rows: number, storeBytesPerDoc: number }> = {}
  for (const [bytes, info] of Object.entries(state.indexes)) loaded[Number(bytes)] = { ...info }
  try {
    for (const rowBytes of rowBytesList) {
      await runMatrix({
        es,
        rowBytes,
        loaded,
        variants: variantList,
        concurrency: numbers(values.concurrency!),
        runs: parseInt(values.runs!),
        dataHeap: state.dataHeap,
        // a reset reloads the indexes: keep the recomputed sizes for the next `run`
        onReset: async () => {
          for (const [bytes, info] of Object.entries(loaded)) state.indexes[bytes] = { rows: info.rows, storeBytesPerDoc: info.storeBytesPerDoc }
          await writeState(fullState)
        },
        onCell: cell => {
          cells.push(cell)
          const runs = cell.runs.map(r => r.outcome + (r.errorType ? ` (${r.errorType})` : '') + (r.deathCause ? ` [${r.deathCause}]` : ''))
          console.log(`${new Date().toISOString().slice(0, 19)}Z ${es} ${rowBytes} ${cell.variant} x${cell.concurrency}: ${runs.join(', ')}`)
        }
      })
    }
  } finally {
    if (cells.length) {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'])
      const date = new Date().toISOString().slice(0, 10)
      const rowsByGroup: Record<string, number> = {}
      for (const [bytes, info] of Object.entries(loaded)) rowsByGroup[`${es}/${bytes}`] = info.rows
      const md = renderMarkdown(cells, { commit: stdout.trim(), date, rows: rowsByGroup })
      await mkdir(resultsDir, { recursive: true })
      const file = join(resultsDir, `large-pages-${date}.md`)
      await appendFile(file, md + '\n')
      console.log(md)
      console.log(`appended to ${file}`)
    }
  }
}

// CLI of the large pages benchmark. Usage:
//   node --experimental-strip-types src/large-pages.ts up|load|run|down --es=7.17|8.19
//     [--row-bytes=6000,25000] [--rows=50000] [--variants=single,chunks-1000] [--concurrency=1,2,4,8,16]
//     [--runs=3] [--data-heap=8g]

import { execFile } from 'node:child_process'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { clusterDown, clusterUp, coordUrl, loadIndex } from './large-pages/cluster.ts'
import type { EsVersion } from './large-pages/cluster.ts'
import { renderMarkdown } from './large-pages/report.ts'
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
    'data-heap': { type: 'string', default: '8g' }
  }
})

const command = positionals[0]
const es = values.es as EsVersion
if (!['up', 'load', 'run', 'down'].includes(command ?? '')) throw new Error('usage: large-pages up|load|run|down --es=7.17|8.19 [options]')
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

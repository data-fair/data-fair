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
// what `load` measured, read back by `run`: { "<es>/<rowBytes>": { rows, storeBytesPerDoc } }
const stateFile = join(resultsDir, '.large-pages-state.json')

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    es: { type: 'string' },
    'row-bytes': { type: 'string', default: '6000,25000' },
    rows: { type: 'string', default: '50000' },
    variants: { type: 'string', default: allVariants.join(',') },
    concurrency: { type: 'string', default: '1,2,4,8,16' },
    runs: { type: 'string', default: '3' },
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

async function readState (): Promise<Record<string, { rows: number, storeBytesPerDoc: number }>> {
  try { return JSON.parse(await readFile(stateFile, 'utf8')) } catch { return {} }
}

if (command === 'up') {
  await clusterUp(es, { dataHeap: values['data-heap'] })
  console.log(`cluster ${es} up on ${coordUrl(es)}`)
} else if (command === 'down') {
  await clusterDown(es)
  console.log(`cluster ${es} down`)
} else if (command === 'load') {
  await mkdir(resultsDir, { recursive: true })
  const state = await readState()
  for (const rowBytes of rowBytesList) {
    const { index, storeBytesPerDoc } = await loadIndex(coordUrl(es), rowBytes, rows)
    state[`${es}/${rowBytes}`] = { rows, storeBytesPerDoc }
    await writeFile(stateFile, JSON.stringify(state, null, 2))
    console.log(`${index}: ${rows} rows, ${Math.round(storeBytesPerDoc)} stored bytes per doc`)
  }
} else {
  const state = await readState()
  const variantList = values.variants!.split(',') as Variant[]
  for (const v of variantList) if (!allVariants.includes(v)) throw new Error(`unknown variant ${v}`)
  const cells: Cell[] = []
  let stateRows = rows
  try {
    for (const rowBytes of rowBytesList) {
      const loaded = state[`${es}/${rowBytes}`]
      if (!loaded) throw new Error(`no loaded index for ${es}/${rowBytes}: run load first`)
      stateRows = loaded.rows
      await runMatrix({
        es,
        rowBytes,
        rows: loaded.rows,
        storeBytesPerDoc: loaded.storeBytesPerDoc,
        variants: variantList,
        concurrency: numbers(values.concurrency!),
        runs: parseInt(values.runs!),
        dataHeap: values['data-heap'],
        onCell: cell => {
          cells.push(cell)
          console.log(`${es} ${rowBytes} ${cell.variant} x${cell.concurrency}: ${cell.runs.map(r => r.outcome).join(',')}`)
        }
      })
    }
  } finally {
    if (cells.length) {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'])
      const date = new Date().toISOString().slice(0, 10)
      const md = renderMarkdown(cells, { commit: stdout.trim(), date, rows: stateRows })
      await mkdir(resultsDir, { recursive: true })
      const file = join(resultsDir, `large-pages-${date}.md`)
      await appendFile(file, md + '\n')
      console.log(md)
      console.log(`appended to ${file}`)
    }
  }
}

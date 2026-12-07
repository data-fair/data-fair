// Micro-benchmark: the xlsx render worker on a large page received as one raw ES response or as the
// chunks a bounded read gives (first 1000 rows, then 16 MiB chunks). The production worker
// (threads/results2sheet.js) runs in a real Piscina thread and the buffers are transferred as read.ts
// does; no ES, no HTTP. Per page: wall time, worker thread CPU, time in XLSX.write, GC events by kind;
// at the end, the CPU of each thread group of the process (V8 GC helper threads included).
//
// Run from the repo root, one mode per process (a fresh heap, as a fresh data-fair process):
//   NODE_CONFIG_DIR=$PWD/api/config NODE_ENV=benchmark node --experimental-strip-types \
//     --disable-warning=ExperimentalWarning benchmark/src/micro/sheet-chunks.bench.ts <one|chunks> [pages]

import fs from 'node:fs'
import { Piscina } from 'piscina'
import { generateRow } from '../large-pages/rows.ts'
import { e2eSchema } from '../large-pages/e2e.ts'
import { transferableRawBuffers } from '../../../api/src/datasets/utils/worker-transfer.ts'

const mode = process.argv[2] ?? 'one'
const pages = Number(process.argv[3] ?? 9)
const ROW_BYTES = 25000
const ROWS = 10000
const CHUNK_BYTES = 16 * 1024 * 1024

const hits = Array.from({ length: ROWS }, (_, i) => ({ _index: 'dataset-lp-e2e-25k', _id: `id-${i}`, _score: null, _source: { ...generateRow(i, ROW_BYTES), _i: i }, sort: [i] }))
const response = (from: number, to: number, total: boolean) => Buffer.from(JSON.stringify({
  took: 3,
  timed_out: false,
  _shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
  hits: { ...(total ? { total: { value: 20000, relation: 'eq' } } : {}), max_score: null, hits: hits.slice(from, to) }
}))
const buffers: Buffer[] = []
if (mode === 'one') buffers.push(response(0, ROWS, true))
else {
  buffers.push(response(0, 1000, true))
  const perRow = buffers[0].length / 1000
  for (let from = 1000; from < ROWS;) {
    const to = Math.min(ROWS, from + Math.floor(CHUNK_BYTES / perRow))
    buffers.push(response(from, to, false)); from = to
  }
}
hits.length = 0

const schema = [...e2eSchema(ROW_BYTES), { key: '_i', type: 'integer', 'x-calculated': true }]
const dataset = { id: 'lp-e2e-25k', title: 'lp-e2e-25k', owner: { type: 'user', id: 'bench', name: 'bench' }, schema, count: 20000 }
const pool = new Piscina({ filename: new URL('./sheet-chunks.worker.ts', import.meta.url).href, minThreads: 0, maxThreads: 1, idleTimeout: 3600000 })

const threadCpu = () => {
  const groups: Record<string, number> = {}
  for (const t of fs.readdirSync('/proc/self/task')) {
    const name = fs.readFileSync(`/proc/self/task/${t}/comm`, 'utf8').trim()
    const f = fs.readFileSync(`/proc/self/task/${t}/stat`, 'utf8').split(') ')[1].split(' ')
    groups[name] = (groups[name] ?? 0) + (Number(f[11]) + Number(f[12])) / 100
  }
  return groups
}

console.log(`mode ${mode}: ${buffers.length} response(s), ${(buffers.reduce((s, b) => s + b.length, 0) / 1048576).toFixed(0)} MiB`)
let before: Record<string, number> = {}
for (let p = 0; p < pages; p++) {
  if (p === 2) before = threadCpu() // 2 warm-up pages
  const copies = buffers.map(b => Buffer.from(b)) // what a read gives each page: fresh buffers, transferred
  const { payload, transferList } = transferableRawBuffers(copies.map(b => [b])) // each response in one part
  const r: any = await pool.run({ rawBuffers: payload, bookType: 'xlsx', query: {}, dataset, publicBaseUrl: 'http://localhost', downloadUrl: 'http://localhost/data-fair/api/v1/datasets/lp-e2e-25k/lines?format=xlsx', datasetsMetadata: {} }, { transferList })
  const gc = Object.entries(r.gc as Record<string, any>).map(([k, s]) => `${k} ${s.count}×/${s.ms.toFixed(0)}ms(${s.inWrite} in write)`).join(', ')
  console.log(`page ${p}${p < 2 ? ' (warm-up)' : ''}: ${r.ms.toFixed(0)} ms, worker cpu ${r.cpuMs.toFixed(0)} ms, write ${r.writeMs.toFixed(0)} ms, heap ${r.heapMb.toFixed(0)} MB | ${gc}`)
}
const after = threadCpu()
console.log('CPU per thread group over the measured pages (s):', Object.fromEntries(Object.keys(after).map(k => [k, Number((after[k] - (before[k] ?? 0)).toFixed(2))]).filter(([, v]) => (v as number) > 0)))
await pool.destroy()

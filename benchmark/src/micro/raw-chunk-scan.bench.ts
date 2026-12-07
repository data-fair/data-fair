// Micro-benchmark: the main-thread cost of a chunk's stats on the raw formats' path (xlsx/ods, shp, wkt,
// tiles): the hit splitter fed the response as the socket hands it (64 KB parts), counting the hits and
// parsing the last one's sort, and the native scan alone (no slicing, no callback). 16 MiB chunks of the
// large-pages benchmark's rows (25 KB, 6 KB, 1.3 KB), and of an escape-heavy text (a quote and a backslash
// every 52 bytes: the scanner stops at every backslash).
//
// Run from the repo root, after `npm -w native-utils run build`:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning benchmark/src/micro/raw-chunk-scan.bench.ts

import { HitScanner } from '../../../native-utils/index.js'
import { createHitSplitter } from '../../../api/src/datasets/es/hits-splitter.ts'
import { generateRow } from '../large-pages/rows.ts'

const escapeHeavy = (n: number) => 'lorem ipsum dolor sit amet, "quoted" \\ consectetur '.repeat(Math.ceil(n / 52)).slice(0, n)
const cases: [string, number, (i: number, rowBytes: number) => any][] = [
  ['25 KB rows', 25000, generateRow],
  ['6 KB rows', 6000, generateRow],
  ['1.3 KB rows', 1300, generateRow],
  ['25 KB escape-heavy', 25600, (i, rowBytes) => Object.fromEntries(Array.from({ length: 20 }, (_, f) => [`field${f}`, escapeHeavy(Math.floor(rowBytes / 20))]))]
]

const makeParts = (rowBytes: number, row: (i: number, rowBytes: number) => any) => {
  const rows = Math.floor(16 * 1024 * 1024 / rowBytes)
  const buf = Buffer.from(JSON.stringify({
    took: 3,
    timed_out: false,
    hits: {
      total: { value: rows, relation: 'eq' },
      hits: Array.from({ length: rows }, (_, i) => ({ _index: 'dataset-bench-1', _id: `id-${i}`, _score: null, _source: row(i, rowBytes), sort: [i] }))
    }
  }))
  const parts: Buffer[] = []
  for (let o = 0; o < buf.length; o += 65536) parts.push(Buffer.from(buf.subarray(o, o + 65536)))
  return { rows, bytes: buf.length, parts }
}

// what the raw path computes per chunk (chunked-source.ts wholeResponse)
const chunkStats = (parts: Buffer[]) => {
  let rows = 0; let last: Buffer[] = []; let open = false
  const splitter = createHitSplitter((piece, complete) => {
    if (!open) last = []
    last.push(piece)
    open = !complete
    if (complete) rows++
  })
  for (const p of parts) splitter.write(p)
  splitter.end()
  return { rows, lastSort: JSON.parse(Buffer.concat(last).toString()).sort }
}

const out = new Int32Array(3 + 8192)
const scanOnly = (parts: Buffer[]) => {
  const scanner = new HitScanner()
  let boundaries = 0
  for (const p of parts) {
    let from = 0
    do { boundaries += scanner.scan(p, from, out); from = out[2] } while (from < p.length && out[1] === -1)
  }
  return boundaries
}

const median = (fn: () => unknown) => {
  for (let w = 0; w < 3; w++) fn()
  const ts: number[] = []
  for (let r = 0; r < 15; r++) { const t0 = performance.now(); fn(); ts.push(performance.now() - t0) }
  return ts.sort((a, b) => a - b)[7]
}

for (const [label, rowBytes, row] of cases) {
  const { rows, bytes, parts } = makeParts(rowBytes, row)
  const stats = chunkStats(parts)
  if (stats.rows !== rows || stats.lastSort[0] !== rows - 1 || scanOnly(parts) !== 2 * rows) throw new Error('wrong stats')
  const mib = bytes / 1048576
  const split = median(() => chunkStats(parts)); const scan = median(() => scanOnly(parts))
  console.log(`${label.padEnd(20)} ${mib.toFixed(1)} MiB, ${rows} hits: splitter ${split.toFixed(2)} ms (${(mib / split).toFixed(1)} GiB/s), scan alone ${scan.toFixed(2)} ms`)
}

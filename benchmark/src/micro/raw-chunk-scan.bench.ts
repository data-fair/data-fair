// Micro-benchmark (worst case for the splitter: synthetic text with an escaped quote and a backslash every
// 52 bytes, defeating its string skipping) — the main-thread cost of the raw formats' chunk reading (xlsx/ods, shp, wkt, tiles), per
// 16 MiB chunk of 25 KB rows (and of 200-byte rows): collecting the decoded response (readWhole), and getting
// the chained read's stats (hit count, last hit's sort) by the hit splitter or by native searches only
// (Buffer.indexOf of the hit opening, lastIndexOf of the sort key).
//
// Run from the repo root:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning benchmark/src/micro/raw-chunk-scan.bench.ts

import { Readable } from 'node:stream'
import { createHitSplitter } from '../../../api/src/datasets/es/hits-splitter.ts'
import { readWhole } from '../../../api/src/datasets/es/chunked-source.ts'

const text = (n: number) => 'lorem ipsum dolor sit amet, "quoted" \\ consectetur '.repeat(Math.ceil(n / 52)).slice(0, n)
const makeResponse = (rowBytes: number) => {
  const rows = Math.floor(16 * 1024 * 1024 / rowBytes)
  return {
    rows,
    buf: Buffer.from(JSON.stringify({
      took: 3,
      timed_out: false,
      hits: {
        total: { value: 20000, relation: 'eq' },
        hits: Array.from({ length: rows }, (_, i) => ({
          _index: 'dataset-bench-1',
          _id: `id-${i}`,
          _score: null,
          _source: Object.fromEntries(Array.from({ length: 20 }, (_, f) => [`field${f}`, text(Math.floor(rowBytes / 20))])),
          sort: [i]
        }))
      }
    }))
  }
}

const splitterStats = (buf: Buffer) => {
  let n = 0
  let last: Buffer | undefined
  const splitter = createHitSplitter(hit => { n++; last = hit })
  splitter.write(buf)
  splitter.end()
  return { n, sort: last && JSON.parse(last.toString()).sort }
}

// ES writes compact JSON, every hit opens with its _index key and ends with its sort (after _source);
// inside a JSON string every quote is escaped, so these byte sequences only occur as structure
const HIT_OPEN = Buffer.from('{"_index":"')
const SORT_KEY = Buffer.from(',"sort":[')
const nativeStats = (buf: Buffer) => {
  let n = 0
  for (let i = buf.indexOf(HIT_OPEN); i !== -1; i = buf.indexOf(HIT_OPEN, i + HIT_OPEN.length)) n++
  const s = buf.lastIndexOf(SORT_KEY)
  const end = buf.indexOf(0x5d, s + SORT_KEY.length) // sort values are numbers or strings: the first ] closes it in practice
  return { n, sort: s === -1 ? undefined : JSON.parse(buf.subarray(s + SORT_KEY.length - 1, end + 1).toString()) }
}

const collect = async (buf: Buffer) => readWhole(Readable.from((function * () { for (let i = 0; i < buf.length; i += 65536) yield buf.subarray(i, i + 65536) })()))

const time = async (fn: () => unknown) => {
  await fn()
  const ts: number[] = []
  for (let r = 0; r < 15; r++) { const t0 = performance.now(); await fn(); ts.push(performance.now() - t0) }
  return ts.sort((a, b) => a - b)[7]
}

for (const rowBytes of [25 * 1024, 200]) {
  const { rows, buf } = makeResponse(rowBytes)
  const a = splitterStats(buf); const b = nativeStats(buf)
  if (a.n !== rows || b.n !== rows || JSON.stringify(a.sort) !== JSON.stringify(b.sort)) throw new Error('stats differ')
  console.log(`chunk ${(buf.length / 1048576).toFixed(1)} MiB, ${rows} hits of ${rowBytes} B`)
  console.log(`  readWhole (64 KB parts → one buffer): ${(await time(() => collect(buf))).toFixed(1)} ms`)
  console.log(`  splitter scan + last hit's sort:      ${(await time(() => splitterStats(buf))).toFixed(1)} ms`)
  console.log(`  native searches only:                 ${(await time(() => nativeStats(buf))).toFixed(2)} ms`)
}

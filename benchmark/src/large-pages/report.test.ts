import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderMarkdown, maxConcurrencyOk } from './report.ts'
import type { Cell, RunResult } from './run.ts'
import type { Variant } from './variants.ts'

const node = { heapBase: 1, heapPeak: 300e6, requestPeak: 120e6, inflightPeak: 80e6, parentPeak: 0, trips: 0, youngGc: 3, oldGc: 0, dead: false, pollErrors: 0, samples: 40, maxGapMs: 120 }
const cell = (variant: Variant, concurrency: number, outcome: RunResult['outcome']): Cell => ({
  es: '7.17',
  rowBytes: 6000,
  variant,
  concurrency,
  runs: [{ outcome, pageMsMedian: 1200, bytes: 60e6, node, chunkBytes: [30e6, 30e6], clientCpuMs: 900 }]
})

test('maxConcurrencyOk takes the highest all-ok level', () => {
  assert.deepEqual(maxConcurrencyOk([cell('single', 1, 'ok'), cell('single', 2, 'ok'), cell('single', 4, '429')]), { '7.17/6000/single': 2 })
})

test('maxConcurrencyOk needs every run ok', () => {
  const mixed = cell('single', 2, 'ok')
  mixed.runs.push({ ...mixed.runs[0], outcome: 'OOM' })
  assert.deepEqual(maxConcurrencyOk([cell('single', 1, 'ok'), mixed]), { '7.17/6000/single': 1 })
})

test('renderMarkdown has one table per ES version and row size, and the commit', () => {
  const md = renderMarkdown([cell('single', 1, 'ok'), cell('single', 2, 'OOM')], { commit: 'abc1234', date: '2026-12-02', rows: 50000 })
  assert.match(md, /abc1234/)
  assert.match(md, /## ES 7\.17 — rows of 6 KB/)
  assert.match(md, /\| single \| 1 \| ok \| 1200 \| 300 \| 120 \|/)
  assert.match(md, /\| single \| 2 \| OOM \|/)
  assert.match(md, /poll errors/i)
})

test('a cell without an ok page shows no page time', () => {
  const c = cell('single', 4, '429')
  c.runs[0].pageMsMedian = 0
  assert.match(renderMarkdown([c], { commit: 'x', date: 'd', rows: { '7.17/6000': 12000 } }), /\| single \| 4 \| 429 \| - \|/)
})

test('the table shows client CPU, sampler stats and a footnote for a death cause', () => {
  const c = cell('single', 2, 'OOM')
  c.runs[0].errorType = 'connection'
  c.runs[0].deathCause = 'exit 137, OutOfMemoryError in logs'
  const md = renderMarkdown([c], { commit: 'x', date: 'd', rows: 50000 })
  assert.match(md, /client CPU ms \| samples \| max gap ms \| notes/)
  assert.match(md, /\| 900 \| 40 \| 120 \| \[1\] \|/)
  assert.match(md, /\[1\] single x2: run 1: connection; exit 137, OutOfMemoryError in logs/)
})

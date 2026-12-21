// metrics of the bounded Elasticsearch reads (no #config import: unit-testable)
import { Counter, Gauge, Histogram } from 'prom-client'

const alertingStatuses = ['400', '429', '499', '503', '504'] as const
export type EsErrorStatusLabel = typeof alertingStatuses[number] | 'other'

export const esErrorStatusLabel = (status: number): EsErrorStatusLabel =>
  alertingStatuses.find(s => s === String(status)) ?? 'other'

const esErrorsCounter = new Counter({
  name: 'df_es_errors_total',
  help: 'Elasticsearch read errors by HTTP status',
  labelNames: ['status']
})

export const countEsError = (status: number): void => {
  esErrorsCounter.inc({ status: esErrorStatusLabel(status) })
}

const linesChunksHistogram = new Histogram({
  name: 'df_lines_chunks',
  help: 'Number of Elasticsearch chunks read per /lines page',
  buckets: [1, 2, 3, 5, 8, 13, 21, 34, 55, 100]
})

export const observeLinesChunks = (chunks: number): void => {
  linesChunksHistogram.observe(chunks)
}

const docValuesReadsCounter = new Counter({
  name: 'df_lines_docvalues_reads_total',
  help: 'Streamed /lines pages read from the doc values instead of the stored fields'
})

export const countDocValuesRead = (): void => { docValuesReadsCounter.inc() }

// the bytes budget of the process (read-budget.ts): bytes held by the /lines pages in progress, and the
// pages it refused (not ES errors: never counted in df_es_errors_total)
type ReadBytesSource = { held: number, takeHeldPeak (): number, takePagePeaks (): Record<'lines' | 'sheet', number> }
let readBytes: ReadBytesSource = { held: 0, takeHeldPeak: () => 0, takePagePeaks: () => ({ lines: 0, sheet: 0 }) }
export const collectReadBytes = (source: ReadBytesSource): void => { readBytes = source }
// eslint-disable-next-line no-new
new Gauge({
  name: 'df_read_bytes_held',
  help: 'ES bytes held by the /lines pages in progress in this process',
  collect () { this.set(readBytes.held) }
})
// the peaks since the last scrape: the spikes between two scrapes are not lost
// eslint-disable-next-line no-new
new Gauge({
  name: 'df_read_bytes_held_peak',
  help: 'Peak of df_read_bytes_held since the last scrape',
  collect () { this.set(readBytes.takeHeldPeak()) }
})
// eslint-disable-next-line no-new
new Gauge({
  name: 'df_read_bytes_page_peak',
  help: 'ES bytes of the largest /lines page since the last scrape, by kind (sheet: xlsx/ods)',
  labelNames: ['kind'],
  collect () {
    const peaks = readBytes.takePagePeaks()
    this.set({ kind: 'lines' }, peaks.lines)
    this.set({ kind: 'sheet' }, peaks.sheet)
  }
})

const readBytesRefusedCounter = new Counter({
  name: 'df_read_bytes_refused_total',
  help: '/lines pages refused by the bytes budget of the process (budget) or by their own cap (page); enforced="false": counted only, the page was served (READ_BYTES_BLOCKING=false)',
  labelNames: ['reason', 'enforced']
})

export const countReadBytesRefused = (reason: 'budget' | 'page', enforced = true): void => {
  readBytesRefusedCounter.inc({ reason, enforced: String(enforced) })
}

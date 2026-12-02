// metrics of the bounded Elasticsearch reads (no #config import: unit-testable)
import { Counter, Gauge, Histogram } from 'prom-client'

export type EsErrorStatusLabel = '400' | '429' | '499' | '503' | '504' | 'other'

export const esErrorStatusLabel = (status: number): EsErrorStatusLabel => {
  switch (status) {
    case 400: return '400'
    case 429: return '429'
    case 499: return '499'
    case 503: return '503'
    case 504: return '504'
    default: return 'other'
  }
}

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

// the bytes budget of the process (read-budget.ts): bytes held by the /lines pages in progress, and the
// pages it refused (not ES errors: never counted in df_es_errors_total)
let readBytesHeld = (): number => 0
export const collectReadBytesHeld = (held: () => number): void => { readBytesHeld = held }
// eslint-disable-next-line no-new
new Gauge({
  name: 'df_read_bytes_held',
  help: 'ES bytes held by the /lines pages in progress in this process',
  collect () { this.set(readBytesHeld()) }
})

const readBytesRefusedCounter = new Counter({
  name: 'df_read_bytes_refused_total',
  help: '/lines pages refused by the bytes budget of the process (budget) or by their own cap (page)',
  labelNames: ['reason']
})

export const countReadBytesRefused = (reason: 'budget' | 'page'): void => {
  readBytesRefusedCounter.inc({ reason })
}

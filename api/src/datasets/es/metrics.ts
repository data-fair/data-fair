// metrics of the bounded Elasticsearch reads (no #config import: unit-testable)
import { Counter, Histogram } from 'prom-client'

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

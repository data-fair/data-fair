// Pure planning of the chunked ("hidden pagination") reads of a large /lines page.
// Config-free on purpose: unit-testable without a config directory.

export const FIRST_CHUNK_ROWS = 1000
export const MIN_CHUNK_ROWS = 100

// Weight of an ES hit estimated before reading any, from the dataset's stored size: indexed bytes are
// counted as a csv export (storage-accounting.md), so the hit adds its envelope (_index, _id, sort…) and,
// per selected key, the key itself, its JSON punctuation and room for a value the csv does not hold
// (_i, _rand, _geopoint…). Doubled, to err on the small-chunk side: an average row hides the widest ones.
// undefined when nothing is stored (virtual datasets, some legacy ones): the first chunk stays fixed.
export const HIT_ENVELOPE_BYTES = 200
export const KEY_OVERHEAD_BYTES = 16
export const ESTIMATE_SAFETY = 2
export const estimateHitBytes = (indexedBytes: number | undefined, count: number | undefined, sourceKeys: string[]): number | undefined => {
  if (!indexedBytes || !count) return undefined
  const keys = sourceKeys.reduce((sum, key) => sum + key.length + KEY_OVERHEAD_BYTES, 0)
  return Math.ceil(ESTIMATE_SAFETY * (HIT_ENVELOPE_BYTES + indexedBytes / count + keys))
}

// rows of the first chunk: as many as the estimated hit weight lets into chunkBytes, never fewer than
// FIRST_CHUNK_ROWS (also the first chunk without an estimate); the next ones are sized from measures
// maxRows: the most rows one request may ask for, when the page is larger than that (a vector tile filled
// from several pages: elasticsearch refuses a request past its result window)
export const firstChunkRows = (pageSize: number, chunkBytes?: number, hitBytes?: number, maxRows = Infinity): number => {
  const estimated = chunkBytes && hitBytes ? Math.floor(chunkBytes / hitBytes) : 0
  return Math.min(pageSize, maxRows, Math.max(FIRST_CHUNK_ROWS, estimated))
}

// rows of the next chunk so that it weighs about chunkBytes, judging from the last measured chunk
export const nextChunkRows = (chunkBytes: number, rowsLeft: number, last: { bytes: number, rows: number }): number => {
  if (!last.rows || !last.bytes) return rowsLeft
  const target = Math.floor(chunkBytes / (last.bytes / last.rows))
  return Math.min(rowsLeft, Math.max(Math.min(MIN_CHUNK_ROWS, rowsLeft), target))
}

// size of the next iterHits request: maxSize at first, then about chunkBytes judging from the last response
export const iterRequestSize = (maxSize: number, chunkBytes: number, last?: { bytes: number, rows: number }): number =>
  last ? Math.min(maxSize, nextChunkRows(chunkBytes, Infinity, last)) : maxSize

export const firstChunkQuery = (esQuery: any, rows: number = firstChunkRows(esQuery.size)): any => ({ ...esQuery, size: Math.min(rows, esQuery.size) })

// next chunks never compute the total nor the aggregations; plain queries chain with search_after,
// collapsed ones (no search_after support) go by offset from the start of the page
export const nextChunkQuery = (
  firstQuery: any,
  state: { rowsRead: number, size: number, lastSort?: any[], collapsed: boolean, pageFrom: number }
): any => {
  const query: any = {}
  for (const key of Object.keys(firstQuery)) {
    if (['from', 'aggs', 'search_after', 'size', 'track_total_hits'].includes(key)) continue
    query[key] = firstQuery[key]
  }
  query.size = state.size
  query.track_total_hits = false
  if (state.collapsed) query.from = state.pageFrom + state.rowsRead
  else query.search_after = state.lastSort
  return query
}

export const chunkDone = (state: { rowsRead: number, pageSize: number, lastRequested: number, lastReturned: number }): boolean =>
  state.rowsRead >= state.pageSize || state.lastReturned < state.lastRequested

const units: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000 }
export const durationMs = (d: string | number): number => {
  if (typeof d === 'number') return d
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/.exec(d)
  if (!m) throw new Error(`invalid duration ${d}`)
  return Math.round(Number(m[1]) * units[m[2] ?? 'ms'])
}

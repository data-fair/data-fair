// Pure planning of the chunked ("hidden pagination") reads of a large /lines page.
// Config-free on purpose: unit-testable without a config directory.

export const FIRST_CHUNK_ROWS = 1000
export const MIN_CHUNK_ROWS = 100

export const firstChunkRows = (pageSize: number): number => Math.min(FIRST_CHUNK_ROWS, pageSize)

// rows of the next chunk so that it weighs about chunkBytes, judging from the last measured chunk
export const nextChunkRows = (chunkBytes: number, rowsLeft: number, last: { bytes: number, rows: number }): number => {
  if (!last.rows || !last.bytes) return rowsLeft
  const target = Math.floor(chunkBytes / (last.bytes / last.rows))
  return Math.min(rowsLeft, Math.max(Math.min(MIN_CHUNK_ROWS, rowsLeft), target))
}

// size of the next iterHits request: maxSize at first, then about chunkBytes judging from the last response
export const iterRequestSize = (maxSize: number, chunkBytes: number, last?: { bytes: number, rows: number }): number =>
  last ? Math.min(maxSize, nextChunkRows(chunkBytes, Infinity, last)) : maxSize

export const firstChunkQuery = (esQuery: any): any => ({ ...esQuery, size: firstChunkRows(esQuery.size) })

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

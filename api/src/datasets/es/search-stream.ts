import type { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import config from '#config'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import type { Client } from '@elastic/elasticsearch'
import { aliasName, applyCollapse, prepareQuery } from './commons.ts'
import { tooLongError, extractedHttpError } from './operations.ts'
import { type EsAbortContext, timedEsCall } from './abort.ts'
import { streamToSource } from './hits-stream.ts'
import type { LinesSource } from '../routes/lines-source.ts'
import { createChunkedSource, collectChunks, type OpenChunk, type ChunkedOptions } from './chunked-source.ts'
import { durationMs, estimateHitBytes, firstChunkRows } from './chunk-plan.ts'
import { observeLinesChunks } from './metrics.ts'
import type { PageBudget } from './read-budget.ts'
import { selectPreparedTile } from '../utils/prepared-tiles.ts'
import { docValueFields, useDocValues } from './doc-values.ts'
import { countDocValuesRead } from './metrics.ts'

export { streamToSource }

// no maxRetries: the client's own retries apply (connection errors and 502/503/504, never a timeout)
export type EsChunkOptions = { signal?: AbortSignal, requestTimeout: number | string, esTimeout: string }

// One shared low-level opener: same asStream request + querystring, same >=400 error decoding, same gunzip
// + abort wiring. Takes an already-built esQuery (callers do prepareQuery/applyCollapse and timedEsCall).
// Under `asStream` the client hands back the response body as a Node stream and does NOT auto-decompress,
// so we gunzip when the response is gzip-encoded.
export const openEsSearch = async (client: Client, index: string, esQuery: any, options: EsChunkOptions): Promise<Readable> => {
  const clientOptions: Record<string, any> = { meta: true, asStream: true, requestTimeout: options.requestTimeout }
  if (options.signal !== undefined) clientOptions.signal = options.signal

  const res = await client.transport.request({
    method: 'POST',
    path: `/${index}/_search`,
    body: esQuery,
    querystring: {
      // never return truncated results: when `timeout` elapses ES fails the request (504) rather than
      // returning partial hits — identical to the buffered `search`.
      allow_partial_search_results: 'false',
      timeout: options.esTimeout
    }
  }, clientOptions) as unknown as { body: Readable, statusCode: number, headers?: Record<string, any> }
  // with meta:true the transport returns a TransportResult ({ body, statusCode, headers }) — typed
  // structurally above to avoid depending on @elastic/transport's types directly
  const { body, statusCode } = res
  if (statusCode >= 400) {
    // asStream skips body deserialization, so surface a clean error before the first byte is written
    let raw = ''
    try { for await (const c of body) raw += c.toString() } catch { /* ignore */ }
    let parsed: any; try { parsed = JSON.parse(raw) } catch { /* non-json body */ }
    if (parsed?.timed_out || statusCode === 504) throw extractedHttpError(tooLongError)
    throw httpError(statusCode, parsed?.error?.reason || raw || 'Elasticsearch error')
  }

  const encoding = String(res.headers?.['content-encoding'] ?? '')
  const gzip = encoding.includes('gzip')
  const decoded: Readable = gzip ? body.pipe(createGunzip()) : body

  // Propagate client abort (socket close / request timeout) to the decoded stream.
  if (options.signal) {
    const signal = options.signal
    const onAbort = () => { if (!decoded.destroyed) decoded.destroy() }
    if (signal.aborted) onAbort()
    else {
      signal.addEventListener('abort', onAbort, { once: true })
      // the signal outlives the response (one per http request, e.g. a long ODS export)
      decoded.once('close', () => signal.removeEventListener('abort', onAbort))
    }
  }

  return decoded
}

// What the read of a vector tile adds to the read of a page:
// - pages: the tile is filled from this many pages of `size` rows (sampling=max: `size` is a page size
//   there, the chain reads them as one page of pages * size rows, no request asking for more than `size`);
// - preparedKey: each hit comes with the tile prepared for its line at index time (utils/prepared-tiles.ts).
export type TileRead = { pages: number, preparedKey?: string }

// The chained read shared by the streamed source and the raw chunks: the request of the buffered `search`
// (prepareQuery + applyCollapse) and the same chunk options for both.
const chunkedRead = (client: Client, dataset: any, query: any, abortContext: EsAbortContext, budget?: PageBudget, tile?: TileRead) => {
  const esQuery = prepareQuery(dataset, query)
  applyCollapse(esQuery, dataset, query)
  let maxRows: number | undefined
  if (tile?.preparedKey) selectPreparedTile(esQuery, tile.preparedKey, !!dataset._indexShape?.vtPreparedByKey)
  if (tile && tile.pages > 1) {
    // `size` stays what one request may ask for (prepareQuery checked it against maxPageSize)
    maxRows = esQuery.size
    esQuery.size *= tile.pages
  }
  const index = aliasName(dataset)
  const open: OpenChunk = (q, options) => openEsSearch(client, index, q, options)
  const chunkBytes = config.elasticsearch.chunkBytes
  const hitBytes = dataset.isVirtual ? undefined : estimateHitBytes(dataset.storage?.indexed?.size, dataset.count, esQuery._source ?? [])
  const options: Omit<ChunkedOptions, 'mapError'> = {
    chunkBytes,
    // a hit with its prepared tile is a few properties and one small tile (the line's own geometry clipped
    // and simplified for that tile), far from the stored line the estimate is made from: a full first request
    firstRows: tile?.preparedKey ? Math.min(esQuery.size, maxRows ?? Infinity) : firstChunkRows(esQuery.size, chunkBytes, hitBytes, maxRows),
    maxRows,
    timeoutMs: durationMs(config.elasticsearch.searchTimeout),
    signal: abortContext.signal,
    onDone: observeLinesChunks,
    onChunk: budget?.add,
    timed: fn => timedEsCall(abortContext, fn)
  }
  return { open, esQuery, options }
}

// The streamed source of a /lines page (json/csv/geojson): the same request as the buffered `search`, read
// with `asStream` in chunks of bounded byte size (createChunkedSource) — the hits are parsed incrementally
// by the splitter so no ES response is ever held whole. The pipeline then serializes rows on the fly and
// sends the assembled body, so chunking the source costs no observable behavior (same Link/ETag/next).
// Opening the first chunk rejects raw (for the caller's manageESError); later errors go through mapError.
export const chunkedSearchSource = async (client: Client, dataset: any, query: any, abortContext: EsAbortContext, mapError: (err: unknown) => Promise<never>, budget?: PageBudget): Promise<LinesSource> => {
  const { open, esQuery, options } = chunkedRead(client, dataset, query, abortContext, budget)
  // a narrow read of scalar columns comes from the doc values, ~10x faster than the stored fields (doc-values.ts)
  const fields = docValueFields(dataset, query, esQuery._source)
  if (fields) {
    useDocValues(esQuery, fields)
    countDocValuesRead()
  }
  return createChunkedSource(open, esQuery, { ...options, mapError })
}

// The same chained read for the formats rendered by a worker from the RAW ES response bytes (geojson2pbf
// for the neighbors/non-vtPrepared vector tiles, geojson2shp for shp and wkt, results2sheet for xlsx/ods):
// one decoded response per chunk, as the parts read, transferred as is (zero-copy) to the worker, which
// assembles and parses them and concatenates their hits (parseRawEsResponses) — no main-thread parse, no structured clone of the page.
// The chunks are read whole before the call returns: every error rejects it raw, for the caller's manageESError.
// `tile`: see TileRead.
export const searchRawChunks = async (client: Client, dataset: any, query: any, abortContext: EsAbortContext, budget?: PageBudget, tile?: TileRead): Promise<Buffer[][]> => {
  const { open, esQuery, options } = chunkedRead(client, dataset, query, abortContext, budget, tile)
  return collectChunks(open, esQuery, options)
}

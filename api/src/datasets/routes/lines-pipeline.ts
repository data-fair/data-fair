// Shared json/csv pipeline for the /lines endpoint.
//
// It consumes a `LinesSource` (see lines-source.ts: `{ hits: AsyncIterable<bulk>, tail() }`) and
// produces the response body by running the exact same per-hit `prepareResultItem` transform and (for csv)
// the exact same compiled per-row serializer (`outputs.compileForRequest`) that the buffered export uses.
//
// Memory strategy: stream the SOURCE (bounded raw input via the splitter) and serialize each row
// immediately, discarding the transformed objects — only the serialized bytes accumulate (flat
// allocations, never the full parsed/transformed object graph that drove old-gen GC). Rows accumulate in a
// BodyAccumulator (lines-body.ts): encoded to Buffers AND sha1-hashed per ~64KB batch inside consumeHits'
// every-500-rows yield, so no synchronous pass over the WHOLE body ever blocks the event loop (the
// previous single join + Express's full-body etag sha1 + utf8 encode inside res.send blocked for
// seconds on large exports — an accept-queue-overflow / liveness-probe aggravator). The accumulated
// parts are then written to the response SEQUENTIALLY (sendPreparedParts → res.endParts) — never
// concatenated — under backpressure and the bandwidth token bucket, consuming the parts array so memory
// decreases during the send. Because we assemble before sending, the last hit is known, so the response
// keeps its full HTTP semantics: the `Link` header + body `next` pagination, a weak content-derived ETag
// (opaque fingerprint, see BodyAccumulator) / Content-Length, and `304` on `If-None-Match`. A transform
// error throws before anything is sent → a clean HTTP status.
//
// The output MUST be byte-identical to the pre-refactor buffered `readLines`:
//   - JSON envelope: `{ total, next?, totalCollapse?, meta?, results:[…] }` (the exact key order Express's
//     JSON.stringify produced for the buffered result object), assembled by splicing pre-serialized rows.
//   - CSV: byte-equal to `outputs.results2csv` (same compileForRequest serializer, same prologue+rows).
// Both the buffered and streamed sources flow through the SAME single path here, so parity holds by
// construction — the source is the only thing that differs, never the observable response.

import { getFlatten } from '../utils/flatten.ts'
import * as esUtils from '../es/index.ts'
import { rewriteAttachmentUrl } from '../es/commons.ts'
import { hit2feature } from '../utils/geo-features.ts'
import * as outputs from '../utils/outputs.ts'
import { buildQueryHints } from '../../misc/utils/query-advice.ts'
import { reqDataset } from '../../misc/utils/req-context.ts'
import { reqPublicBaseUrl } from '../../misc/utils/public-base-url.ts'
import type { LinesSource } from './lines-source.ts'
import type { ApproxTotal } from '../es/approx-count.ts'
import type { PartsWriter } from '../../misc/utils/rate-limiting.ts'
import * as observe from '../../misc/utils/observe.ts'
import { compactColumns, rowValues } from '../utils/compact-json.ts'
import log from '@data-fair/lib-node/log.js'
import { STATUS_CODES } from 'node:http'
import { type NextContext, nextLinkHref, linkHeaderValue, BodyAccumulator, PartBatcher, jsonBodyPrefix, jsonBodySuffix, geojsonBodyPrefix, geojsonBodySuffix } from './lines-body.ts'

export type { NextContext }

// Send a fully-determined body as its accumulated parts, written sequentially — never concatenated. The
// assemble-then-send contract (ETag / Content-Length / Link known before the first byte) needs the body
// fully DETERMINED, not CONTIGUOUS: skipping the final Buffer.concat removes the 2×-body transient
// (parts + concat result both live at the concat instant) and, because the write loop consumes the parts
// array under backpressure (res.endParts), memory *decreases* during the send instead of pinning 1× body
// for a slow client. Reproduces what the pre-refactor send path emitted, byte-for-byte on the wire:
//   - `; charset=utf-8` appended to the content-type (set earlier via res.type), as res.send(string) did;
//   - ETag set, then `req.fresh` (If-None-Match AND If-Modified-Since) delegated to express's own
//     res.send: with the ETag pre-set and an empty chunk it runs exactly its 304 path (strip content
//     headers, no body) and nothing else — /lines 304s stay identical to every other route's;
//   - HEAD → headers only (Content-Length included), no body — manual, because express would compute
//     Content-Length from the empty chunk;
//   - explicit Content-Length (otherwise Node would switch to chunked transfer encoding — an observable
//     header change; it is also what the read-lines metrics observe on finish).
// res.endParts (installed by res.throttleEnd, see rate-limiting.ts) keeps the bandwidth token bucket and
// the send-slot queue-full teardown enforced — plain res.write calls would bypass both. It is a hard
// contract: a route reaching this without the rate-limiting middleware + res.throttleEnd() throws
// instead of silently skipping bandwidth limits (unit-test fakes install their own endParts).
const sendPreparedParts = (req: any, res: any, parts: Buffer[], length: number, etag: string): void => {
  const type = res.get('Content-Type')
  if (type && !type.includes('charset')) res.set('Content-Type', type + '; charset=utf-8')
  res.set('ETag', etag)
  res.status(200)
  if (req.fresh) return res.send('')
  res.set('Content-Length', String(length))
  if (req.method === 'HEAD') return res.end()
  res.endParts(parts)
}

// Sets the `Link: <…>; rel=next` header on `res` when the page is full (both json and csv rely on it —
// json additionally echoes the href in the body). Pure construction lives in lines-body.ts. Returns the
// href (for the json body) or undefined.
const setNextLink = (res: any, ctx: NextContext, count: number, lastHit: any): string | undefined => {
  const href = nextLinkHref(ctx, count, lastHit)
  if (href) res.set('Link', linkHeaderValue(href))
  return href
}

export interface StreamJsonContext extends NextContext {
  esSearchDurationMs: number
  // Source came from chunkedSearchSource (its hits still hold the raw stored `_attachment_url`) → prepareResultItem
  // must rewrite it. False when the source is search()'s esResponse (already rewritten). See commons.ts.
  rewriteAttachmentUrl?: boolean
  // Approximate-count mode (see es/approx-count.ts): when the capped ranked search overflows
  // (hits.total.relation === 'gte'), this lazy second ES request estimates the exact total from
  // the `_rand` sample slice (total + its margin of error). Only set by read.ts when the
  // getCountMode gates pass.
  approxTotal?: () => Promise<ApproxTotal>
  // q_mode=adapt transparency (see es/adaptive-q.ts): the words that were ignored in filtering.
  // Only set when adapt actually ignored at least one word. Lands in meta.ignoredWords.
  ignoredWords?: string[]
  // agent_text=true (see utils/agent-text.ts): renders `agentText` from the body's head and rows. The
  // rows are then kept as objects too: read.ts sets it only up to agentTextMaxSize rows (100, the MCP tool's max).
  agentText?: (body: Record<string, any>) => string
}

// Shared consumption loop for the three formats: bulks → a SYNCHRONOUS per-row serializer (a per-row await
// would reintroduce the microtask-per-hit overhead the bulk design removed), an event-loop yield every 500
// rows, count/lastHit tracking. On ANY error — a per-row transform throw or a mid-stream ES read error —
// destroy the source (releases the ES asStream connection) before rethrowing; without this the handler
// unwinds with the ES response stream still open.
export const consumeHits = async (source: LinesSource, perRow: (hit: any) => void, yieldEvery = 500): Promise<{ count: number, lastHit: any }> => {
  let count = 0
  let lastHit: any
  try {
    for await (const bulk of source.hits) {
      for (let k = 0; k < bulk.length; k++) {
        if (count % yieldEvery === yieldEvery - 1) await new Promise(resolve => setImmediate(resolve))
        perRow(bulk[k])
        count++
      }
      if (bulk.length) lastHit = bulk[bulk.length - 1]
    }
  } catch (err) {
    source.destroy?.()
    throw err
  }
  return { count, lastHit }
}

// Shared by streamJson/streamGeojson: read the total from the tail envelope and, in
// approximate-count mode, swap a capped overflow ('gte') for the `_rand`-sampled estimate;
// collect the transparency fields into `meta` (possibly empty — callers decide presence).
const resolveTotalMeta = async (tail: any, ctx: { approxTotal?: () => Promise<ApproxTotal>, ignoredWords?: string[] }): Promise<{ total: number | undefined, meta: Record<string, any> }> => {
  const meta: Record<string, any> = {}
  let total = tail?.hits?.total?.value
  if (total != null && tail?.hits?.total?.relation === 'gte' && ctx.approxTotal) {
    const estimate = await ctx.approxTotal()
    total = estimate.total
    meta.totalMarginPct = estimate.marginPct
  }
  if (ctx.ignoredWords?.length) meta.ignoredWords = ctx.ignoredWords
  return { total, meta }
}

// Drain the rest of the stream and return the envelope, destroying the source if the drain itself fails.
const safeTail = async (source: LinesSource): Promise<any> => {
  try {
    return await source.tail()
  } catch (err) {
    source.destroy?.()
    throw err
  }
}

// Materialize the whole source for the "hard" formats (xlsx / ods / geojson / shp / wkt / vector tiles)
// that genuinely need the full array (bbox, tile rendering, sheet building). Flattens the bulks.
export async function collect (source: LinesSource): Promise<any[]> {
  const items: any[] = []
  for await (const bulk of source.hits) for (let k = 0; k < bulk.length; k++) items.push(bulk[k])
  return items
}

// wkt=true parses + WKT-serializes the raw geometry column per row (unbounded vertex counts — a 500-row
// batch of large polygons measured ~600ms of sync work), so those requests yield 10x more often
const wktYieldEvery = (query: any) => query.wkt === 'true' ? 50 : 500

export async function streamJson (req: any, res: any, source: LinesSource, ctx: StreamJsonContext): Promise<void> {
  const dataset = reqDataset(req)
  const query = req.query
  const flatten = getFlatten(dataset, query.arrays === 'true')
  const resultCtx = esUtils.prepareResultContext(dataset, query)
  resultCtx.rewriteAttachmentUrl = ctx.rewriteAttachmentUrl

  // Serialize each row on the fly; keep only the encoded bytes (no transformed-object graph retained).
  const acc = new BodyAccumulator()
  let sep = ''
  const rows: any[] | undefined = ctx.agentText ? [] : undefined
  const { count, lastHit } = await consumeHits(source, hit => {
    const item = esUtils.prepareResultItem(hit, dataset, query, flatten, ctx.publicBaseUrl, resultCtx)
    rows?.push(item)
    acc.push(sep + JSON.stringify(item))
    sep = ','
  }, wktYieldEvery(query))
  const tail = await safeTail(source)

  // Head object key order: { total, next?, totalCollapse?, meta? } — then `,"results":[…]}` is
  // spliced so the bytes equal JSON.stringify of the equivalent object. `next` also goes into
  // the Link header. `meta` is presence-as-signal: absent unless it has something to say.
  const head: Record<string, any> = {}
  // total lives in the tail envelope (absent when track_total_hits:false — after= pages, count=false);
  // the buffered source's tail() is the esResponse itself, so both sources share this exact read.
  // Below the cap ES reports 'eq' and the response is unchanged (see resolveTotalMeta).
  const { total, meta } = await resolveTotalMeta(tail, ctx)
  if (total != null) head.total = total
  const nextHref = setNextLink(res, ctx, count, lastHit)
  if (nextHref) head.next = nextHref
  if (query.collapse && tail?.aggregations?.totalCollapse) head.totalCollapse = tail.aggregations.totalCollapse.value
  const hints = buildQueryHints(req, ctx.esSearchDurationMs)
  if (hints.length) meta.hints = hints
  if (Object.keys(meta).length) head.meta = meta
  if (ctx.agentText) head.agentText = ctx.agentText({ ...head, results: rows })

  const { parts, length, etag } = acc.finish(jsonBodyPrefix(head), jsonBodySuffix)
  sendPreparedParts(req, res.type('json'), parts, length, etag)
}

// format=compact-json: one JSON document, line-oriented — line 1 opens the envelope (`total` when ES
// counted exactly) and ends with `"columns":`, line 2 carries the column names and ends with
// `"rows":[`, then one array row per line, then a last line that closes the rows and carries the keys
// known only at the end (`next`, an estimated `total`…). Lines 1 and 2 are written once the first hit
// is in hand (or the source is found empty).
// Same source, same per-hit prepareResultItem and same ~64KB part batching as streamJson; only the end
// differs: each part goes to the throttled send queue as soon as it is complete (res.streamParts), so
// there is no Content-Length, no Link header and no content-derived ETag. The response starts with the
// first part (a small page: at the end): an error before it is a clean HTTP error; after it, an error line
// (not preceded by a comma, so the document no longer parses) then the response is destroyed without its
// final chunk.
export async function streamCompactJson (req: any, res: any, source: LinesSource, ctx: StreamJsonContext): Promise<void> {
  const dataset = reqDataset(req)
  const query = req.query
  const flatten = getFlatten(dataset, query.arrays === 'true')
  const resultCtx = esUtils.prepareResultContext(dataset, query)
  resultCtx.rewriteAttachmentUrl = ctx.rewriteAttachmentUrl
  const columns = compactColumns(dataset, query, resultCtx)

  const startResponse = () => {
    res.status(200)
    res.type('json')
    const type = res.get('Content-Type')
    if (type && !type.includes('charset')) res.set('Content-Type', type + '; charset=utf-8')
  }

  if (req.method === 'HEAD') {
    source.destroy?.()
    startResponse()
    res.end()
    return
  }

  // the response starts with its first part (status 200, headers, the send slot of res.streamParts): until a
  // part leaves, an error is still a plain HTTP error
  let writer: PartsWriter | undefined
  const batcher = new PartBatcher(part => {
    if (!writer) {
      startResponse()
      observe.readLinesMode(req, 'streamed-output')
      writer = res.streamParts() as PartsWriter
    }
    writer.push(part)
  })
  let firstLineWritten = false
  let totalOnFirstLine = false
  const writeFirstLine = () => {
    firstLineWritten = true
    // line 1 opens the envelope (with the exact total if known) up to `"columns":`, line 2 carries the column
    // names and ends with `"rows":[`
    const total = source.head?.()?.hits?.total
    let firstLine = '{'
    if (total?.relation === 'eq') {
      firstLine += '"total":' + JSON.stringify(total.value) + ','
      totalOnFirstLine = true
    }
    batcher.push(firstLine + '"columns":\n' + JSON.stringify(columns) + ',"rows":[')
  }

  let sep = '\n'
  try {
    const { count, lastHit } = await consumeHits(source, hit => {
      const item = esUtils.prepareResultItem(hit, dataset, query, flatten, ctx.publicBaseUrl, resultCtx)
      const row = JSON.stringify(rowValues(columns, item))
      if (!firstLineWritten) writeFirstLine()
      batcher.push(sep + row)
      sep = ',\n'
    }, wktYieldEvery(query))
    if (!firstLineWritten) writeFirstLine()
    const tail = await safeTail(source)

    // last line: the keys not on line 1, in the order of the json envelope
    const last: Record<string, any> = {}
    const { total, meta } = await resolveTotalMeta(tail, ctx)
    if (total != null && !totalOnFirstLine) last.total = total
    const nextHref = nextLinkHref(ctx, count, lastHit)
    if (nextHref) last.next = nextHref
    if (query.collapse && tail?.aggregations?.totalCollapse) last.totalCollapse = tail.aggregations.totalCollapse.value
    const hints = buildQueryHints(req, ctx.esSearchDurationMs)
    if (hints.length) meta.hints = hints
    if (Object.keys(meta).length) last.meta = meta
    const lastStr = JSON.stringify(last)
    batcher.push(lastStr === '{}' ? '\n]}' : '\n],' + lastStr.slice(1))
    batcher.flush()
    writer!.end()
  } catch (err: any) {
    // nothing has left yet: the route's error handling answers a plain HTTP error
    if (!writer) throw err
    source.destroy?.()
    batcher.flush()
    const status = err?.status ?? err?.statusCode ?? 500
    // the error handler never sees these errors: a server error is logged and counted (df_internal_error)
    // as it would have, and its message is hidden unless exposed, as it would have in production
    if (status >= 500) log.error('compact-json response interrupted', { code: 'compact-json-interrupted', err })
    const message = (status < 500 || err?.expose === true) ? (err?.message ?? String(err)) : (STATUS_CODES[status] ?? 'Server Error')
    // a complete line, so that a reader holding it before the cut can parse it; then the response is destroyed
    // (no final chunk: a cache never keeps the broken page)
    writer.abort(Buffer.from('\n' + JSON.stringify({ error: { status, message } }) + '\n'))
  }
}

export interface StreamCsvContext extends NextContext {
  // See StreamJsonContext.rewriteAttachmentUrl.
  rewriteAttachmentUrl?: boolean
}

export async function streamCsv (req: any, res: any, source: LinesSource, ctx: StreamCsvContext = {}): Promise<void> {
  const dataset = reqDataset(req)
  const query = req.query
  const flatten = getFlatten(dataset, query.arrays === 'true')
  const resultCtx = esUtils.prepareResultContext(dataset, query)
  resultCtx.rewriteAttachmentUrl = ctx.rewriteAttachmentUrl
  const publicBaseUrl = reqPublicBaseUrl(req)

  // Same compiled per-row serializer as the buffered export (results2csv / the old csvStreams Transform,
  // whose first push was `prologue + row(item)`): byte-identical output with no stream machinery — a
  // serializer throw propagates synchronously, before anything is sent, and there is no drain/error
  // plumbing to get wrong. Only the encoded bytes accumulate (no transformed-object graph retained).
  // Assemble + res.send at the end so csv keeps its Link-header pagination (its only pagination signal)
  // + ETag / Content-Length. An empty result set still yields the header row (the prologue).
  const { prologue, row } = outputs.compileForRequest(dataset, query)
  const acc = new BodyAccumulator()
  acc.push(prologue)
  const { count, lastHit } = await consumeHits(source, hit => {
    acc.push(row(esUtils.prepareResultItem(hit, dataset, query, flatten, publicBaseUrl, resultCtx)))
  }, wktYieldEvery(query))

  setNextLink(res, ctx, count, lastHit)
  const { parts, length, etag } = acc.finish('', '')
  sendPreparedParts(req, res.type('csv'), parts, length, etag)
}

export interface StreamGeojsonContext extends NextContext {
  rewriteAttachmentUrl?: boolean
  bbox?: any // value or Promise — awaited only after the hits are drained (lets the agg overlap consumption)
  // Same approximate-count / adapt hooks as StreamJsonContext — see there.
  approxTotal?: () => Promise<ApproxTotal>
  ignoredWords?: string[]
}

// GeoJSON is not a "hard" format: each hit maps to one Feature (geo.hit2feature) and the bbox comes from a
// separate bboxAgg call — so it streams the source exactly like json, serializing each Feature and dropping
// the object. Assembled body is byte-identical to `res.send(result2geojson(esResponse) + bbox)`: key order
// FeatureCollection → { type, total?, features, bbox? }. Content-type/disposition are set by read.ts.
export async function streamGeojson (req: any, res: any, source: LinesSource, ctx: StreamGeojsonContext): Promise<void> {
  const dataset = reqDataset(req)
  const flatten = getFlatten(dataset, true) // geojson preserves arrays (matches read.ts getFlatten(dataset, true))
  const publicBaseUrl = reqPublicBaseUrl(req)

  const acc = new BodyAccumulator()
  let sep = ''
  const { count, lastHit } = await consumeHits(source, hit => {
    const feature = hit2feature(hit, flatten)
    // like json/csv: a chunkedSearchSource source holds the raw stored _attachment_url → rewrite here (buffered
    // esResponse from search() already rewrote it, so ctx.rewriteAttachmentUrl is false there).
    if (ctx.rewriteAttachmentUrl && feature.properties._attachment_url) {
      feature.properties._attachment_url = rewriteAttachmentUrl(feature.properties._attachment_url, dataset, publicBaseUrl)
    }
    acc.push(sep + JSON.stringify(feature))
    sep = ','
  })
  const tail = await safeTail(source) // drain the stream to completion; total lives in the envelope
  // ctx.bbox may be a promise (read.ts starts the bboxAgg round trip and lets it overlap the hit
  // consumption); awaited only now, once the hits are drained, and before anything is sent.
  const bbox = await ctx.bbox

  setNextLink(res, ctx, count, lastHit)
  const { total, meta } = await resolveTotalMeta(tail, ctx)
  const { parts, length, etag } = acc.finish(geojsonBodyPrefix(total, Object.keys(meta).length ? meta : undefined), geojsonBodySuffix(bbox))
  sendPreparedParts(req, res, parts, length, etag)
}

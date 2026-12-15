import type { Readable } from 'node:stream'
import { firstChunkQuery, nextChunkQuery, nextChunkRows, chunkDone } from './chunk-plan.ts'
import { streamToSource } from './hits-stream.ts'
import { createHitSplitter } from './hits-splitter.ts'
import type { EsChunkOptions } from './search-stream.ts'
import type { LinesSource } from '../routes/lines-source.ts'

// Hidden pagination of a large /lines page: the page is read from ES in chunks of bounded byte size,
// chained with search_after (by offset for collapsed queries), under one deadline for the whole page.
// Config-free on purpose (search-stream.ts is imported for its type only): unit-tested with a fake opener.
//  - the first chunk is opened before the call resolves: its opening error rejects the call raw, for
//    read.ts's manageESError (a PageDeadlineError when the deadline caused it);
//  - every later error (any chunk's body, a later chunk's opening, a client abort) goes through
//    opts.mapError, because it surfaces in the pipeline's hit consumption, outside that mapping
//    (collectChunks is read whole within the call: it rejects them raw, as PageDeadlineError /
//    AbortError / the ES error, for the same manageESError);
//  - an error thrown by onChunk (a memory-budget refusal) stops the chain and propagates as is.

export type OpenChunk = (esQuery: any, options: EsChunkOptions) => Promise<Readable>

export interface ChunkedOptions {
  chunkBytes: number
  // rows of the first chunk (default: firstChunkRows' fixed one), from an estimate of the hit weight
  firstRows?: number
  // the most rows of one request (default: no other limit than the page)
  maxRows?: number
  timeoutMs: number
  signal?: AbortSignal
  mapError: (err: unknown) => Promise<never>
  onDone?: (chunks: number) => void
  onChunk?: (bytes: number) => void
  timed?: <T>(fn: () => Promise<T>) => Promise<T>
}

export class PageDeadlineError extends Error {
  name = 'TimeoutError'
  constructor () { super('The page was not read before its deadline.') }
}

const clientAbortError = (cause: unknown) => Object.assign(new Error('Request aborted (client disconnected).', { cause }), { name: 'AbortError' })

// one deadline for the whole page: the timer aborts the chunk in progress (its signal reaches the opener,
// which destroys the response stream, body read included)
const pageClock = (opts: ChunkedOptions) => {
  const controller = new AbortController()
  const start = Date.now()
  let expired = false
  const timer = setTimeout(() => { expired = true; controller.abort() }, opts.timeoutMs)
  return {
    signal: opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal,
    expired: () => expired,
    remainingMs: () => Math.max(1, opts.timeoutMs - (Date.now() - start)),
    clear: () => clearTimeout(timer)
  }
}

type ChunkStats = { rows: number, bytes: number, lastSort?: any[] }
// Reads one chunk's response. It yields the items the consumer of the chain gets (batches of hits for the
// streamed source, the response's parts once for the raw formats) and returns what the planner needs to
// open the next chunk. A generator because both happen: items out to the consumer, stats back to the chain.
type ChunkReader<T> = (stream: Readable, first: boolean) => AsyncGenerator<T, ChunkStats>

const startChain = async <T>(open: OpenChunk, esQuery: any, opts: ChunkedOptions, read: ChunkReader<T>) => {
  const clock = pageClock(opts)
  const timed = opts.timed ?? (<R>(fn: () => Promise<R>) => fn())
  const openChunk = (q: any) => {
    const remaining = clock.remainingMs()
    return timed(() => open(q, { signal: clock.signal, requestTimeout: remaining, esTimeout: remaining + 'ms' }))
  }
  const firstQuery = firstChunkQuery(esQuery, opts.firstRows)
  let current: Readable
  try {
    current = await openChunk(firstQuery)
  } catch (err) {
    clock.clear()
    throw clock.expired() ? new PageDeadlineError() : err
  }

  async function * items (): AsyncGenerator<T, void> {
    let rowsRead = 0
    let requested: number = firstQuery.size
    let chunks = 0
    let refusal: unknown
    try {
      for (;;) {
        const stats = yield * read(current, chunks === 0)
        chunks++
        rowsRead += stats.rows
        try { opts.onChunk?.(stats.bytes) } catch (err) { refusal = err; throw err }
        if (chunkDone({ rowsRead, pageSize: esQuery.size, lastRequested: requested, lastReturned: stats.rows })) break
        if (clock.signal.aborted) throw new Error('aborted between chunks')
        requested = nextChunkRows(opts.chunkBytes, Math.min(esQuery.size - rowsRead, opts.maxRows ?? Infinity), stats)
        current = await openChunk(nextChunkQuery(firstQuery, {
          rowsRead, size: requested, lastSort: stats.lastSort, collapsed: !!esQuery.collapse, pageFrom: esQuery.from ?? 0
        }))
      }
      opts.onDone?.(chunks)
    } catch (err) {
      if (err === refusal) throw err
      if (clock.expired()) return await opts.mapError(new PageDeadlineError())
      if (opts.signal?.aborted) return await opts.mapError(clientAbortError(err))
      return await opts.mapError(err)
    } finally {
      // on every exit (end, error, consumer leaving early): release the current response, stop the timer
      current.destroy()
      clock.clear()
    }
  }

  return { items: items(), destroy: () => { current.destroy(); clock.clear() } }
}

export const createChunkedSource = async (open: OpenChunk, esQuery: any, opts: ChunkedOptions): Promise<LinesSource> => {
  let envelope: any
  let head: any // the first chunk's, as soon as its first bulk is read
  const chain = await startChain(open, esQuery, opts, async function * (stream, first) {
    const src = streamToSource(stream)
    let rows = 0
    let last: any
    for await (const bulk of src.hits) {
      if (first) head ??= src.head?.()
      rows += bulk.length
      if (bulk.length) last = bulk[bulk.length - 1]
      yield bulk
    }
    const tail = await src.tail()
    if (first) head ??= src.head?.()
    if (first) envelope = tail // later chunks' envelopes are dropped: total & co. come from the first
    return { rows, bytes: src.bytesRead(), lastSort: last?.sort }
  })
  return {
    hits: chain.items,
    head: () => head,
    async tail () {
      // drain the rest of the chain (if not already done), as streamToSource's tail does
      while (!(await chain.items.next()).done) { /* dropped: the consumer did not want these hits */ }
      return envelope
    },
    destroy: chain.destroy
  }
}

// the reader of the raw formats: one item per chunk, its response as the parts read (a render worker
// assembles and parses them, nothing is copied here). The splitter gives the stats on the way: the hits
// counted, the last one kept as its pieces for its sort.
async function * responseParts (stream: Readable): AsyncGenerator<Buffer[], ChunkStats> {
  const parts: Buffer[] = []
  let bytes = 0
  let rows = 0
  let last: Buffer[] = []
  let open = false
  const splitter = createHitSplitter((piece, complete) => {
    if (!open) last = []
    last.push(piece)
    open = !complete
    if (complete) rows++
  })
  for await (const part of stream) {
    parts.push(part as Buffer)
    bytes += (part as Buffer).length
    splitter.write(part as Buffer)
  }
  splitter.end()
  yield parts
  return { rows, bytes, lastSort: rows ? JSON.parse(Buffer.concat(last).toString()).sort : undefined }
}

// The same chain for the formats served from raw ES response bytes (a render worker parses them): the
// decoded response of each chunk, as its parts, read before the call returns (every error rejects it raw).
export const collectChunks = async (open: OpenChunk, esQuery: any, opts: Omit<ChunkedOptions, 'mapError'>): Promise<Buffer[][]> => {
  const chain = await startChain(open, esQuery, { ...opts, mapError: err => Promise.reject(err) }, responseParts)
  return await Array.fromAsync(chain.items)
}

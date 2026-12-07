import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createChunkedSource, collectChunks, PageDeadlineError, type OpenChunk } from '../../../api/src/datasets/es/chunked-source.ts'
import type { EsChunkOptions } from '../../../api/src/datasets/es/search-stream.ts'
import { extractError } from '../../../api/src/datasets/es/operations.ts'

// Same envelope shape as search-stream.unit.spec.ts; `total` only when the query tracks it, as ES does.
const envelope = (hits: any[], total?: number) => Buffer.from(JSON.stringify({ took: 3, timed_out: false, _shards: { total: 1, successful: 1 }, hits: { ...(total !== undefined ? { total: { value: total, relation: 'eq' } } : {}), max_score: null, hits } }))
const chunked = (buf: Buffer, size: number) => Readable.from((function * () { for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size) })())
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)
// ~200 bytes per hit
const makeHits = (n: number) => Array.from({ length: n }, (_, i) => ({ _id: `id-${i}`, _score: null, sort: [i], _source: { i, pad: 'x'.repeat(140) } }))

// the opener's contract (openEsSearch): an aborted signal destroys the decoded stream
const wire = (stream: Readable, options: EsChunkOptions) => {
  options.signal?.addEventListener('abort', () => stream.destroy(), { once: true })
  return stream
}
const abortError = () => Object.assign(new Error('Request aborted'), { name: 'RequestAbortedError' })

type Behaviour = (q: any, options: EsChunkOptions, buf: Buffer) => Promise<Readable>
const fakeIndex = (n: number, behaviours: Record<number, Behaviour> = {}) => {
  const all = makeHits(n)
  const queries: any[] = []
  const options: EsChunkOptions[] = []
  const open: OpenChunk = async (q, o) => {
    queries.push(q); options.push(o)
    if (o.signal?.aborted) throw abortError()
    const start = q.search_after ? q.search_after[0] + 1 : (q.from ?? 0)
    const buf = envelope(all.slice(start, start + q.size), q.track_total_hits ? n : undefined)
    const behaviour = behaviours[queries.length - 1]
    if (behaviour) return behaviour(q, o, buf)
    return wire(chunked(buf, 1024), o)
  }
  return { open, queries, options }
}

// a stream that sends half the response then never ends
const hanging: Behaviour = async (q, o, buf) => {
  const s = new Readable({ read () {} })
  s.push(buf.subarray(0, buf.length / 2))
  return wire(s, o)
}

class Mapped extends Error {
  original: any
  constructor (original: any) { super('mapped'); this.original = original }
}
const mapper = () => {
  const received: any[] = []
  const mapError = async (err: unknown): Promise<never> => { received.push(err); throw new Mapped(err) }
  return { received, mapError }
}

const drain = async (src: { hits: AsyncIterable<any[]> }, onBulk?: (count: number) => void) => {
  const got: any[] = []
  for await (const bulk of src.hits) { got.push(...bulk); onBulk?.(got.length) }
  return got
}

const bigPage = () => ({ size: 2500, from: 0, track_total_hits: true, sort: ['_i'] })

test.describe('chunked-source', () => {
  test('chains search_after with measured sizes and yields every hit once, in order', async () => {
    const fake = fakeIndex(2500)
    const { mapError, received } = mapper()
    const src = await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError })
    const got = (await drain(src)).map(h => h.sort[0])
    assert.deepEqual(got, range(0, 2500))
    assert.equal(fake.queries[0].size, 1000)
    assert.equal(fake.queries[0].track_total_hits, true)
    assert.deepEqual(fake.queries[1].search_after, [999])
    assert.equal(fake.queries[1].track_total_hits, false)
    assert.equal(fake.queries[1].from, undefined)
    assert.ok(fake.queries.length >= 3, `${fake.queries.length} queries`)
    assert.equal((await src.tail()).hits.total.value, 2500)
    assert.equal(received.length, 0)
    for (const o of fake.options) {
      // the client's own retries stay: connection errors and 502/503/504, never a timeout
      assert.equal('maxRetries' in o, false)
      assert.ok(o.signal)
      assert.ok(typeof o.requestTimeout === 'number' && o.requestTimeout >= 1 && o.requestTimeout <= 5000)
      assert.match(o.esTimeout, /^\d+ms$/)
    }
  })

  test('a page of 1000 rows or less is one request', async () => {
    const fake = fakeIndex(2500)
    const src = await createChunkedSource(fake.open, { size: 20, from: 0, sort: ['_i'] }, { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError: mapper().mapError })
    assert.deepEqual((await drain(src)).map(h => h.sort[0]), range(0, 20))
    assert.equal(fake.queries.length, 1)
    assert.equal(fake.queries[0].size, 20)
  })

  test('size=0 still sends one request and returns the envelope', async () => {
    const fake = fakeIndex(2500)
    const src = await createChunkedSource(fake.open, { size: 0, track_total_hits: true }, { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError: mapper().mapError })
    assert.deepEqual(await drain(src), [])
    assert.equal(fake.queries.length, 1)
    assert.equal((await src.tail()).hits.total.value, 2500)
  })

  test('tail() alone drains the chain and returns the first envelope', async () => {
    const fake = fakeIndex(2500)
    const src = await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError: mapper().mapError })
    assert.equal((await src.tail()).hits.total.value, 2500)
    assert.ok(fake.queries.length >= 3)
  })

  test('stops on a short chunk (end of results)', async () => {
    const fake = fakeIndex(1200)
    const src = await createChunkedSource(fake.open, { size: 10000, sort: ['_i'] }, { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError: mapper().mapError })
    assert.deepEqual((await drain(src)).map(h => h.sort[0]), range(0, 1200))
    assert.equal(fake.queries.length, 2)
  })

  test('collapsed pages go by offset', async () => {
    const fake = fakeIndex(2500)
    const src = await createChunkedSource(fake.open, { ...bigPage(), collapse: { field: 'g' } }, { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError: mapper().mapError })
    assert.deepEqual((await drain(src)).map(h => h.sort[0]), range(0, 2500))
    assert.equal(fake.queries[1].from, 1000)
    assert.equal(fake.queries[1].search_after, undefined)
    assert.deepEqual(fake.queries[1].collapse, { field: 'g' })
  })

  test('a later chunk error goes through mapError and destroys the stream', async () => {
    const err429 = Object.assign(new Error('too many requests'), { statusCode: 429 })
    const fake = fakeIndex(2500, { 1: async () => { throw err429 } })
    const { mapError, received } = mapper()
    const src = await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError })
    await assert.rejects(drain(src), (err: any) => err instanceof Mapped && err.original === err429)
    assert.equal(received.length, 1)
    assert.equal(fake.queries.length, 2)
  })

  test('a body error of a later chunk goes through mapError', async () => {
    let second: Readable | undefined
    const fake = fakeIndex(2500, {
      1: async (q, o, buf) => {
        const s = new Readable({ read () {} })
        s.push(buf.subarray(0, buf.length / 2))
        setImmediate(() => s.destroy(new Error('socket hang up')))
        second = s
        return wire(s, o)
      }
    })
    const { mapError, received } = mapper()
    const src = await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError })
    await assert.rejects(drain(src), (err: any) => err instanceof Mapped && err.original.message === 'socket hang up')
    assert.equal(received.length, 1)
    assert.ok(second?.destroyed)
  })

  test('a body error of the first chunk goes through mapError', async () => {
    const fake = fakeIndex(2500, {
      0: async (q, o, buf) => {
        const s = new Readable({ read () {} })
        s.push(buf.subarray(0, buf.length / 2))
        setImmediate(() => s.destroy(new Error('socket hang up')))
        return wire(s, o)
      }
    })
    const { mapError, received } = mapper()
    const src = await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError })
    await assert.rejects(drain(src), (err: any) => err instanceof Mapped && err.original.message === 'socket hang up')
    assert.equal(received.length, 1)
    assert.equal(fake.queries.length, 1)
  })

  test('the deadline aborts a hanging body as a TimeoutError', async () => {
    const fake = fakeIndex(2500, { 1: hanging })
    const { mapError, received } = mapper()
    const start = Date.now()
    const src = await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 100, mapError })
    await assert.rejects(drain(src), Mapped)
    assert.ok(Date.now() - start < 1000)
    assert.equal(received.length, 1)
    assert.ok(received[0] instanceof PageDeadlineError)
    assert.equal(received[0].name, 'TimeoutError')
  })

  test('the deadline during the first opening rejects the call with a TimeoutError, unmapped', async () => {
    const { mapError, received } = mapper()
    const open: OpenChunk = (q, o) => new Promise((resolve, reject) => o.signal?.addEventListener('abort', () => reject(abortError()), { once: true }))
    await assert.rejects(createChunkedSource(open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 50, mapError }), (err: any) => err.name === 'TimeoutError')
    assert.equal(received.length, 0)
  })

  test('a first-chunk failure rejects the call unmapped', async () => {
    const err400 = Object.assign(new Error('bad query'), { statusCode: 400 })
    const fake = fakeIndex(2500, { 0: async () => { throw err400 } })
    const { mapError, received } = mapper()
    await assert.rejects(createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError }), (err: any) => err === err400)
    const rawFake = fakeIndex(2500, { 0: async () => { throw err400 } })
    await assert.rejects(collectChunks(rawFake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000 }), (err: any) => err === err400)
    assert.equal(received.length, 0)
  })

  test('a client abort between chunks sends no further chunk', async () => {
    const fake = fakeIndex(2500)
    const { mapError, received } = mapper()
    const controller = new AbortController()
    const src = await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError, signal: controller.signal, onChunk: () => controller.abort() })
    await assert.rejects(drain(src), Mapped)
    assert.equal(fake.queries.length, 1)
    assert.equal(received.length, 1)
    assert.equal(received[0].name, 'AbortError')
  })

  test('a client abort during a chunk stops the chain', async () => {
    const fake = fakeIndex(2500)
    const { mapError, received } = mapper()
    const controller = new AbortController()
    const src = await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError, signal: controller.signal })
    await assert.rejects(drain(src, count => { if (count > 1000) controller.abort() }), Mapped)
    assert.equal(fake.queries.length, 2)
    assert.equal(received.length, 1)
    assert.equal(received[0].name, 'AbortError')
  })

  test('firstRows sizes the first chunk: a page within it is one request', async () => {
    const fake = fakeIndex(2500)
    const got = await drain(await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError: mapper().mapError, firstRows: 2500 }))
    assert.equal(got.length, 2500)
    assert.deepEqual(fake.queries.map(q => q.size), [2500])
    const raw = fakeIndex(2500)
    await collectChunks(raw.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, firstRows: 2500 })
    assert.deepEqual(raw.queries.map(q => q.size), [2500])
  })

  test('collectChunks returns each chunk raw, as the parts read, chained the same way', async () => {
    const streamed = fakeIndex(2500)
    await drain(await createChunkedSource(streamed.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError: mapper().mapError }))
    const raw = fakeIndex(2500)
    const readParts = new Set<Buffer>()
    const open: OpenChunk = async (q, o) => (await raw.open(q, o)).on('data', (p: Buffer) => readParts.add(p))
    const chunks = await collectChunks(open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000 })
    assert.equal(chunks.length, raw.queries.length)
    // no copy on the main thread: the parts are the stream's own buffers
    assert.ok(chunks.every(parts => parts.length > 1 && parts.every(p => readParts.has(p))))
    assert.deepEqual(chunks.flatMap(parts => JSON.parse(Buffer.concat(parts).toString()).hits.hits.map((h: any) => h.sort[0])), range(0, 2500))
    assert.deepEqual(raw.queries, streamed.queries)
  })

  // collectChunks is awaited whole inside the route's try: a later chunk's error rejects it raw, and the
  // route's manageESError maps it (extractError gives its status) as it maps a first chunk's error
  test('collectChunks rejects a later chunk error raw, as manageESError maps it', async () => {
    const deadline = fakeIndex(2500, { 1: hanging })
    await assert.rejects(collectChunks(deadline.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 100 }),
      (err: any) => err instanceof PageDeadlineError && extractError(err).status === 504)
    const controller = new AbortController()
    const aborted = fakeIndex(2500)
    await assert.rejects(collectChunks(aborted.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, signal: controller.signal, onChunk: () => controller.abort() }),
      (err: any) => err.name === 'AbortError' && extractError(err).status === 499)
    assert.equal(aborted.queries.length, 1)
    const err502 = Object.assign(new Error('bad gateway'), { status: 502 })
    const failing = fakeIndex(2500, { 1: async () => { throw err502 } })
    await assert.rejects(collectChunks(failing.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000 }),
      (err: any) => err === err502 && extractError(err).status === 502)
  })

  test('onDone reports the number of chunks', async () => {
    const fake = fakeIndex(2500)
    const done: number[] = []
    await drain(await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError: mapper().mapError, onDone: n => done.push(n) }))
    assert.deepEqual(done, [fake.queries.length])
    const raw = fakeIndex(2500)
    const rawDone: number[] = []
    await collectChunks(raw.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, onDone: n => rawDone.push(n) })
    assert.deepEqual(rawDone, [raw.queries.length])
  })

  test('onChunk receives each chunk bytes, and its error stops the chain unmapped', async () => {
    const fake = fakeIndex(2500)
    const { mapError, received } = mapper()
    const sizes: number[] = []
    const refusal = new Error('over budget')
    const src = await createChunkedSource(fake.open, bigPage(), {
      chunkBytes: 64 * 1024,
      timeoutMs: 5000,
      mapError,
      onChunk: bytes => { sizes.push(bytes); if (sizes.length === 2) throw refusal }
    })
    await assert.rejects(drain(src), (err: any) => err === refusal)
    assert.equal(fake.queries.length, 2)
    assert.equal(received.length, 0)
    assert.ok(sizes[0] > 1000 * 150, `first chunk ${sizes[0]} bytes`)
  })

  test('timed wraps the opening of each chunk', async () => {
    const fake = fakeIndex(2500)
    let calls = 0
    const timed = async <T>(fn: () => Promise<T>): Promise<T> => { calls++; return await fn() }
    await drain(await createChunkedSource(fake.open, bigPage(), { chunkBytes: 64 * 1024, timeoutMs: 5000, mapError: mapper().mapError, timed }))
    assert.equal(calls, fake.queries.length)
  })
})

import { Readable } from 'node:stream'
import { itemError } from './msearch.ts'

// The streamed reads (/lines pages, exports, tiles) take the raw bytes of a `_search` response: the native hit
// scanner, the splitter and the render workers read them without parsing the whole response. The read goes
// through a `_msearch` of one search (msearch.ts), whose response wraps that body:
//   {"took":N,"responses":[ <the _search body>,"status":200} ]}
// This strips the envelope as the bytes arrive, without copying them: the head is matched on the first bytes,
// the parts are held back while the final `]}` may be in the ones after them. The item keeps its trailing "status":200, a key no reader uses.
// A failed search comes as an item whose first key is "error": the promise rejects with the ResponseError a
// direct request throws, before any byte is given to the caller.

const HEAD = /^\{"took":\d+,"responses":\[/
const FIRST_KEY = /^\{"([^"\\]*)"/
const MAX_HEAD = 256
const TAIL = ']}'

const unexpected = () => new Error('unexpected _msearch envelope')

export const unwrapMsearchStream = async (body: Readable, meta: any): Promise<Readable> => {
  const iter = body[Symbol.asyncIterator]()
  const parts: Buffer[] = []
  let headBytes = Buffer.alloc(0)
  let prefixLength = -1
  let isError = false
  while (prefixLength === -1) {
    const { value, done } = await iter.next()
    if (done) throw unexpected()
    const part = value as Buffer
    parts.push(part)
    if (headBytes.length < MAX_HEAD) headBytes = Buffer.concat([headBytes, part.subarray(0, MAX_HEAD - headBytes.length)])
    const text = headBytes.toString()
    const head = HEAD.exec(text)
    if (!head) {
      if (headBytes.length >= MAX_HEAD) throw unexpected()
      continue
    }
    const key = FIRST_KEY.exec(text.slice(head[0].length))
    if (!key) {
      if (headBytes.length >= MAX_HEAD) throw unexpected()
      continue
    }
    isError = key[1] === 'error'
    prefixLength = Buffer.byteLength(head[0])
  }

  if (isError) {
    for (;;) {
      const { value, done } = await iter.next()
      if (done) break
      parts.push(value as Buffer)
    }
    const item = JSON.parse(Buffer.concat(parts).toString()).responses?.[0]
    if (!item?.error) throw unexpected()
    throw itemError(item, meta)
  }

  async function * unwrapped () {
    // whole parts are held back while the ones after them may hold the final `]}`, and yielded as they are: a
    // part read from the socket owns its memory, the render workers take it without copying (worker-transfer.ts)
    const held: Buffer[] = []
    let heldBytes = 0
    function * write (part: Buffer) {
      if (!part.length) return
      held.push(part)
      heldBytes += part.length
      while (held.length > 1 && heldBytes - held[0].length >= TAIL.length) {
        const first = held.shift()!
        heldBytes -= first.length
        yield first
      }
    }
    try {
      let skip = prefixLength
      for (const part of parts) {
        const rest = skip >= part.length ? part.subarray(part.length) : part.subarray(skip)
        skip = Math.max(0, skip - part.length)
        yield * write(rest)
      }
      for (;;) {
        const { value, done } = await iter.next()
        if (done) break
        yield * write(value as Buffer)
      }
      const last = held.length === 1 ? held[0] : Buffer.concat(held)
      if (last.subarray(last.length - TAIL.length).toString() !== TAIL) throw unexpected()
      if (last.length > TAIL.length) yield last.subarray(0, last.length - TAIL.length)
    } finally {
      if (!body.destroyed) body.destroy()
    }
  }
  const out = Readable.from(unwrapped(), { objectMode: false })
  // destroyed before or while waiting for a part (a client abort): the generator cannot run its finally
  out.once('close', () => { if (!body.destroyed) body.destroy() })
  return out
}

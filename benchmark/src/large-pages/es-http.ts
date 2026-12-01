// Plain-HTTP access to Elasticsearch (the v8 client refuses ES 7 servers), with
// streamed byte counting: a 250 MB response is never held, only counted.

export type SearchBytesResult = { status: number, bytes: number, hits: number, lastSort: unknown[] | null, errorType?: string }

const TAIL_SIZE = 256 * 1024
const HIT_MARKER = '"_index":'
const SEARCH_QS = 'allow_partial_search_results=false&timeout=45s'

export async function esJson (base: string, method: string, path: string, body?: unknown, timeoutMs?: number): Promise<any> {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 500)}`)
  return JSON.parse(text)
}

// The last `"sort":[...]` array of the text, null when absent or truncated.
export function lastSortFromTail (tail: string): unknown[] | null {
  const key = '"sort":['
  const start = tail.lastIndexOf(key)
  if (start === -1) return null
  const arrayStart = start + key.length - 1
  let depth = 0
  let inString = false
  for (let i = arrayStart; i < tail.length; i++) {
    const c = tail[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '[') depth++
    else if (c === ']' && --depth === 0) {
      try {
        return JSON.parse(tail.slice(arrayStart, i + 1))
      } catch {
        return null
      }
    }
  }
  return null
}

function countOccurrences (text: string): number {
  let count = 0
  let pos = text.indexOf(HIT_MARKER)
  while (pos !== -1) {
    count++
    pos = text.indexOf(HIT_MARKER, pos + HIT_MARKER.length)
  }
  return count
}

export async function searchBytes (base: string, index: string, body: Record<string, unknown>, timeoutMs?: number): Promise<SearchBytesResult> {
  const res = await fetch(`${base}/${index}/_search?${SEARCH_QS}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
    body: JSON.stringify(body),
    signal: timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
  })
  if (res.status >= 400) {
    const text = await res.text()
    let errorType: string | undefined
    try {
      const err = JSON.parse(text).error
      errorType = typeof err === 'string' ? err : err?.type
    } catch { /* not json */ }
    return { status: res.status, bytes: Buffer.byteLength(text), hits: 0, lastSort: null, errorType }
  }
  const decoder = new TextDecoder()
  let bytes = 0
  let hits = 0
  let tail = ''
  // shorter than the marker: cannot hold an occurrence, so none is counted twice
  let carry = ''
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength
    const text = decoder.decode(chunk, { stream: true })
    hits += countOccurrences(carry + text)
    carry = (carry + text).slice(-(HIT_MARKER.length - 1))
    tail = (tail + text).slice(-TAIL_SIZE)
  }
  const rest = decoder.decode()
  if (rest) tail = (tail + rest).slice(-TAIL_SIZE)
  return { status: res.status, bytes, hits, lastSort: lastSortFromTail(tail) }
}

import { searchBytes } from './es-http.ts'
import type { SearchBytesResult } from './es-http.ts'

export type Variant = 'single' | 'chunks-500' | 'chunks-1000' | 'chunks-2000' | 'chunks-bytes'
export const variants: Variant[] = ['single', 'chunks-500', 'chunks-1000', 'chunks-2000', 'chunks-bytes']

export type PageResult = { outcome: 'ok' | '429' | 'error', ms: number, bytes: number, chunks: number[], chunkBytes: number[], errorType?: string }

const REQUEST_TIMEOUT_MS = 120_000

type Search = (base: string, index: string, body: Record<string, unknown>, timeoutMs?: number) => Promise<SearchBytesResult>

export function chunkPlan (variant: Variant, pageSize: number, estBytesPerDoc: number, targetBytes = 16_000_000): number[] {
  let size: number
  if (variant === 'single') size = pageSize
  else if (variant === 'chunks-bytes') {
    size = estBytesPerDoc <= 0 ? 1000 : Math.min(pageSize, Math.max(1, Math.floor(targetBytes / estBytesPerDoc)))
  } else size = Number(variant.slice('chunks-'.length))
  const plan: number[] = []
  for (let left = pageSize; left > 0; left -= size) plan.push(Math.min(size, left))
  return plan
}

export function pageBody (size: number, searchAfter: unknown[] | null, first: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = { size, sort: ['_i'], track_total_hits: first }
  if (searchAfter) body.search_after = searchAfter
  return body
}

export async function fetchPage (
  base: string, index: string, variant: Variant, start: unknown[] | null, estBytesPerDoc: number,
  { search = searchBytes }: { search?: Search } = {}
): Promise<PageResult> {
  const pageSize = 10_000
  const chunks = chunkPlan(variant, pageSize, estBytesPerDoc)
  const chunkBytes: number[] = []
  const t0 = performance.now()
  let bytes = 0
  let searchAfter = start
  const done = (outcome: PageResult['outcome'], errorType?: string): PageResult => {
    const r: PageResult = { outcome, ms: performance.now() - t0, bytes, chunks, chunkBytes }
    if (errorType) r.errorType = errorType
    return r
  }
  for (let k = 0; k < chunks.length; k++) {
    let res: SearchBytesResult
    try {
      res = await search(base, index, pageBody(chunks[k], searchAfter, k === 0 && start === null), REQUEST_TIMEOUT_MS)
    } catch (err) {
      // a node that dies mid-response cuts the connection; a node stuck in GC never answers
      return done('error', (err as Error).name === 'TimeoutError' ? 'timeout' : 'connection')
    }
    bytes += res.bytes
    chunkBytes.push(res.bytes)
    if (res.status === 429) return done('429', res.errorType)
    if (res.status >= 400) return done('error', res.errorType ?? `http_${res.status}`)
    if (res.status !== 200) return done('error', `http_${res.status}`)
    if (res.hits < chunks[k]) return done('error', 'short-page')
    if (k < chunks.length - 1 && res.lastSort === null) return done('error', 'missing_search_after')
    searchAfter = res.lastSort
  }
  return done('ok')
}

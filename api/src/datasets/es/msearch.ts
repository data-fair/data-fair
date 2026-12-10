import { errors, type Client } from '@elastic/elasticsearch'
import type { EsAbortContext } from './abort.ts'

// Every read on a dataset goes through a `_msearch` of one search: the index target is in the body, not in
// the URL. A virtual dataset targets the indices of all its leaves joined by commas, and ES refuses a
// request line longer than http.max_initial_line_length (4kb by default), which a tree of about 85 leaves
// reaches. The options a direct `_search` takes in its querystring go in the header
// (allow_partial_search_results) or in the search body (timeout). The answer is the `_search` one: the
// item's body, or the item's failure thrown as the ResponseError a direct request throws.
// A failure of the whole `_msearch` (a body ES cannot parse) is an HTTP error, thrown by the client as is.
// No #config import: unit-testable, callers pass the options.

export type SearchOptions = { allowPartial?: boolean, timeout?: string | number, requestCache?: boolean, ignoreUnavailable?: boolean }

export const msearchBody = (index: string, search: any, options: SearchOptions = {}): any[] => {
  const header: Record<string, any> = { index }
  if (options.allowPartial !== undefined) header.allow_partial_search_results = options.allowPartial
  if (options.requestCache !== undefined) header.request_cache = options.requestCache
  if (options.ignoreUnavailable !== undefined) header.ignore_unavailable = options.ignoreUnavailable
  const body = options.timeout !== undefined ? { ...search, timeout: options.timeout } : search
  return [header, body]
}

// the error a direct request fails with: same status, same body
export const itemError = (item: { error: any, status: number }, meta: any): errors.ResponseError => {
  return new errors.ResponseError({ ...meta, statusCode: item.status, body: { error: item.error, status: item.status } })
}

export const searchOne = async (client: Client, index: string, search: any, options: SearchOptions = {}, abortContext?: EsAbortContext): Promise<any> => {
  const res: any = await client.transport.request({
    method: 'POST',
    path: '/_msearch',
    bulkBody: msearchBody(index, search, options)
  }, { ...abortContext, meta: true })
  const { status, ...item } = res.body.responses[0]
  if (item.error) throw itemError({ error: item.error, status }, res)
  return item
}

export const countOne = async (client: Client, index: string, query: any | undefined, abortContext?: EsAbortContext): Promise<number> => {
  const search: Record<string, any> = { size: 0, track_total_hits: true }
  if (query !== undefined) search.query = query
  const response = await searchOne(client, index, search, {}, abortContext)
  return response.hits.total.value
}

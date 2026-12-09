import { gunzipSync } from 'node:zlib'

// Elasticsearch refuses a request whose initial line (method, path and querystring) is longer than
// http.max_initial_line_length (4kb by default) with a too_long_http_line_exception. A virtual dataset
// targets the indices of all its leaves joined by commas (aliasName), so a tree of about 85 leaves is
// enough to pass it. A _search, _count or _msearch whose target is longer than maxTargetBytes is sent
// as a _msearch with the target in the body, which has no such limit, and the response is reshaped to
// the one the original endpoint gives: callers see no difference. Config-free, used by es-connection.ts.

export type EsConnectionParams = {
  method: string
  path: string
  querystring?: string
  body?: any
  headers?: Record<string, any>
}

export type LongTargetEndpoint = '_search' | '_count' | '_msearch'

export type LongTargetRewrite = { endpoint: LongTargetEndpoint, params: EsConnectionParams }

const PATH = /^\/([^/]+)\/(_search|_count|_msearch)$/

// where the querystring parameters of a _search or a _count go in a _msearch; any other parameter
// leaves the request as it is (ES then refuses it as before, rather than running it differently)
const HEADER_PARAMS = new Set(['allow_partial_search_results', 'request_cache', 'preference', 'routing', 'search_type', 'ignore_unavailable', 'allow_no_indices', 'expand_wildcards', 'ignore_throttled', 'ccs_minimize_roundtrips'])
const BODY_PARAMS = new Set(['timeout', 'track_total_hits', 'size', 'from', 'terminate_after'])
const MSEARCH_PARAMS = new Set(['typed_keys', 'rest_total_hits_as_int', 'max_concurrent_shard_requests'])

const parseValue = (value: string) => {
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^\d+$/.test(value)) return Number(value)
  return value
}

const bodyText = (body: any, headers: Record<string, any>): string | null => {
  if (body == null || body === '') return ''
  if (typeof body === 'string') return body
  if (Buffer.isBuffer(body)) {
    const gzipped = String(headers['content-encoding'] ?? '').includes('gzip')
    return (gzipped ? gunzipSync(body) : body).toString()
  }
  return null // a stream body: never the case of a search
}

export const rewriteLongTarget = (params: EsConnectionParams, maxTargetBytes: number): LongTargetRewrite | null => {
  const match = PATH.exec(params.path)
  if (!match) return null
  let target: string
  try {
    target = decodeURIComponent(match[1])
  } catch {
    return null
  }
  if (Buffer.byteLength(target) <= maxTargetBytes) return null
  const endpoint = match[2] as LongTargetEndpoint
  const headers: Record<string, any> = { ...params.headers }
  const text = bodyText(params.body, headers)
  if (text === null) return null

  let lines: any[]
  let querystring = params.querystring ?? ''
  if (endpoint === '_msearch') {
    // the target becomes the index of each search that does not name its own
    lines = text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
    for (let i = 0; i < lines.length; i += 2) {
      if (!lines[i].index) lines[i].index = target
    }
  } else {
    const header: Record<string, any> = { index: target }
    const search: Record<string, any> = text.trim() ? JSON.parse(text) : {}
    const msearchQuery = new URLSearchParams()
    for (const [key, value] of new URLSearchParams(querystring)) {
      if (HEADER_PARAMS.has(key)) header[key] = parseValue(value)
      else if (BODY_PARAMS.has(key)) search[key] = parseValue(value)
      else if (endpoint === '_search' && MSEARCH_PARAMS.has(key)) msearchQuery.set(key, value)
      else return null
    }
    if (endpoint === '_count') {
      search.size = 0
      search.track_total_hits = true
    }
    lines = [header, search]
    querystring = msearchQuery.toString()
  }

  const body = lines.map(line => JSON.stringify(line)).join('\n') + '\n'
  // sent and read uncompressed: the response is parsed here to be reshaped
  delete headers['content-encoding']
  delete headers['accept-encoding']
  const contentType = String(headers['content-type'] ?? '')
  headers['content-type'] = contentType.includes('vnd.elasticsearch+json')
    ? contentType.replace('vnd.elasticsearch+json', 'vnd.elasticsearch+x-ndjson')
    : 'application/x-ndjson'
  headers['content-length'] = String(Buffer.byteLength(body))
  return { endpoint, params: { ...params, path: '/_msearch', querystring, body, headers } }
}

// the response the original endpoint would have given, from the _msearch one; the response of a
// _msearch, or a failure of the _msearch itself, is returned as it is
export const reshapeLongTargetResponse = (endpoint: LongTargetEndpoint, statusCode: number, text: string): { statusCode: number, body: string } => {
  if (endpoint === '_msearch' || statusCode >= 400) return { statusCode, body: text }
  let item: any
  try {
    item = JSON.parse(text).responses?.[0]
  } catch {
    return { statusCode, body: text }
  }
  if (!item) return { statusCode, body: text }
  if (item.error) {
    // the body of the same failure on a direct request: the client turns it into the same ResponseError
    const status = item.status ?? 500
    return { statusCode: status, body: JSON.stringify({ error: item.error, status }) }
  }
  const { status, ...response } = item
  if (endpoint === '_count') {
    const total = response.hits.total
    return { statusCode: 200, body: JSON.stringify({ count: typeof total === 'number' ? total : total.value, _shards: response._shards }) }
  }
  return { statusCode: status ?? 200, body: JSON.stringify(response) }
}

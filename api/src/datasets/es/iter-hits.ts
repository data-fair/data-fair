import config from '#config'
import es from '#es'
import type { Client } from '@elastic/elasticsearch'
import type { Dataset } from '#types'
import { prepareQuery, aliasName } from './commons.ts'
import { type EsAbortContext, timedEsCall } from './abort.ts'
import { openEsSearch } from './search-stream.ts'
import { durationMs, iterRequestSize } from './chunk-plan.ts'

// One search read raw (not through the client's own deserialization) and weighed: the response is collected
// into a buffer, parsed once, and its length in bytes is what sizes the next request of an iteration.
// It does not bill the compute budget: iterHits does (timedEsCall), the ODS export does not.
export const searchBuffered = async (client: Client, index: string, esQuery: any, abortContext?: EsAbortContext): Promise<{ body: any, bytes: number }> => {
  const searchTimeout = config.elasticsearch.searchTimeout
  const stream = await openEsSearch(client, index, esQuery, abortContext
    ? { signal: abortContext.signal, requestTimeout: abortContext.requestTimeout, maxRetries: abortContext.maxRetries, esTimeout: searchTimeout }
    : { requestTimeout: durationMs(searchTimeout), esTimeout: searchTimeout })
  const parts: Buffer[] = []
  for await (const c of stream) parts.push(c as Buffer)
  const buf = Buffer.concat(parts)
  return { body: JSON.parse(buf.toString()), bytes: buf.length }
}

// query.size is the first and the largest request size; the next ones are sized from the bytes per row
// measured on the previous response so that each response weighs about config.elasticsearch.chunkBytes
async function * iterHits (dataset: Dataset, query: { size: number } & Record<string, string | number> = { size: 1000 }, abortContext?: EsAbortContext) {
  const esQuery = prepareQuery(dataset, query, undefined, undefined, true, true)
  const index = aliasName(dataset)
  let last: { bytes: number, rows: number } | undefined

  while (true) {
    const size = iterRequestSize(query.size, config.elasticsearch.chunkBytes, last)
    esQuery.size = size
    const { body, bytes } = await timedEsCall(abortContext, () => searchBuffered(es.client, index, esQuery, abortContext))
    const hits: any[] = body.hits.hits
    last = { bytes, rows: hits.length }
    yield hits
    if (hits.length < size) break
    esQuery.search_after = hits[hits.length - 1].sort
  }
}

export default iterHits

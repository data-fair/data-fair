import config from '#config'
import es from '#es'
import type { Dataset } from '#types'
import { prepareQuery, aliasName } from './commons.ts'
import { type EsAbortContext, timedEsCall } from './abort.ts'
import { openEsSearch } from './search-stream.ts'
import { durationMs, iterRequestSize } from './chunk-plan.ts'

// query.size is the first and the largest request size; the next ones are sized from the bytes per row
// measured on the previous response so that each response weighs about config.elasticsearch.chunkBytes
async function * iterHits (dataset: Dataset, query: { size: number } & Record<string, string | number> = { size: 1000 }, abortContext?: EsAbortContext) {
  const esQuery = prepareQuery(dataset, query, undefined, undefined, true, true)
  const index = aliasName(dataset)
  const searchTimeout = config.elasticsearch.searchTimeout
  let last: { bytes: number, rows: number } | undefined

  while (true) {
    const size = iterRequestSize(query.size, config.elasticsearch.chunkBytes, last)
    esQuery.size = size
    const buf = await timedEsCall(abortContext, async () => {
      const stream = await openEsSearch(es.client, index, esQuery, abortContext
        ? { signal: abortContext.signal, requestTimeout: abortContext.requestTimeout, maxRetries: abortContext.maxRetries, esTimeout: searchTimeout }
        : { requestTimeout: durationMs(searchTimeout), esTimeout: searchTimeout })
      const parts: Buffer[] = []
      for await (const c of stream) parts.push(c as Buffer)
      return Buffer.concat(parts)
    })
    const hits: any[] = JSON.parse(buf.toString()).hits.hits
    last = { bytes: buf.length, rows: hits.length }
    yield hits
    if (hits.length < size) break
    esQuery.search_after = hits[hits.length - 1].sort
  }
}

export default iterHits

import config from '#config'
import { aliasName, applyCollapse, prepareQuery, rewriteAttachmentUrl } from './commons.ts'
import { tooLongError, extractedHttpError } from './operations.ts'
import type { Client } from '@elastic/elasticsearch'
import { type EsAbortContext, timedEsCall } from './abort.ts'
import { searchOne } from './msearch.ts'

export default async (client: Client, dataset, query, publicBaseUrl?, abortContext?: EsAbortContext) => {
  const esQuery = prepareQuery(dataset, query)

  applyCollapse(esQuery, dataset, query)

  // never return truncated results: when the `timeout` (config.elasticsearch.searchTimeout) elapses ES fails
  // the search ("Time exceeded" -> 504) rather than returning partial hits
  const esResponse: any = await timedEsCall(abortContext, () => searchOne(client, aliasName(dataset), esQuery, { allowPartial: false, timeout: config.elasticsearch.searchTimeout }, abortContext))
  // belt-and-suspenders: with allow_partial_search_results=false ES errors on timeout, but if a
  // timed_out response ever slips through, surface it as the same 504 rather than a silent partial
  if (esResponse.timed_out) throw extractedHttpError(tooLongError)

  for (const hit of esResponse.hits.hits) {
    if (hit._source && hit._source._attachment_url) {
      hit._source._attachment_url = rewriteAttachmentUrl(hit._source._attachment_url, dataset, publicBaseUrl)
    }
  }

  return esResponse
}

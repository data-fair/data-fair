import { aliasName, prepareQuery } from './commons.ts'
import { type EsAbortContext, timedEsCall } from './abort.ts'
import es from '#es'
import { countOne } from './msearch.ts'

export default async (dataset: any, query: Record<string, any>, abortContext?: EsAbortContext) => {
  const esQuery = prepareQuery(dataset, query)
  return await timedEsCall(abortContext, () => countOne(es.client, aliasName(dataset), esQuery.query, abortContext))
}

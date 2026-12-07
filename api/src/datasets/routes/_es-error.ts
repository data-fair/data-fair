// shared ES-error handling for the read/search/master-data route groups (extracted from router.js, phase 6d)
import type { Request } from 'express'
import { Counter } from 'prom-client'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import log from '@data-fair/lib-node/log.js'
import * as esUtils from '../es/index.ts'
import { countEsError } from '../es/metrics.ts'
import { queryAdvice } from '../../misc/utils/query-advice.ts'
import { i18nMessage } from '../../misc/utils/i18n-errors.ts'

const esQueryErrorCounter = new Counter({
  name: 'df_es_query_error',
  help: 'Errors in elasticearch queries'
})

// Error from ES backend should be stored in the journal
export const manageESError = async (req: Request, err: any): Promise<never> => {
  const { message: enMessage, status, i18n } = esUtils.extractError(err)
  // the advice appended below is in the language of the request, so is the message
  const message = i18n ? i18nMessage(i18n.key, i18n.params, req.getLocale()) : enMessage
  countEsError(status)
  if (status === 400) {
    // console.error(`(es-query-${status}) elasticsearch query error ${req.dataset.id}`, req.originalUrl, status, req.headers.referer || req.headers.referrer, message, err.stack)
    esQueryErrorCounter.inc()
  } else if (status === 499 || status === 504) {
    // 499 = client gave up (browser cancel, proxy timeout) -> the query was aborted, nothing to report
    // 504 = the read timeout elapsed (ES "Time exceeded" guard or the per-request client timeout) -> a
    // slow query, not an internal failure
    // in both cases avoid error log noise (a flood of these is exactly the overload symptom we want to handle)
  } else {
    log.error('elasticsearch query failed', { code: 'es-query-failed', err, status })
  }

  // We used to store an error on the data whenever a dataset encountered an elasticsearch error
  // but this can end up storing too many errors when the cluster is in a bad state
  // revert to simply logging
  // if (req.dataset.status === 'finalized' && err.statusCode >= 404 && errBody.type !== 'search_phase_execution_exception') {
  // await mongo.db.collection('datasets').updateOne({ id: req.dataset.id }, { $set: { status: 'error' } })
  // await journals.log(req.dataset, { type: 'error', data: message })
  // }
  // on overload-symptom statuses, hint at how to make the query cheaper (no-op when no rule applies)
  const finalMessage = (status === 504 || status === 429) ? message + queryAdvice(req) : message
  throw httpError(status, finalMessage)
}

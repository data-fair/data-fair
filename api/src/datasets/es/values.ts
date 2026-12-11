import config from '#config'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { prepareQuery, aliasName } from './commons.ts'
import { valuesIncludeClause, parseQMode, DEFAULT_Q_MODE } from './operations.ts'
import { type EsAbortContext, timedEsCall } from './abort.ts'
import { type Client } from '@elastic/elasticsearch'

const MAX_LABEL_VALUES = 10000

export default async (client: Client, dataset: any, fieldKey: string, query: Record<string, any>, abortContext?: EsAbortContext, labelValues: string[] = []) => {
  const field = dataset.schema.find(p => p.key === fieldKey)
  if (!field) throw httpError(400, `field "${fieldKey}" is unknown`)
  const sort = query.sort ?? 'asc'
  delete query.sort
  // bounded under index.max_terms_count, and a cheap terms query
  labelValues = labelValues.slice(0, MAX_LABEL_VALUES)
  const esQuery = prepareQuery(dataset, query, [fieldKey], { lenient: true, analyze_wildcard: true }, true)
  if (labelValues.length) {
    // the values found by their label match too, whatever `q` says of the value itself
    const bool = esQuery.query.bool
    bool.must = [{ bool: { should: [{ bool: { must: bool.must } }, { constant_score: { filter: { terms: { [fieldKey]: labelValues } } } }], minimum_should_match: 1 } }]
  }
  if (esQuery.size > 1000) throw httpError(400, '"size" cannot be more than 1000')
  const size = esQuery.size
  esQuery.size = 0
  esQuery.aggs = {
    values: {
      terms: {
        field: fieldKey,
        size,
        order: {
          // alphabetical order by default
          _key: sort
        }
      }
    }
  }

  // `q` and any filter naming THIS column are statements about the values being listed, not about
  // which rows to keep (`q` is scoped to this single column, see the qFields above). On a
  // multi-valued column the two differ — the terms agg emits every value of each matching row —
  // so the buckets are narrowed back to the values actually asked for.
  const qMode = parseQMode(query.q_mode, DEFAULT_Q_MODE)
  const include = valuesIncludeClause(field, query, qMode)
  if (include) esQuery.aggs.values.terms.include = include
  // the `q` narrowing would drop the values found by their label: a sibling agg lists them, with an
  // array include (a regexp alternation of user-chosen size overflows the ES search thread's stack)
  const qNarrowed = typeof include === 'string' && !valuesIncludeClause(field, { ...query, q: undefined, _c_q: undefined }, qMode)

  if (query.q) {
    // top hit relevance order in case of a filter
    esQuery.aggs.values.terms.order = [{ max_score: 'desc' }, { _count: 'desc' }, { _key: 'asc' }]
    esQuery.aggs.values.aggs = {
      max_score: {
        max: {
          script: '_score'
        }
      }
    }
  }
  if (qNarrowed && labelValues.length) {
    esQuery.aggs.labelValues = { ...esQuery.aggs.values, terms: { ...esQuery.aggs.values.terms, include: labelValues } }
  }
  // Bound complexity with a timeout
  const esResponse: any = await timedEsCall(abortContext, () => client.search({
    index: aliasName(dataset),
    body: esQuery,
    timeout: config.elasticsearch.searchTimeout,
    allow_partial_search_results: false
  }, abortContext))
  let buckets: any[] = esResponse.aggregations.values.buckets
  if (esResponse.aggregations.labelValues) {
    const keys = new Set(buckets.map(b => b.key))
    buckets = [...buckets, ...esResponse.aggregations.labelValues.buckets.filter((b: any) => !keys.has(b.key))]
      .sort((a, b) => (b.max_score?.value ?? 0) - (a.max_score?.value ?? 0) || b.doc_count - a.doc_count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .slice(0, size)
  }
  return buckets.map(b => {
    let value = b.key_as_string || b.key
    if (field?.type === 'string' && field.format === 'date') {
      value = value.slice(0, 10)
    }
    return value
  }).map(v => query.stringify === 'true' ? (v + '') : v)
}

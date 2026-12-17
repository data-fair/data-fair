import { httpError } from '@data-fair/lib-utils/http-errors.js'
import memoize from 'memoizee'
import { getCsvSerializer } from '../utils/csv-jit.ts'
import { getFlattenNoCache, isFlattenIdentity } from '../utils/flatten.ts'
import { unknownFieldError, missingCapabilityError, fieldAction } from '../utils/field-errors.ts'
import { i18nHttpError, i18nMessage, type I18nParams } from '../../misc/utils/i18n-errors.ts'
import { parseIndexName } from './index-name.ts'
import { preparedTilesMappings } from '../utils/prepared-tiles.ts'

export interface ExtractedError {
  message: string
  status: number
  // the message is a key of api/i18n/messages (message is its English version), to be translated for a request
  i18n?: { key: string, params: I18nParams }
}

/**
 * Check if a property has a given capability
 */
export const hasCapability = (prop: any, capability: string = 'index'): boolean => {
  const propCapabilities = prop['x-capabilities'] ?? {}
  if (propCapabilities[capability] === false || (['wildcard', 'textAgg'].includes(capability) && propCapabilities[capability] !== true)) {
    return false
  }
  return true
}

// The keyword `ignore_above` character limit. Values longer than this are dropped from the keyword
// index and its doc_values (kept only in _source), so term/exists/range/sort/agg on the main keyword
// field silently miss them. See docs/architecture/load-management.md.
export const KEYWORD_IGNORE_ABOVE = 200

// A string mapped as a keyword with its text sub-fields: every format but the dates
// (plain, uri-reference, email, uri, time...).
export const isKeywordString = (prop: any): boolean =>
  prop?.type === 'string' && prop.format !== 'date' && prop.format !== 'date-time'

// A property mapped as `{type:keyword, ignore_above:200}` by esProperty — a keyword string.
// Only these are exposed to the ignore_above truncation problem.
// Fields with `x-capabilities.nativeWildcard: true` are mapped as ES `wildcard` type and have no
// ignore_above limit, so they are excluded.
// Geometry-refersTo string fields are mapped as `{type:keyword, index:false}` (no ignore_above), so
// they are also excluded — a term filter with a long operand on such a field should silently match
// nothing rather than 400.
const GEOMETRY_REFERS_TO = 'https://purl.org/geojson/vocab#geometry'
export const isLengthLimitedKeyword = (prop: any): boolean =>
  isKeywordString(prop) &&
  prop?.['x-capabilities']?.nativeWildcard !== true &&
  prop?.['x-refersTo'] !== GEOMETRY_REFERS_TO

// Exact (term/terms) filter target — OPERAND-DRIVEN, independent of whether the column currently
// holds long values: a value longer than the limit can never be a keyword term, so
//  - short values (≤ limit) keep the fast keyword main field
//  - long values (> limit) route to `.wildcard` when configured, else are impossible (caller 400s).
export const resolveExactKeywordTarget = (prop: any, values: string[]): { field: string } | { impossible: true } => {
  if (!isLengthLimitedKeyword(prop)) return { field: prop.key }
  const anyTooLong = values.some(v => typeof v === 'string' && v.length > KEYWORD_IGNORE_ABOVE)
  if (!anyTooLong) return { field: prop.key }
  if (hasCapability(prop, 'wildcard')) return { field: prop.key + '.wildcard' }
  return { impossible: true }
}

// Whether an `exists` on the column's MAIN field can answer at all. Derived from the emitted mapping
// (esProperty, defined below) so it cannot drift from it: ES answers `exists` from the inverted index,
// from doc_values, or from `_field_names` — a field that is neither indexed nor doc-valued (a long-text
// column with `index` and `values` both off, a geometry-concept column, a disabled object) is in none
// of them and silently matches nothing. `_id` is the ES metadata field (esProperty returns null).
const mainFieldAnswersExists = (prop: any): boolean => {
  const esProp = esProperty(prop, DUMMY_ANALYZERS)
  if (!esProp) return true
  if (esProp.enabled === false) return false
  return esProp.index !== false || esProp.doc_values !== false
}

// Existence-check fields, empty when nothing in the index can answer (the caller must then refuse the
// filter). `flagged` = the column actually dropped values over ignore_above (persisted detection).
// The main keyword field is the fast, exact answer whenever it is queryable AND complete; otherwise we
// union it with every other length-safe representation, with no reindex: `.wildcard` alone if
// configured, else the analyzed sub-fields (a > limit value always produces ≥ 1 token). A flagged
// pure-keyword column has no safe fallback.
// The analyzed leg is a UNION of both analyzed views (legacy carries `.text_standard`, new-shape
// only `.text`); ES search clauses silently ignore unmapped fields, so no shape branch is needed.
export const resolveExistsFields = (prop: any, flagged: boolean): string[] => {
  const mainField = mainFieldAnswersExists(prop) ? [prop.key] : []
  if (mainField.length && !(isLengthLimitedKeyword(prop) && flagged)) return mainField
  if (hasCapability(prop, 'wildcard')) return [prop.key + '.wildcard']
  // only keyword strings carry the analyzed and case-insensitive sub-fields
  if (!isLengthLimitedKeyword(prop)) return mainField
  const fields = [...mainField]
  if (hasCapability(prop, 'textStandard')) fields.push(prop.key + '.text_standard')
  if (hasCapability(prop, 'text')) fields.push(prop.key + '.text')
  // `.keyword_insensitive` is an exact, token-free existence signal, but it carries the same
  // ignore_above limit as the main field so it can only serve the un-flagged case.
  if (!flagged && hasCapability(prop, 'insensitive')) fields.push(prop.key + '.keyword_insensitive')
  return fields
}

// Prefix (_starts) / range filter field. Un-flagged or non-keyword → fast keyword path, certain.
// Flagged with `.wildcard` → route there (length-safe). Flagged without wildcard → keep keyword but
// mark `uncertain` (a short prefix can still match a dropped long value; not validatable by operand).
export const resolveRangeOrPrefixField = (prop: any, flagged: boolean): { field: string, uncertain: boolean } => {
  if (!isLengthLimitedKeyword(prop) || !flagged) return { field: prop.key, uncertain: false }
  if (hasCapability(prop, 'wildcard')) return { field: prop.key + '.wildcard', uncertain: false }
  return { field: prop.key, uncertain: true }
}

/**
 * Require a capability on a property, throwing an HTTP error if not present
 */
export const requiredCapability = (prop: any, filterName: string, capability: string = 'index'): void => {
  if (!hasCapability(prop, capability)) {
    throw missingCapabilityError('filterOperator', prop.key, capability, prop, { operator: filterName })
  }
}

/**
 * The single source of truth: maps each filter suffix to the capability it requires.
 * Declared in canonical order (matches OpenAPI doc output). `_search` is any-of (text OR textStandard).
 * `null` = no capability gate: `_exists`/`_nexists` only need SOME indexed representation of the
 * column, which is resolveExistsFields' business (a long-text column with the exact-value index
 * turned off is still existence-filterable through its analyzed sub-field).
 */
export const FILTER_CAPABILITIES: Record<string, string | string[] | null> = {
  _eq: 'index',
  _neq: 'index',
  _in: 'index',
  _nin: 'index',
  _lt: 'index',
  _lte: 'index',
  _gt: 'index',
  _gte: 'index',
  _starts: 'index',
  _exists: null,
  _nexists: null,
  _contains: 'wildcard',
  _search: ['text', 'textStandard']
}

/**
 * The filter suffixes valid for a column, in canonical order.
 * NOTE: allocates — call only on error/doc paths, never on the query success path.
 */
export const getColumnFilters = (prop: any): string[] => {
  const filters: string[] = []
  for (const suffix of Object.keys(FILTER_CAPABILITIES)) {
    const cap = FILTER_CAPABILITIES[suffix]
    // emptiness of resolveExistsFields does not depend on the flag, only on the mapping
    const ok = cap === null
      ? resolveExistsFields(prop, false).length > 0
      : Array.isArray(cap) ? cap.some(c => hasCapability(prop, c)) : hasCapability(prop, cap)
    if (ok) filters.push(suffix)
  }
  return filters
}

/**
 * A fuller summary of the query operations a column supports.
 * Mirrors the enforcement in commons.js (parseSort), values-agg.js, metric-agg.js, words-agg.js.
 * NOTE: allocates — call only on error/doc paths.
 */
export const getColumnOperations = (prop: any): { filters: string[], sortable: boolean, groupable: boolean, metric: boolean, wordAgg: boolean } => {
  const caps = prop['x-capabilities'] ?? {}
  return {
    filters: getColumnFilters(prop),
    sortable: caps.values !== false || caps.insensitive !== false,
    groupable: !String(prop.key).startsWith('_geo') && caps.values !== false,
    metric: ['number', 'integer'].includes(prop.type) && caps.values !== false,
    wordAgg: hasCapability(prop, 'textAgg')
  }
}

export const tooLongError: ExtractedError = {
  message: i18nMessage('errors.query.tooLong', {}, 'en'),
  status: 504,
  i18n: { key: 'errors.query.tooLong', params: {} }
}

// the http error of an extracted error, translated by the translateErrors middleware when it has a message key
export const extractedHttpError = ({ message, status, i18n }: ExtractedError) =>
  i18n ? i18nHttpError(status, i18n.key, i18n.params) : httpError(status, message)

/**
 * Try to produce a somewhat readable error message from a structured error from elasticsearch
 */
export const extractError = (err: any): ExtractedError => {
  // on a read path (see es/abort.js) the elasticsearch client throws RequestAbortedError when our
  // AbortSignal fires - the only thing that aborts it is the http client going away - and TimeoutError
  // when the per-request client timeout elapses
  if (err == null) return { message: 'Unknown elasticsearch error', status: 500 }
  if (typeof err === 'object') {
    // the client also throws RequestAbortedError when it refuses a response above maxResponseSize:
    // a real failure, not a client that went away
    if (err.name === 'RequestAbortedError' && /bigger than the maximum allowed/.test(err.message ?? '')) {
      return { message: 'The search response is too large, request fewer lines or fewer columns.', status: 500 }
    }
    if (err.name === 'RequestAbortedError' || err.name === 'AbortError') {
      // 499 = "client closed request" (nginx convention) - the http response, if any, won't reach
      // anyone; callers must treat this as a quiet no-op (no error log, no error metric)
      return { message: 'Request aborted (client disconnected).', status: 499 }
    }
    if (err.name === 'TimeoutError') return tooLongError
  }
  const status = err.status ?? err.statusCode ?? err.meta?.statusCode ?? 500
  if (typeof err === 'string') return { message: err, status }
  // an i18n http error thrown by our own code (a query builder...) keeps its message key
  if (err.i18n) return { message: err.message, status, i18n: err.i18n }
  let errBody = (err.body && err.body.error) || (err.meta && err.meta.body && err.meta.body.error) || err.error
  // a plain string error body ("no handler found for uri...")
  if (typeof errBody === 'string') return { message: errBody, status }
  if (!errBody && !!err.reason) errBody = err
  if (!errBody) return { message: fallbackErrorMessage(err), status }
  const parts: string[] = []
  if (errBody.reason) {
    parts.push(errBody.reason)
  }
  if (errBody.root_cause?.reason && !parts.includes(errBody.root_cause.reason)) {
    parts.push(errBody.root_cause.reason)
  }
  if (errBody.caused_by?.reason && !parts.includes(errBody.caused_by.reason)) {
    parts.push(errBody.caused_by.reason)
  }
  if (errBody.root_cause?.[0]?.reason && !parts.includes(errBody.root_cause[0].reason)) {
    parts.push(errBody.root_cause[0].reason)
  }
  if (errBody.failed_shards?.[0]?.reason) {
    const shardReason = errBody.failed_shards[0].reason
    if (shardReason.caused_by?.reason && !parts.includes(shardReason.caused_by.reason)) {
      parts.push(shardReason.caused_by.reason)
    } else {
      const reason = shardReason.reason || shardReason
      if (!parts.includes(reason)) parts.push(reason)
    }
  }
  if (parts.includes('Time exceeded')) {
    return tooLongError
  }
  if (!parts.length) parts.push(errBody.type ?? fallbackErrorMessage(err))
  return { message: parts.join(' - '), status }
}

// the message of an error without a usable elasticsearch error body - never empty
const fallbackErrorMessage = (err: any): string => {
  // 'Response Error' is the client's generic message for a response without error body (empty 413,
  // proxy page...): its status says more
  if (err.message && err.message !== 'Response Error') return err.message
  const statusCode = err.statusCode ?? err.meta?.statusCode
  if (statusCode) return `elasticsearch responded with status ${statusCode}`
  const json = JSON.stringify(err)
  return json && json !== '{}' ? json : 'Unknown elasticsearch error'
}

/**
 * The reason of a failed elasticsearch write request (index creation, bulk indexing...).
 * extractError words a timeout or an abort for the search request of a user ("This request is too
 * long...", "client disconnected"), which says nothing true about a write: keep the client message.
 */
export const writeErrorReason = (err: any): string => {
  if (err?.name === 'TimeoutError' || err?.name === 'RequestAbortedError') return err.message
  return extractError(err).message
}

// The error a failed bulk indexing request ends the indexing task with. It keeps the elasticsearch
// reason (read-only index after the disk flood-stage watermark, circuit breaker, unreachable
// node...): the journal is the only place a dataset owner reads it.
export const bulkIndexingError = (err: any) =>
  new Error(`Failure while indexing a batch of data: ${writeErrorReason(err)}`, { cause: err })

// The mapping-emission shape esProperty / buildIndexMappings produce, persisted per dataset as
// `_indexShape` when its index is (re)built. Absent = legacy (uniform polarity).
export interface IndexShape {
  singleTextField?: boolean
  wordAggField?: boolean
  // numeric (integer/number) columns carry no `.text_standard` inner field; their `q`
  // matching goes through the main long/double field (lenient clause, see buildQClauses)
  noNumericText?: boolean
  // the tiles prepared at index time are stored by key and not indexed (utils/prepared-tiles.ts). The one
  // flag that also decides the content of the lines: whoever writes lines passes the shape of their index
  vtPreparedByKey?: boolean
}

// The analyzer family is derived from `defaultAnalyzer` by naming convention; all three must be
// defined in `indexBase` (manage-indices.ts) or index creation fails with an unknown-analyzer error.
export const textAnalyzers = (defaultAnalyzer: string) => ({
  search: defaultAnalyzer,
  index: defaultAnalyzer + '_repeat',
  exact: defaultAnalyzer + '_exact'
})

// Weight of the exact-match boost clause. Query-scoring only (no reindex), so a code constant
// rather than an ops knob.
export const EXACT_MATCH_BOOST = 0.5

// New shape: one analyzed `.text` per column (indexed original + stem via keyword_repeat, searched
// on the stem), plus `.words` on textAgg columns.
export const NEW_INDEX_SHAPE: IndexShape = Object.freeze({ singleTextField: true, wordAggField: true, noNumericText: true, vtPreparedByKey: true })
// Legacy shape: dual `.text` + `.text_standard`, what every index carries until its next reindex.
export const LEGACY_INDEX_SHAPE: IndexShape = Object.freeze({})

// The shape an EXISTING index was built with. Used as `indexDefinition`'s default so a partial
// mapping update keeps the index homogeneous; a fresh build passes NEW_INDEX_SHAPE instead.
export const currentIndexShape = (dataset: { _indexShape?: IndexShape }): IndexShape => dataset._indexShape ?? LEGACY_INDEX_SHAPE

// For callers that only inspect WHICH inner fields a mapping carries; only manage-indices (the
// actual mapping creator) needs real analyzer names.
const DUMMY_ANALYZERS = { search: '', index: '' }

// From a property in data-fair schema to the property in an elasticsearch mapping.
// New shape: `analyzers.index` / `analyzers.search` are the `.text` analyzer / search_analyzer.
// Legacy shape: `analyzers.search` alone is `.text`'s analyzer, as `defaultAnalyzer` was.
export const esProperty = (prop: any, analyzers: { search: string, index: string }, shape: IndexShape = NEW_INDEX_SHAPE): any => {
  const capabilities = prop['x-capabilities'] || {}
  const isFullTextString = isKeywordString(prop)
  // Add inner text field to almost everybody so that even dates, numbers, etc can be matched textually as well as exactly.
  // Emission rules for `.text_standard`: dates keep it everywhere (year search); numeric columns lose it
  // under noNumericText (their `q` matching uses the main long/double field); full-text strings lose it
  // under singleTextField (replaced by the single `.text` field emitted below).
  const innerFields: any = {}
  const isNumeric = prop.type === 'integer' || prop.type === 'number'
  if (capabilities.textStandard !== false && (!isFullTextString || !shape.singleTextField) && !(isNumeric && shape.noNumericText)) {
    // more "raw" analysis good to boost more exact matches and for wildcard queries
    innerFields.text_standard = { type: 'text', analyzer: 'standard' }
  }
  let esProp: any = {}
  const index = capabilities.index !== false
  const values = capabilities.values !== false
  if (prop.type === 'object') esProp = { type: 'object', enabled: index }
  const numericFields = Object.keys(innerFields).length ? { fields: innerFields } : {}
  if (prop.type === 'integer') esProp = { type: 'long', ...numericFields, index, doc_values: values }
  if (prop.type === 'number') esProp = { type: 'double', ...numericFields, index, doc_values: values }
  if (prop.type === 'boolean') esProp = { type: 'boolean', index, doc_values: values }
  if (prop.type === 'string' && prop.format === 'date-time') esProp = { type: 'date', fields: innerFields, index, doc_values: values }
  if (prop.type === 'string' && prop.format === 'date') esProp = { type: 'date', fields: innerFields, index, doc_values: values }
  // uri-reference and full text fields are managed in the same way from now on, because we want to be able to aggregate on small full text fields
  if (isFullTextString) {
    const textFieldData = capabilities.textAgg
    if (shape.singleTextField) {
      if (capabilities.text !== false) {
        // single analyzed field: original AND stemmed tokens indexed (keyword_repeat),
        // queries walk only the stem list (search_analyzer)
        innerFields.text = { type: 'text', analyzer: analyzers.index, search_analyzer: analyzers.search }
      } else if (capabilities.textStandard !== false) {
        // `text: false` means the single field must be the unstemmed one, and it must keep the
        // legacy NAME: getFilterableFields derives its lists from the legacy emission, so naming
        // it `.text` here would drop the column out of `q`/`qs` on a new-shape index.
        innerFields.text_standard = { type: 'text', analyzer: 'standard' }
      }
      if (shape.wordAggField && capabilities.textAgg) {
        // aggregation-optimized field for words_agg (opt-in textAgg columns only):
        // stemmed-only tokens for merged buckets, no positions/norms (agg never scores)
        innerFields.words = { type: 'text', analyzer: analyzers.search, index_options: 'docs', norms: false, fielddata: true }
      }
    } else {
      if (capabilities.textStandard !== false) {
        innerFields.text_standard.fielddata = textFieldData
      }
      if (capabilities.text !== false) {
        // language based analysis for better recall with stemming, etc
        innerFields.text = { type: 'text', analyzer: analyzers.search, fielddata: textFieldData }
      }
    }
    if (capabilities.insensitive !== false) {
      // handle case and diacritics for better sorting
      innerFields.keyword_insensitive = { type: 'keyword', ignore_above: KEYWORD_IGNORE_ABOVE, normalizer: 'insensitive_normalizer' }
    }
    if (capabilities.wildcard) {
      // support wildcard filters
      innerFields.wildcard = { type: 'wildcard' }
    }
    esProp = { type: 'keyword', ignore_above: KEYWORD_IGNORE_ABOVE, fields: innerFields, index, doc_values: values }
  }
  // Do not index geometry, it will be copied and simplified in _geoshape
  if (prop['x-refersTo'] === 'https://purl.org/geojson/vocab#geometry') {
    if (prop.type === 'string') {
      esProp = { type: 'keyword', index: false, doc_values: false }
    } else {
      esProp = { enabled: false }
    }
  }
  // Hardcoded calculated properties
  if (prop.key === '_geopoint') esProp = { type: 'geo_point' }
  if (prop.key === '_geoshape') {
    if (!prop['x-capabilities'] || prop['x-capabilities'].geoShape !== false) {
      esProp = { type: 'geo_shape' }
    } else {
      esProp = { enabled: false }
    }
  }
  if (prop.key === '_geocorners') esProp = { type: 'geo_point' }
  // _attachment_url holds an absolute URL (publicUrl + datasetId + lineId + md5 + filename) that can
  // easily exceed the keyword ignore_above:200 limit (e.g. sha256 line ids or long filenames). Over the
  // limit the value is dropped from the index (kept only in _source), so _exists_ / term / agg / sort
  // silently return nothing. The wildcard type is built for long machine strings and has no such limit.
  if (prop.key === '_attachment_url') esProp = { type: 'wildcard' }
  if (prop.key === '_i') esProp = { type: 'long' }
  if (prop.key === '_rand') esProp = { type: 'integer' }
  if (prop.key === '_id') return null

  return esProp
}

// ---- metric aggregations (metric_agg, simple_metrics_agg, values_agg/geo_agg metric params) ----

export const acceptedMetricAggsByType: Record<string, string[]> = {
  number: ['avg', 'sum', 'min', 'max', 'stats', 'value_count', 'percentiles', 'cardinality'],
  // booleans are doc-valued as 0/1, and ES registers them for all these metric aggs:
  // sum = count of true values, avg = proportion of true (cf Sum/Avg/Min/Max/Stats/PercentilesAggregatorFactory)
  boolean: ['avg', 'sum', 'min', 'max', 'stats', 'value_count', 'percentiles', 'cardinality'],
  string: ['min', 'max', 'cardinality', 'value_count'],
  other: ['value_count']
}
export const acceptedMetricAggs: string[] = []
for (const metrics of Object.values(acceptedMetricAggsByType)) {
  for (const metric of metrics) {
    if (!acceptedMetricAggs.includes(metric)) acceptedMetricAggs.push(metric)
  }
}
export const defaultMetricAggsByType: Record<string, string[]> = {
  number: ['min', 'max'],
  boolean: [],
  string: ['cardinality'],
  other: []
}

export const getMetricType = (field: any): 'number' | 'string' | 'boolean' | 'other' => {
  if (field.type === 'integer' || field.type === 'number') {
    return 'number'
  } else if (field.type === 'boolean') {
    return 'boolean'
  } else if (field.type === 'string' && (field.format === 'date' || field.format === 'date-time')) {
    return 'number'
  } else if (field.type === 'string') {
    return 'string'
  } else {
    return 'other'
  }
}

// ES types that can serve the doc-values based metric aggregations. Geo types, object/nested
// and disabled mappings cannot.
const METRIC_AGGREGATABLE_ES_TYPES = new Set(['long', 'integer', 'double', 'boolean', 'date', 'keyword', 'wildcard'])

// Whether metric aggregations can run at all on the column. Derived from the actual ES mapping
// (esProperty) so it cannot drift from it: geometry-concept columns are mapped
// {type: keyword, doc_values: false}, `values: false` columns lose their doc_values, the geo
// calculated columns are geo_point / geo_shape, etc. Aggregating on any of those makes ES fail
// the whole request ("all shards failed" / fielddata errors).
export const isMetricAggregatable = (prop: any): boolean => {
  // shape-independent: only `.fields.text*` differ between shapes, never type / doc_values
  const esProp = esProperty(prop, DUMMY_ANALYZERS)
  if (!esProp?.type || !METRIC_AGGREGATABLE_ES_TYPES.has(esProp.type)) return false
  return esProp.doc_values !== false
}

export const assertMetricAccepted = (field: any, metric: string): void => {
  const acceptedAggs = acceptedMetricAggsByType[getMetricType(field)]
  if (!acceptedAggs?.includes(metric)) {
    throw i18nHttpError(400, 'errors.fields.metricNotSupported', { action: fieldAction('metric', field.key), metric })
  }
  if (!isMetricAggregatable(field)) {
    throw i18nHttpError(400, 'errors.fields.noMetricAgg', { action: fieldAction('metric', field.key) })
  }
}

// The effective columns list of /simple_metrics_agg — shared by the aggregations builder
// (metric-agg.ts) and the per-request hint (query-advice.ts) so they always agree.
// Explicit `fields` values are strictly validated (400 before any ES call); the default list
// keeps only the columns that can actually serve the requested (or default) metrics, so it
// never produces an ES-level failure.
export const getSimpleMetricsFields = (dataset: any, query: Record<string, any>): string[] => {
  const globalMetrics: string[] | undefined = query.metrics ? String(query.metrics).split(',') : undefined
  if (globalMetrics) {
    for (const metric of globalMetrics) {
      if (!acceptedMetricAggs.includes(metric)) throw i18nHttpError(400, 'errors.aggs.unknownMetric', { metric })
    }
  }
  if (query.fields) {
    const fields: string[] = String(query.fields).split(',')
    for (const key of fields) {
      const field = dataset.schema.find((f: any) => f.key === key)
      if (!field) throw unknownFieldError('metric', key)
      if (!hasCapability(field, 'values')) {
        throw missingCapabilityError('metric', key, 'values', field)
      }
      if (!isMetricAggregatable(field)) {
        throw i18nHttpError(400, 'errors.fields.noMetricAgg', { action: fieldAction('metric', key) })
      }
      if (globalMetrics) {
        for (const metric of globalMetrics) assertMetricAccepted(field, metric)
      }
    }
    return fields
  }
  return dataset.schema
    .filter((f: any) => !f['x-calculated'] && hasCapability(f, 'values') && isMetricAggregatable(f))
    .filter((f: any) => !globalMetrics || globalMetrics.every(m => acceptedMetricAggsByType[getMetricType(f)].includes(m)))
    .map((f: any) => f.key)
}

// A dataset whose `q` query would otherwise expand into a huge `fields` array is given a
// `_search` catch-all field, and its `q` query targets `_search` plus the small handful of
// boost-eligible columns (label / description / DefinedTermSet) as per-field entries with
// their original `^3` / `^2` weight. We count analyzed inner sub-fields (what actually inflates
// the `fields` array) rather than the columns. See docs/architecture/load-management.md.
//
// Count and threshold are shape-dependent and MUST stay paired: a new-shape index emits at most
// one analyzed inner field per column, a legacy one up to two, so 15 and 30 are the same boundary
// in each shape's unit. Mixing them silently reclassifies scalar-heavy datasets.
export const Q_SEARCH_FIELDS_THRESHOLD = 15
// same boundary, in legacy (dual inner field) units — applies to every index not yet rebuilt
export const LEGACY_Q_SEARCH_FIELDS_THRESHOLD = 30
export const qSearchFieldsThreshold = (shape: IndexShape): number =>
  shape.singleTextField ? Q_SEARCH_FIELDS_THRESHOLD : LEGACY_Q_SEARCH_FIELDS_THRESHOLD

// boost-eligible columns keep a per-field entry (with `^3` / `^2`) in qSearchFields in every
// regime — so they don't contribute to the catch-all's savings and don't `copy_to` it either.
const BOOST_REFERS_TO = new Set([
  'http://www.w3.org/2000/01/rdf-schema#label',
  'http://schema.org/description',
  'https://schema.org/DefinedTermSet'
])
export const isBoostEligible = (prop: any): boolean => BOOST_REFERS_TO.has(prop['x-refersTo'])

// Wide/narrow classification of a schema, for a GIVEN index shape. Every caller describing a
// concrete index must pass that index's own shape (`currentIndexShape(dataset)`): classifying a
// legacy index in new-shape units makes both sides of `updateDatasetMapping`'s crossing guard read
// "wide", so `_search` + `copy_to` are added in place and never back-filled. The NEW default is
// only for callers asking "how would a fresh index classify this schema?".
export const hasManyQSearchFields = (schema: any, shape: IndexShape = NEW_INDEX_SHAPE): boolean => {
  if (!schema) return false
  let n = 0
  for (const f of schema) {
    if (f.key === '_id') continue
    // boost-eligible columns are always referenced per-field, so they don't benefit from `_search`
    if (isBoostEligible(f)) continue
    const esProp = esProperty(f, DUMMY_ANALYZERS, shape)
    if (!esProp || !esProp.fields) continue
    if (esProp.fields.text) n++
    if (esProp.fields.text_standard) n++
  }
  return n > qSearchFieldsThreshold(shape)
}

// CAUTION for any routing migration: a column with no analyzed subfield (text and textStandard
// both disabled) is NOT "out of `q`". getFilterableFields still routes such string columns to
// their keyword view (`.keyword_insensitive`, else the keyword main type), and routes `.wildcard`
// independently of analysis. Dropping either when rewiring the fanout is a silent recall
// regression — guarded by q-fields.unit, q-keyword-insensitive.api and q-wildcard-column.api.
export const getFilterableFields = memoize((dataset: any, hasQ: any, qFields: any) => {
  const searchFields: string[] = []
  const wildcardFields: string[] = []
  const qSearchFields: string[] = []
  const qStandardFields: string[] = []
  // the analyzed `.text` views alone. Always computed, but only consumed on new-shape datasets
  // (exact-match boost clause, and complete-mode's prefix clause which has no `.text_standard`
  // left to run on there) — both gated in buildQClauses.
  const qExactFields: string[] = []
  const qWildcardFields: string[] = []
  // numeric columns: whole-value `q` matching through the main long/double field. Always
  // computed, but only consumed on noNumericText shapes (buildQClauses) — on older indexes
  // `.text_standard` covers these columns and a second clause would double-score them.
  const qLenientFields: string[] = []
  const esFields: string[] = []

  // pick the `q` regime (only when no explicit q_fields was requested)
  const copyToSearch = !!hasQ && !qFields && dataset._esCopyToSearch === true
  // wideness follows the dataset's OWN index, so a legacy index keeps its pre-rework regime
  const reduced = !!hasQ && !qFields && !copyToSearch && hasManyQSearchFields(dataset.schema, currentIndexShape(dataset))

  for (const f of dataset.schema) {
    const capabilities = f['x-capabilities'] || []
    if (capabilities.index !== false) esFields.push(f.key)
    if (capabilities.text !== false) esFields.push(f.key + '.text')
    if (capabilities.textStandard !== false) esFields.push(f.key + '.text_standard')
    if (capabilities.insensitive !== false) esFields.push(f.key + '.keyword_insensitive')
    if (capabilities.wildcard) esFields.push(f.key + '.wildcard')

    if (f.key === '_id') {
      searchFields.push('_id')
      continue
    }

    const isQField = hasQ && f.key !== '_id' && (!qFields || qFields.includes(f.key))
    // LEGACY shape ON PURPOSE whatever the dataset's own `_indexShape`: the legacy emission IS the
    // union of both shapes' field names, and the search path must keep emitting that union while
    // legacy indexes exist (unmapped `.text_standard` entries are ignored by simple_query_string).
    // Shape-gated consumers branch in buildQClauses instead.
    const esProp = esProperty(f, DUMMY_ANALYZERS, LEGACY_INDEX_SHAPE)
    // numeric columns: whole-value `q` matching through the main long/double field. Excludes
    // explicit `x-capabilities: { textStandard: false }` opt-outs — a column deliberately
    // removed from `q` must stay out of the lenient fallback too.
    if (isQField && !f['x-calculated'] && (f.type === 'integer' || f.type === 'number') && esProp.index !== false && capabilities.textStandard !== false) {
      qLenientFields.push(f.key)
    }
    if (esProp.index !== false && esProp.enabled !== false && esProp.type === 'keyword') {
      // keyword main type: only contributes to `qSearchFields` when the column has no analyzed
      // text inner field (no `.text`, no `.text_standard`) — i.e. a pure-keyword string column
      // (text/textStandard both disabled via x-capabilities). When the analyzed inner fields
      // exist they already cover `q` matching, so the keyword main entry would be redundant.
      // It is always kept in `searchFields` for the raw `qs=` query path.
      searchFields.push(f.key)
      const hasFullText = !!(esProp.fields && (esProp.fields.text || esProp.fields.text_standard))
      if (isQField && !hasFullText) {
        // prefer the `.keyword_insensitive` view when it exists: matching is still on the whole
        // value (no analysis was requested on this column) but the normalizer (lowercase +
        // asciifolding) applies to the query terms too, so `q` ignores case and diacritics
        // instead of requiring the byte-exact value. Read from the mapping rather than from
        // x-capabilities so it cannot drift from esProperty.
        qSearchFields.push(esProp.fields?.keyword_insensitive ? f.key + '.keyword_insensitive' : f.key)
      }
    }
    // `.wildcard` is mapped from the wildcard capability alone (esProperty), independently of text
    // analysis — a code column typically disables text/textStandard and enables wildcard precisely
    // because character-group matching is the only thing that makes sense on it. So the wildcard
    // fanout is evaluated at column level, not inside the analyzed-fields branch.
    if (esProp.fields?.wildcard) {
      wildcardFields.push(f.key + '.wildcard')
      if (isQField) qWildcardFields.push(f.key + '.wildcard')
    }
    if (esProp.fields && (esProp.fields.text || esProp.fields.text_standard)) {
      // automatic boost of some special properties well suited for full-text search
      let suffix = ''
      if (f['x-refersTo'] === 'http://www.w3.org/2000/01/rdf-schema#label') suffix = '^3'
      if (f['x-refersTo'] === 'http://schema.org/description') suffix = '^2'
      if (f['x-refersTo'] === 'https://schema.org/DefinedTermSet') suffix = '^2'

      // in catch-all mode the catch-all `_search` field covers the analyzed text views; we still
      // list the few boost-eligible columns per-field so their `^3`/`^2` weight applies at query
      // time.
      const perField = isQField && (!copyToSearch || !!suffix)

      if (esProp.fields.text) {
        searchFields.push(f.key + '.text' + suffix)
        if (perField) {
          qSearchFields.push(f.key + '.text' + suffix)
          qExactFields.push(f.key + '.text' + suffix)
        }
      }
      if (esProp.fields.text_standard) {
        searchFields.push(f.key + '.text_standard' + suffix)
        if (perField) {
          // reduced mode: deduplicate by dropping .text_standard from qSearchFields ONLY when
          // .text already covers the column (string-fulltext columns — the two analyzers are
          // a quasi-duplicate on the same source). For numeric/date columns where .text_standard
          // is the only inner field we keep it: the point is to remove the analyzer duplicate,
          // not to remove columns from the search. qStandardFields still carries it for
          // q_mode=complete's "startsWith" prefix query.
          if (!reduced || !esProp.fields.text) qSearchFields.push(f.key + '.text_standard' + suffix)
          qStandardFields.push(f.key + '.text_standard' + suffix)
        }
      }
    }
  }

  if (copyToSearch) {
    qSearchFields.push('_search')
    qStandardFields.push('_search.text_standard')
    // on a new-shape index `_search` IS the single analyzed field (no `.text_standard` twin)
    qExactFields.push('_search')
  }

  return { searchFields, wildcardFields, qSearchFields, qStandardFields, qExactFields, qWildcardFields, qLenientFields, esFields, copyToSearch, reduced }
}, {
  profileName: 'getFilterableFields',
  primitive: true,
  normalizer: ([dataset, hasQ, qFields]: any) => {
    return `${dataset.id}:${dataset.finalizedAt}:${!!hasQ}:${qFields ? qFields.join(',') : ''}`
  },
  max: 10000,
  maxAge: 1000 * 60 * 60, // 1 hour
})

// Whether numeric columns' `q` / `col_search` matching should use the lenient main-field fallback
// (see `qLenientFields`): the dataset's own index carries no numeric `.text_standard`
// (`_indexShape.noNumericText`), OR — for virtual datasets — any fetched descendant's index
// doesn't either. This is ROUTING, not a change to finalize.ts's bubble-up (which still only
// stamps the virtual parent's own `noNumericText` when ALL descendants have it, so mapping-time
// decisions like the exact-match analyzer stay conservative). Over a mixed fleet {legacy child,
// rebuilt child} the parent's own flag is false (bubble-up requires unanimity), but a rebuilt
// child's numeric columns carry no `.text_standard` any more — without this routing their rows
// would silently stop matching numeric `q`/`col_search` until every sibling rebuilds. On an
// all-legacy virtual (no descendant flagged) this reduces to exactly `!!dataset._indexShape?.
// noNumericText`, so clauses stay byte-identical to a dataset with no `descendants` field.
// Non-virtual (or queried-without-fillDescendants) datasets have no `descendants` array, so the
// `some` is skipped and behavior is unchanged.
export const hasNumericLenientRouting = (dataset: any): boolean =>
  !!dataset._indexShape?.noNumericText || !!dataset.descendants?.some((d: any) => d._indexShape?.noNumericText)

// Builds the `q`-side `should`/`minimum_should_match` bool clause used inside `prepareQuery`.
// Pure: caller resolves `q` (already trimmed) and supplies `qMode` / `sqsOptions`.
// `exactMatch` adds the scoring-only exact-match boost clause. It carries a query-time `analyzer:`
// reference that only new-shape index settings define, so the caller gates it on
// `_indexShape.singleTextField` — a legacy index 400s on it, and needs no clause anyway.
export const buildQClauses = (
  dataset: any,
  q: string,
  qFields: string[] | undefined,
  qMode: string | undefined,
  sqsOptions: any = {},
  ignoredWords?: string[],
  exactMatch?: { analyzer: string, boost: number },
  filterAnalyzer?: string
): any => {
  const { qSearchFields, qStandardFields, qExactFields, qWildcardFields, qLenientFields, reduced } = getFilterableFields(dataset, q, qFields)
  const noNumericText = hasNumericLenientRouting(dataset)

  // Readings of an AND requirement. The per-field-analyzed reading alone zeroes out on a
  // new-shape index whenever the query carries a stopword: the only fields whose analyzer
  // KEEPS the stopword are scalar `.text_standard` and `keyword_insensitive` fields, whose
  // content can never contain it (string columns lost their `.text_standard`). So the caller
  // passes the language search analyzer on new-shape datasets and a SECOND reading of the
  // same requirement is added, analyzed with it (stopwords dropped, numbers kept): a doc
  // matches if EITHER reading satisfies every word. The field-analyzed reading stays because
  // it is the only one matching a pure-keyword column's whole value (e.g. "cat-alpha" —
  // the language analyzer would tokenize it apart).
  // Callers may union numeric main fields (qLenientFields) into `fields`; `lenient` then keeps
  // ES from erroring when a non-numeric word is evaluated against a long/double field.
  const andReadings = (query: string, fields: string[], lenient = false): any[] => {
    const lenientOpt = lenient ? { lenient: true } : {}
    const readings: any[] = [{ simple_query_string: { query, fields, ...lenientOpt, ...sqsOptions, default_operator: 'and' } }]
    if (filterAnalyzer) readings.push({ simple_query_string: { query, fields, ...lenientOpt, ...sqsOptions, analyzer: filterAnalyzer, default_operator: 'and' } })
    return readings
  }
  const anyReading = (readings: any[]): any => readings.length === 1 ? readings[0] : { bool: { should: readings, minimum_should_match: 1 } }
  const should: any[] = []
  // on a legacy index the prefix ladder only works on `.text_standard` (legacy `.text` stems
  // the prefix away). A new-shape `.text` indexes the original tokens too, so it works there —
  // but scalar/date columns still carry `.text_standard`, hence the union rather than a swap.
  const prefixFields = dataset._indexShape?.singleTextField ? [...qExactFields, ...qStandardFields] : qStandardFields
  if (qMode === 'complete') {
    // "complete" mode, we try to accomodate for most cases and give the most intuitive results
    // to a search query where the user might be using a autocomplete type control

    // if the user didn't define wildcards himself, we use wildcard to create a "startsWith" functionality
    // this is performed on the innerfield that uses standard analysis, as language stemming doesn't work well in this case
    // we also perform a contains filter if some wildcard functionnality is activate
    if (!q.includes('*') && !q.includes('?')) {
      if (prefixFields.length) {
        should.push({ simple_query_string: { query: `${q}*`, fields: prefixFields, ...sqsOptions } })
      }
      if (qWildcardFields.length) {
        should.push({ query_string: { query: `*${escapeFilter(q)}*`, fields: qWildcardFields, ...sqsOptions } })
      }
    }
    // if the user submitted a multi word query and didn't use quotes
    // we add some quotes to boost results with sequence of words
    if (qSearchFields.length && q.includes(' ') && !q.includes('"')) {
      should.push({ simple_query_string: { query: `"${q}"`, fields: qSearchFields, ...sqsOptions } })
    }
    if (qSearchFields.length) {
      should.push({ simple_query_string: { query: q, fields: qSearchFields, ...sqsOptions } })
    }
    if (noNumericText && qLenientFields.length) {
      should.push({ simple_query_string: { query: q, fields: qLenientFields, lenient: true, ...sqsOptions } })
    }
  } else {
    // default "simple" mode uses ES simple query string directly
    // only tuning is that we match both on stemmed and raw inner fields to boost exact matches
    if (qSearchFields.length) {
      should.push({ simple_query_string: { query: q, fields: qSearchFields, ...sqsOptions } })
    }
    // in "reduced" mode we already dropped .text_standard from qSearchFields and skip this clause
    // (qStandardFields is still populated but only meant for the complete-mode prefix query)
    if (qStandardFields.length && !reduced) {
      should.push({ simple_query_string: { query: q, fields: qStandardFields, ...sqsOptions } })
    }
    if (noNumericText && qLenientFields.length) {
      should.push({ simple_query_string: { query: q, fields: qLenientFields, lenient: true, ...sqsOptions } })
    }
    // scoring-only exact-match boost: same fields, analyzed without stemming so a literal match
    // outranks a merely stem-equal one. Not added in complete mode, whose clauses have their own
    // semantics.
    if (exactMatch && qExactFields.length) {
      should.push({ simple_query_string: { query: q, fields: qExactFields, analyzer: exactMatch.analyzer, boost: exactMatch.boost, ...sqsOptions } })
    }
  }
  const scored = { bool: { should, minimum_should_match: 1 } }

  // "score broad, match strict": q_mode=and and q_ignored tighten the MATCH SET through a
  // non-scoring filter while scores stay pure OR — the page is OR's page restricted to the
  // tightened set, and the filter leads the iteration. For q_ignored the filter is the OR
  // of the retained (non-ignored) words: the match set is the plain OR minus docs that
  // only matched ignored words — ignored words keep scoring. Requirements must NEVER move
  // into scoring position (measured 2.5× slower on ES 7, see load-management.md §9).
  // q_mode=and and q_ignored never compose with `complete`, which gets its own filter below.
  if (qMode !== 'complete') {
    const matchFields = reduced ? qSearchFields : [...qSearchFields, ...qStandardFields]
    // numeric main fields are unioned into the filter set (not the scored `should`) so q_mode=and
    // and q_ignored's requirement stage still catches a whole-value numeric match; `lenient: true`
    // keeps ES from erroring when a non-numeric word in the same query is evaluated against them.
    const withLenient = noNumericText && qLenientFields.length > 0
    const filterFields = withLenient ? [...matchFields, ...qLenientFields] : matchFields
    const filterLenient = withLenient ? { lenient: true } : {}
    if (qMode === 'and' && filterFields.length) {
      return { bool: { must: [scored], filter: [anyReading(andReadings(q, filterFields, withLenient))] } }
    }
    if (ignoredWords?.length && filterFields.length) {
      const retained = [...new Set(q.split(/\s+/))].filter(word => !ignoredWords.includes(word))
      return {
        bool: {
          must: [scored],
          filter: [{ bool: { should: retained.map(word => ({ multi_match: { query: word, fields: filterFields, ...filterLenient } })), minimum_should_match: 1 } }]
        }
      }
    }
  }

  // same pattern for a multi-word `complete` query, for a different reason: an autocomplete
  // must NARROW as the user types, but the scored clauses are a broad OR — their match set is
  // the union of every typed word (measured 152k → 22k matches once filtered on the §16 corpus,
  // benchmark/INVESTIGATIONS.md). The filter requires every word, the last one as a prefix —
  // the startsWith clause's own `q*` expression, so filter and scoring read the prefix
  // identically. A doc reachable only through the opt-in `*q*` wildcard clause is preserved
  // by the filter-side alternative. Scores are untouched: page-1 ordering is unchanged, only
  // totals/aggregations/pagination see the narrowed set.
  if (qMode === 'complete' && /\s/.test(q)) {
    const userWildcards = q.includes('*') || q.includes('?')
    // numeric mains join the narrowing filter so a doc whose word matched whole-value on a
    // numeric column (scored via the lenient clause above) isn't dropped by the every-word
    // requirement. The LAST word, read as a prefix, can never match a numeric field (`lenient`
    // skips prefix-on-long) — consistent with numerics being excluded from the prefix ladder.
    const withLenient = noNumericText && qLenientFields.length > 0
    const filterFields = [...new Set([...prefixFields, ...qSearchFields, ...(withLenient ? qLenientFields : [])])]
    if (filterFields.length) {
      const readings = andReadings(userWildcards ? q : `${q}*`, filterFields, withLenient)
      if (qWildcardFields.length && !userWildcards) {
        readings.push({ query_string: { query: `*${escapeFilter(q)}*`, fields: qWildcardFields, ...sqsOptions } })
      }
      return { bool: { must: [scored], filter: [anyReading(readings)] } }
    }
  }
  return scored
}

// Pure mapping builder used by manage-indices.indexDefinition. Given the already-extended
// schema and the analyzers/shape, returns the `properties` shape — including the catch-all
// `_search` field and `copy_to` annotations on non-boost-eligible text columns.
export const buildIndexMappings = (
  dataset: any,
  jsProps: any[],
  analyzers: { search: string, index: string },
  shape: IndexShape = NEW_INDEX_SHAPE
): { properties: Record<string, any>, wide: boolean } => {
  const properties: Record<string, any> = {}
  // CSV-equivalent byte size of the line, summed by storage() for the indexed_bytes
  // metric. Aggregated only (doc_values), never searched.
  properties._bytes = { type: 'integer', index: false }
  // classified in the units of the shape we are emitting, never another one
  const wide = hasManyQSearchFields(jsProps, shape)
  if (wide) {
    if (shape.singleTextField) {
      // single analyzed field, same treatment as every other column
      properties._search = { type: 'text', analyzer: analyzers.index, search_analyzer: analyzers.search }
    } else {
      properties._search = {
        type: 'text',
        analyzer: analyzers.search,
        fields: { text_standard: { type: 'text', analyzer: 'standard' } }
      }
    }
  }
  for (const jsProp of jsProps) {
    const esProp = esProperty(jsProp, analyzers, shape)
    if (esProp) {
      if (wide && esProp.fields && (esProp.fields.text || esProp.fields.text_standard) && !isBoostEligible(jsProp)) {
        // boost-eligible columns are queried per-field with their ^3/^2 boost — no need to copy them into _search
        esProp.copy_to = '_search'
      }
      if (jsProp['x-extension'] && dataset.extensions && dataset.extensions.find((e: any) => e.type === 'remoteService' && jsProp['x-extension'] === e.remoteService + '/' + e.action && jsProp.key.startsWith(e.propertyPrefix + '.'))) {
        const extKey = jsProp.key.split('.')[0]
        properties[extKey] = properties[extKey] || { dynamic: 'strict', properties: {} }
        properties[extKey].properties[jsProp.key.replace(extKey + '.', '')] = esProp
      } else {
        properties[jsProp.key] = esProp
      }
    }
    if (jsProp.key === '_geoshape' && jsProp['x-capabilities']?.vtPrepare) {
      Object.assign(properties, preparedTilesMappings(!!shape.vtPreparedByKey))
    }
  }
  return { properties, wide }
}

// CSV-equivalent size accounting for the indexed_bytes metric.
// `_bytes` is defined as the byte length of the row the default CSV export (`/lines?format=csv`,
// no select, ',' delimiter — compileForRequest in outputs.ts) emits for the line, header and BOM
// excluded. It is computed with the export's own serializer + flatten so the two cannot drift:
// strings quoted (embedded quotes doubled), booleans as 1/0, separator arrays joined, extension
// sub-objects flattened, calculated columns excluded. Compiled without the memo caches: the stamp
// runs on the schema being indexed, which may differ from the one cached under the same
// (id, finalizedAt) key by a previous read or reindex.
// flatten is null when the schema has no nested extension key and no separator column: the export's flatten
// would be the identity, so the line is serialized as-is without the defensive copy it would otherwise need
export interface LineBytesSpec { row: (line: Record<string, any>) => string, flatten: ((line: Record<string, any>) => Record<string, any>) | null }

export const lineBytesSpec = (dataset: { id: string, finalizedAt?: string, schema?: any[] }): LineBytesSpec => {
  const schema = dataset.schema ?? []
  const selectKeys = schema.filter(p => !p['x-calculated']).map(p => p.key)
  const { row } = getCsvSerializer({ dataset: { ...dataset, schema }, selectKeys, header: false, bom: false, cache: false })
  const fullDataset = { ...dataset, schema }
  return { row, flatten: isFlattenIdentity(fullDataset) ? null : getFlattenNoCache(fullDataset) }
}

// the flatten helper mutates its input (moves nested extension values to flat keys, joins separator
// arrays), so it runs on a shallow copy and the indexed line is left untouched
export const lineBytes = (item: Record<string, any>, spec: LineBytesSpec): number => {
  return Buffer.byteLength(spec.row(spec.flatten ? spec.flatten({ ...item }) : item))
}

/**
 * Escape special Lucene query characters in a filter value
 * cf https://github.com/joeybaker/lucene-escape-query/blob/master/index.js
 */
// lucene-query-parser does not accept escaped quotes inside phrases: drop them before parsing a qs.
// Escape pairs are consumed left to right, so that an escaped backslash before a quote ("a\\")
// stays an escaped backslash and the quote still closes the phrase, as Elasticsearch reads it
export const qsForParser = (qs: string): string => {
  return qs.replace(/\\(["\\])/g, (pair: string, char: string) => char === '"' ? '' : pair)
}

export const escapeFilter = (val: any): any => {
  if (typeof val !== 'string') return val
  return [].map.call(val, (char: string) => {
    if (char === '+' ||
      char === '-' ||
      char === '&' ||
      char === '|' ||
      char === '!' ||
      char === '(' ||
      char === ')' ||
      char === '{' ||
      char === '}' ||
      char === '[' ||
      char === ']' ||
      char === '^' ||
      char === '"' ||
      char === '~' ||
      char === '*' ||
      char === '?' ||
      char === ':' ||
      char === '\\' ||
      char === '/'
    ) return '\\' + char
    else return char
  }).join('')
}

/**
 * ES field to aggregate on for a schema property in a unique constraint.
 * String columns use the base keyword field, or the length-safe `.wildcard`
 * sub-field when the wildcard capability is enabled (avoids ignore_above:200
 * silently dropping long values from the aggregation).
 */
export const unicityAggField = (prop: any): string => {
  if (isLengthLimitedKeyword(prop) && hasCapability(prop, 'wildcard')) return `${prop.key}.wildcard`
  return prop.key
}

/**
 * Human-readable label for one part of a unicity duplicate-group composite key (used to build
 * `DuplicateGroup.keyLabel`, itself written as `raw_value` in the validation diagnostic CSV).
 * ES composite `terms` sources on `date`/`date-time` columns return the raw epoch-millis bucket
 * key, which is meaningless to a user reading the CSV — convert it to the date the user would
 * recognize: `YYYY-MM-DD` for `format: 'date'` (mirrors the slicing convention already used for
 * date buckets in `es/values.ts`), full ISO 8601 for `format: 'date-time'`. Every other column
 * type (string, number, boolean, …) is passed through as its string form, unchanged.
 * Defensive: composite `terms` sources never enable `missing_bucket`, and ES always emits a
 * finite numeric key for a `date`-mapped field, so a null/undefined/non-finite/non-numeric key
 * should never reach here — but a stray one must never crash the indexer, so it degrades to ''
 * / the raw string instead of throwing (a bad `Date` would otherwise throw a RangeError on
 * NaN/±Infinity, or silently produce "Invalid Date").
 */
export const unicityKeyPartLabel = (prop: any, value: any): string => {
  if (value === null || value === undefined) return ''
  const isDateColumn = prop?.type === 'string' && (prop.format === 'date' || prop.format === 'date-time')
  if (isDateColumn && Number.isFinite(value)) {
    const iso = new Date(value).toISOString()
    return prop.format === 'date' ? iso.slice(0, 10) : iso
  }
  return String(value)
}

/**
 * Builds the aggregations object for the words aggregation.
 * significant_text is costly, and we look for approximative statistics in words-agg
 * not for exhaustivity, so we run it on a sample.
 */
export const buildWordsAggs = (aggType: 'terms' | 'significant_text', field: string, size: number) => {
  const aggs: Record<string, any> = {
    sample: {
      sampler: {
        shard_size: 1000
      },
      aggregations: {
        words: {
          [aggType]: { field, size }
        }
      }
    }
  }

  if (aggType === 'significant_text') {
    aggs.sample.aggregations.words.significant_text.filter_duplicate_text = true
  }

  return aggs
}

// ---- Scoped filters for virtual datasets ----

// element of dataset.virtual.filters (see contract in api/types/dataset/schema.js)
export type VirtualFilter = { key: string, operator?: 'in' | 'nin', values?: string[] }

// One arrival of a non-virtual descendant of a virtual dataset, as resolved by the traversal in
// utils/virtual.ts and attached to the queryable dataset as `dataset.descendants` — the single
// source of truth for both the multi-index target (aliasName) and the scoped filters below.
// `index` is resolved by the producer so this module stays config-free.
// `filters` holds the merged filters of the virtual ancestors on this path; absent = unfiltered.
// The array is ARRIVAL-based: a descendant reachable both through a filtered and an unfiltered path
// appears twice, once with filters and once without, which gives union-of-paths semantics below.
export interface QueryableDescendant {
  id: string
  index: string
  filters?: VirtualFilter[]
  // only present when `descendants(dataset, extraProperties)` requested it — absent means "not
  // requested", not "legacy" (legacy is `{}`).
  _indexShape?: IndexShape
}

// translate dataset.virtual.filters into ES filter clauses
export const virtualFilterClauses = (filters: VirtualFilter[]): any[] => {
  const clauses: any[] = []
  for (const f of filters) {
    if (!f.values || !f.values.length) continue
    if (f.operator === 'nin') {
      if (f.values.length === 1) clauses.push({ bool: { must_not: { term: { [f.key]: f.values[0] } } } })
      else clauses.push({ bool: { must_not: { terms: { [f.key]: f.values } } } })
    } else {
      if (f.values.length === 1) clauses.push({ term: { [f.key]: f.values[0] } })
      else clauses.push({ terms: { [f.key]: f.values } })
    }
  }
  return clauses
}

// a single filter clause restricting each filtered descendant's subtree to the rows matching
// the merged filters of its virtual ancestors. term/terms on the _index metafield match index
// aliases, so the same names used by aliasName work here.
// returns null when no descendant carries filters: an unfiltered virtual dataset must add no
// clause at all, keeping its query shape identical to a non-virtual one.
export const descendantsFilterClause = (descendants: QueryableDescendant[] | undefined): any | null => {
  // cheap fail-loud check: this is a programming error (a caller that resolved descendants in a
  // stale shape, or not at all), never user input, so it is an internal 500-class error. Types
  // alone cannot be trusted here, the repo's tsc is not clean.
  if (!Array.isArray(descendants)) throw new Error('[internal] missing descendants on a virtual dataset, refusing to query it unscoped')
  // validate every element up front, before the early return below, so a malformed descendant is
  // always caught rather than only when some sibling happens to carry filters
  for (const descendant of descendants) {
    if (!descendant.index) throw new Error(`[internal] descendant ${descendant.id} has no resolved index, refusing to query it unscoped`)
  }
  if (!descendants.some(d => d.filters?.length)) return null
  const should: any[] = []
  const unfilteredIndices = new Set<string>()
  for (const descendant of descendants) {
    if (!descendant.filters?.length) unfilteredIndices.add(descendant.index)
  }
  if (unfilteredIndices.size) should.push({ terms: { _index: [...unfilteredIndices] } })
  for (const descendant of descendants) {
    if (!descendant.filters?.length) continue
    should.push({ bool: { filter: [{ term: { _index: descendant.index } }, ...virtualFilterClauses(descendant.filters)] } })
  }
  return { bool: { minimum_should_match: 1, should } }
}

// Routes words_agg to the subfield carrying word aggregations for this dataset's index shape.
// Unlike the search path there is NO union across shapes: aggregating an unmapped `.words` returns
// zero buckets instead of an error, so a virtual dataset whose descendants mix shapes is refused
// (400) rather than answering from a subset of children.
export const resolveWordsAggField = (dataset: any, query: Record<string, any>): string => {
  if (dataset.isVirtual) {
    const shapes = (dataset.descendants ?? []).map((d: QueryableDescendant) => d._indexShape?.wordAggField === true)
    if (shapes.length && shapes.every(Boolean)) return query.field + '.words'
    if (shapes.some(Boolean)) {
      throw i18nHttpError(400, 'errors.aggs.mixedShapes')
    }
    return query.analysis === 'standard' ? query.field + '.text_standard' : query.field + '.text'
  }
  if (dataset._indexShape?.wordAggField) {
    if (query.analysis === 'standard') throw i18nHttpError(400, 'errors.aggs.analysisStandardRetired')
    return query.field + '.words'
  }
  return query.analysis === 'standard' ? query.field + '.text_standard' : query.field + '.text'
}

// ---- Approximate counts for ranked text searches (see load-management.md §9) ----

export interface ApproxCountConfig {
  minDatasetSize: number | null
  cap: number
  sampleTarget: number
}

export interface ApproxCountMode {
  cap: number
  /** exclusive upper bound of the `_rand` sample slice (`_rand` is uniform in [0, 1_000_000)) */
  randBound: number
  /** exact sampling probability = randBound / 1_000_000 */
  probability: number
}

const RAND_RANGE = 1_000_000

// Worst-case estimate accuracy happens on queries matching barely more than the cap: keep at
// least this many expected samples there (error ∝ 1/√samples → worst case ~±10 %), whatever
// the configured cap. Derived, not configured — it must track the cap to keep the guarantee.
const MIN_BOUNDARY_SAMPLES = 100

// Sampling more than half the dataset would cost about as much as counting it exactly.
// Only reachable with unusual configurations (a tiny cap raises the accuracy floor) —
// never with the defaults.
const MAX_PROBABILITY = 0.5

/**
 * The `_rand` sampling parameters for a dataset size — shared by the ranked-search default
 * and count=estimate. The probability balances one cost concern against one accuracy
 * concern, under a safety ceiling.
 */
export const getSamplingParams = (datasetCount: number, cfg: ApproxCountConfig): { randBound: number, probability: number } => {
  const costBudget = cfg.sampleTarget / datasetCount // scan ~sampleTarget docs whatever the dataset size
  const accuracyFloor = MIN_BOUNDARY_SAMPLES / cfg.cap // enough samples for a query right at the cap boundary
  const probability = Math.min(MAX_PROBABILITY, Math.max(costBudget, accuracyFloor))
  // `_rand < randBound` can only express an integer bound: quantize, then return the EXACT
  // probability that bound implements — extrapolating with the pre-rounding value would put
  // a systematic bias on every estimate
  const randBound = Math.round(probability * RAND_RANGE)
  return { randBound, probability: randBound / RAND_RANGE }
}

/**
 * Is this request's total estimated? The count model in one sentence: totals are exact by
 * default, EXCEPT ranked text searches on large datasets where they are estimated —
 * count=estimate opts any query into the same estimation, count=exact opts out. Returns
 * the sampling mode when the total is estimated (and the feature is enabled), null when it
 * stays exact (or is not computed at all).
 */
export const getCountMode = (
  dataset: { count?: number },
  query: Record<string, any>,
  cfg: ApproxCountConfig
): ApproxCountMode | null => {
  if (cfg.minDatasetSize == null) return null // kill switch: no sampling anywhere
  if (typeof dataset.count !== 'number' || dataset.count <= 0) return null
  if (query.count === 'false' || query.after) return null // no total is computed at all
  // explicit opt-in: any query shape, any dataset size
  if (query.count === 'estimate') return { cap: cfg.cap, ...getSamplingParams(dataset.count, cfg) }
  if (query.count === 'exact') return null
  // the default: only page-1 ranked text searches (q present, _score is the primary sort —
  // commons.ts appends _score only when there is a q and no explicit sort) on large datasets
  if (dataset.count < cfg.minDatasetSize) return null
  if (!String(query.q ?? query._c_q ?? '').trim()) return null
  if (query.sort || query.collapse) return null
  return { cap: cfg.cap, ...getSamplingParams(dataset.count, cfg) }
}

/** Extrapolate the sample-slice count; the first request saw relation "gte", so never report ≤ cap. */
export const extrapolateApproxTotal = (sampledCount: number, mode: ApproxCountMode): number =>
  Math.max(mode.cap + 1, Math.round(sampledCount / mode.probability))

/**
 * Margin of error of a sampled estimate, in percent (meta.totalMarginPct): the ~95 %
 * confidence half-width of a binomial sample, ±1.96/√samples, rounded UP to a whole percent
 * and clamped to [1, 100] — presented as a margin, never as a hard bound.
 */
export const estimateMarginPct = (sampledCount: number): number =>
  sampledCount > 0 ? Math.min(100, Math.max(1, Math.ceil(100 * 1.96 / Math.sqrt(sampledCount)))) : 100

// ---- q_mode extension: or|and|adapt on top of legacy simple|complete ----

export type QMode = 'simple' | 'complete' | 'and' | 'adapt'

// adapt is the default: on large datasets, ranked multi-word searches ignore their
// over-common words in filtering (never below the cap — see adaptive-q.ts); everywhere
// else adapt degrades to plain OR, so small/filtered/exact requests behave as always.
export const DEFAULT_Q_MODE = 'adapt'

export const parseQMode = (raw: string | undefined, dflt: string): QMode => {
  const value = raw ?? dflt
  if (value === 'or' || value === 'simple') return 'simple'
  if (value === 'complete' || value === 'and' || value === 'adapt') return value
  throw i18nHttpError(400, 'errors.query.invalidQMode', { value })
}

/**
 * Parse and validate q_ignored — the words excluded from the non-scoring filter of the
 * score-broad-match-strict shape (they keep scoring); pinned by q_mode=adapt in next
 * links, or set manually. Every word must be a whitespace token of q, and at least one
 * word of q must remain retained, else 400.
 */
export const parseQIgnored = (q: string, raw: string): string[] => {
  const qWords = new Set(q.split(/\s+/))
  const words = String(raw).split(',').map(word => word.trim()).filter(Boolean)
  for (const word of words) {
    if (!qWords.has(word)) throw i18nHttpError(400, 'errors.query.qIgnoredNotInQ', { word })
  }
  if (new Set(words).size >= qWords.size) throw i18nHttpError(400, 'errors.query.qIgnoredAll')
  return words
}

export interface OrAdaptCandidate {
  /** the words dropped from filtering, most frequent first */
  ignored: string[]
  /** the words whose OR forms the non-scoring filter */
  retained: string[]
  /** sampled size of the retained union; null = needs an ES count (bounds could not decide) */
  sampledCount: number | null
}

/**
 * Candidates for OR-of-retained adapt, ordered strictest-first: ignore the k most frequent
 * words, k = words.length-1 … 0 (k=0 = nothing ignored, the plain OR — always last).
 * Union-size bounds fill sampledCount without an ES count where they can: a single
 * retained word IS its solo count; union ≤ sum(solo) < floor disqualifies; union ≥
 * max(solo) ≥ floor qualifies outright — and since every stricter candidate already
 * failed, that candidate will be chosen, so the walk stops there (its exact sampled count
 * is still needed, for the display total). Measured to eliminate the second probe in most
 * real queries — benchmark/INVESTIGATIONS.md §14 finding 3.
 */
export const buildOrAdaptCandidates = (
  words: string[],
  soloSampledCount: Record<string, number>,
  orSampledCount: number,
  floorSample: number
): OrAdaptCandidate[] => {
  const byFreq = [...words].sort((a, b) => soloSampledCount[b] - soloSampledCount[a])
  const candidates: OrAdaptCandidate[] = []
  for (let k = words.length - 1; k >= 1; k--) {
    const candidate: OrAdaptCandidate = { ignored: byFreq.slice(0, k), retained: byFreq.slice(k), sampledCount: null }
    candidates.push(candidate)
    const solos = candidate.retained.map(word => soloSampledCount[word])
    const max = Math.max(...solos)
    const sum = solos.reduce((a, b) => a + b, 0)
    if (candidate.retained.length === 1) {
      candidate.sampledCount = solos[0]
      if (solos[0] >= floorSample) break
    } else if (sum < floorSample) {
      candidate.sampledCount = sum // disqualified either way — the ≤-bound is enough
    } else if (max >= floorSample) {
      break // qualified outright: chosen; only its display total still needs counting
    }
  }
  candidates.push({ ignored: [], retained: byFreq, sampledCount: orSampledCount })
  return candidates
}

// Sampling-noise margin (~2σ at MIN_BOUNDARY_SAMPLES) protecting the never-below-cap
// invariant: a candidate qualifies only when its estimate clears cap × this margin, so a
// candidate whose TRUE total sits slightly below the cap cannot be chosen through sampling
// noise. A statistical constant, deliberately not configuration.
export const ADAPT_FLOOR_SAFETY = 1.2

/**
 * Minimum "bite" for an adapt ignore-set: the retained union must exclude at least 2 % of
 * the sampled OR set, else filtering is pointless overhead (phrase-like queries whose
 * words co-occur) and adapt reports nothing ignored. Both counts are nested on the same
 * sample slice — the comparison is exact. A UX constant, deliberately not configuration.
 */
export const ADAPT_MIN_BITE = 0.98

/**
 * Pick the strictest candidate whose sampled support clears floorSample — or the last
 * (loosest) candidate when none does. THE INVARIANT: adapt never tightens a search below
 * the exactness horizon (the track_total_hits cap): floorSample = cap × probability ×
 * ADAPT_FLOOR_SAFETY, so a qualifying candidate always represents ≥ cap real matches, with
 * statistical confidence (≥ ~100 samples). Candidates are ordered strictest-first by the
 * caller (see adaptive-q.ts).
 */
export const chooseStrictestCandidate = <T extends { sampledCount: number }> (
  candidates: T[],
  floorSample: number
): T => {
  return candidates.find(candidate => candidate.sampledCount >= floorSample) ?? candidates[candidates.length - 1]
}

// ---- value-level narrowing for multi-valued (separator) columns ----

// A `terms` aggregation is document-scoped: it emits every value a matching document holds in the
// field. On a single-valued column document and value are 1:1 so this is invisible, but on a
// multi-valued (`separator`) column the sibling values of a matching row ride along — a `q` meant
// to narrow an autocomplete list cannot narrow it, and since `size` truncates AFTER that, the real
// matches can be pushed out of the page entirely.
//
// The narrowing is done with the aggregation's `include`, the only value-level filter ES offers
// that stays on the term dictionary (a runtime field would work too, but it runs a script per
// matching document and loses global ordinals). `include` matches the RAW keyword bytes: no
// analyzer, so case and diacritics folding — what `insensitive_normalizer` does at index time —
// has to be carried by the pattern itself, each letter expanded into a class of its variants.

const luceneRegexpSpecials = '.?+*|{}[]()"\\#@&<>~'

// base letter -> every Latin code point that folds to it (both cases). Built once from the same
// decomposition `asciifolding` applies, so the pattern accepts exactly what the index normalizes
// together.
const foldingVariants = (() => {
  const variants = new Map<string, string[]>()
  for (let codePoint = 0x41; codePoint <= 0x24f; codePoint++) {
    const char = String.fromCodePoint(codePoint)
    const base = char.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    if (base.length !== 1 || !/[a-z]/.test(base)) continue
    const entry = variants.get(base)
    if (entry) entry.push(char)
    else variants.set(base, [char])
  }
  return variants
})()

// `q` is read literally here, so a query using simple_query_string operators (OR, negation,
// phrases, fuzziness) has no faithful literal reading — narrowing on it would empty the list.
// `*` and `?` are absent on purpose: those are translated, not declined.
const nonLiteralQ = /[|"()~]|(^|\s)[+-]/

/**
 * Ceiling on the user wildcards translated into the pattern. `.*` segments are what makes
 * determinization expensive — `.*a.*b.*c.*…` is the textbook subset-construction blow-up, roughly
 * doubling the state count per segment — and the length cap alone does not bound them (200
 * characters of `a*b*c*…` is 100 of them). Three keeps the automaton trivial while covering every
 * realistic query; past it the values are simply left un-narrowed.
 */
const MAX_PATTERN_WILDCARDS = 3

const foldedChar = (char: string) => {
  const base = char.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  const variants = foldingVariants.get(base)
  if (variants) return `[${variants.join('')}]`
  if (char === '*') return '.*'
  if (char === '?') return '.'
  return luceneRegexpSpecials.includes(char) ? `\\${char}` : char
}

/**
 * The `include` regexp narrowing a multi-valued column's values to those matching `q`, or
 * `undefined` when `q` has no literal reading and the values must be left alone.
 *
 * A `prefix` query keeps the values starting with it, a `contains` one the values holding it
 * anywhere. The query is always read as a SINGLE contiguous string, never split into per-word
 * alternatives: lucene's `&` intersection would express "every word, in any order" and is the
 * more forgiving semantics, but intersecting N `.*word.*` automata is exponential in N and
 * determinization runs uninterruptibly inside ES — a crafted multi-word `q` exhausted a node's
 * whole heap in testing. The pattern this builds is a plain concatenation, linear in the query
 * length, and that length is capped: a pattern longer than the longest indexable keyword cannot
 * match any value anyway.
 */
export const valuesIncludePattern = (q: string, mode: 'prefix' | 'contains'): string | undefined => {
  const trimmed = q.trim()
  if (!trimmed || trimmed.length > KEYWORD_IGNORE_ABOVE || nonLiteralQ.test(trimmed)) return undefined
  if ((trimmed.match(/\*/g)?.length ?? 0) > MAX_PATTERN_WILDCARDS) return undefined
  const pattern = [...trimmed].map(foldedChar).join('')
  if (mode === 'contains') return `.*${pattern}.*`
  return pattern.endsWith('.*') ? pattern : `${pattern}.*`
}

// The narrowing filters, in the order they win. A value the caller named explicitly (`_in`/`_eq`)
// is never narrowed away by a looser predicate, and `q` — the least specific instruction — comes
// last. A terms agg accepts a single `include`, hence a precedence rather than a conjunction.
const EXACT_VALUE_SUFFIXES = ['_in', '_eq'] as const
const PREDICATE_SUFFIXES = { _starts: 'prefix', _contains: 'contains', _search: 'contains' } as const

// `a,b` — or `"a,b",c` when a value holds a comma. Mirrors the parsing in commons.ts's filter
// loop, minus its throwing: a malformed value is rejected there, on the row-filtering path.
const parseFilterValues = (raw: string): string[] => {
  if (!raw) return []
  try {
    if (raw.startsWith('"')) return JSON.parse(`[${raw}]`)
  } catch { return [] }
  return raw.split(',').filter(Boolean)
}

// A column is addressable by key (`tags_in`) or, for dashboards applying a filter across
// datasets, by the concept it carries (`_c_topic_in`) — the same two forms commons.ts resolves.
const sameColumnParam = (prop: any, query: Record<string, any>, suffix: string): string | undefined => {
  const byKey = query[`${prop.key}${suffix}`]
  if (byKey) return byKey
  const conceptId = prop['x-concept']?.primary ? prop['x-concept'].id : undefined
  return conceptId ? query[`_c_${conceptId}${suffix}`] : undefined
}

/**
 * The values an `_in`/`_eq` filter on THIS column names explicitly, or `undefined` when none does.
 * Shared with the `x-labelsRestricted` shortcut, which answers without going to Elasticsearch at
 * all and must narrow the same way.
 */
export const sameColumnExactValues = (prop: any, query: Record<string, any>): string[] | undefined => {
  for (const suffix of EXACT_VALUE_SUFFIXES) {
    const raw = sameColumnParam(prop, query, suffix)
    if (!raw) continue
    const values = parseFilterValues(raw)
    if (values.length) return values
  }
  return undefined
}

/**
 * The `include` narrowing the listed values of a multi-valued column, or `undefined` to leave the
 * buckets alone.
 *
 * A filter on ANOTHER column selects rows and must not touch the value list — `city_eq=Paris`
 * still lists every tag the Paris rows carry. A filter on the column being listed is a statement
 * about the values themselves, so it narrows them; negative filters need nothing, having already
 * removed every row holding the value.
 */
export const valuesIncludeClause = (
  prop: any,
  query: Record<string, any>,
  qMode: string
): string | string[] | undefined => {
  // single-valued columns need no narrowing: document and value are 1:1, and a literal pattern
  // would only lose the analyzed (stemmed) matches the query legitimately made
  if (!prop?.separator) return undefined

  const exactValues = sameColumnExactValues(prop, query)
  if (exactValues) return exactValues

  for (const [suffix, mode] of Object.entries(PREDICATE_SUFFIXES)) {
    const raw = sameColumnParam(prop, query, suffix)
    if (raw) return valuesIncludePattern(raw, mode)
  }

  const q = (query.q ?? query._c_q)?.trim()
  if (!q) return undefined
  // complete mode reads `q` as a prefix, unless the column opted into the wildcard capability —
  // its doc-level clause then also matches `*q*`, and the narrowing must not undo that
  const prefix = qMode === 'complete' && !prop['x-capabilities']?.wildcard
  return valuesIncludePattern(q, prefix ? 'prefix' : 'contains')
}

// the maximum precision_threshold accepted by Elasticsearch: below it the cardinality agg counts
// (practically) exactly, above it the count is an HyperLogLog estimate
export const UNIQUE_VALUES_PRECISION_THRESHOLD = 40000
const UNIQUE_VALUES_TOLERANCE = 0.01

/**
 * Whether a column holds a distinct value on every line, from its distinct values count (empty
 * values are not counted) and the number of lines. Strict below the precision threshold, within
 * a small tolerance above it, where the estimate can land on either side of the true count.
 */
export const hasUniqueValues = (cardinality: number, nbLines: number): boolean => {
  if (!nbLines) return false
  if (nbLines <= UNIQUE_VALUES_PRECISION_THRESHOLD) return cardinality === nbLines
  return Math.abs(cardinality - nbLines) <= nbLines * UNIQUE_VALUES_TOLERANCE
}

// an index without alias is the temp index of a running indexing until its switchAlias: only
// older indices are candidates, and this must stay above the longest indexing of a dataset
export const ORPHAN_INDEX_GRACE_MS = 24 * 60 * 60 * 1000

export interface OrphanIndexCandidate {
  index: string
  // epoch ms, the `creation.date` column of cat.indices
  createdAt: number
  // names of the aliases (production or draft) pointing to the index
  aliases: string[]
}

export type OrphanReason = 'no-alias' | 'dataset-deleted'

export interface OrphanIndex {
  index: string
  datasetId: string
  reason: OrphanReason
}

/**
 * The state of an index named after a dataset, the one definition shared by the sweep, the admin
 * page and the per-dataset diagnosis:
 * - `ok`: referenced by an alias of a dataset that exists;
 * - `orphan`: referenced by no alias, or belonging to a deleted dataset, and deleted by the next sweep;
 * - `pending`: an orphan the sweep keeps for now, inside the grace period (`deleteInMs` is the time
 *   left) or of a dataset locked by a running task (`deleteInMs` null, after the task), or without
 *   a known creation date (`deleteInMs` null, kept).
 */
export type IndexState =
  | { state: 'ok', reason?: undefined, deleteInMs?: undefined, locked?: undefined }
  | { state: 'orphan', reason: OrphanReason, deleteInMs?: undefined, locked?: undefined }
  | { state: 'pending', reason: OrphanReason, deleteInMs: number | null, locked: boolean }

export const classifyIndex = (
  candidate: OrphanIndexCandidate,
  datasetExists: boolean,
  locked: boolean,
  now: number,
  graceMs: number
): IndexState => {
  let reason: OrphanReason
  if (!datasetExists) reason = 'dataset-deleted'
  else if (!candidate.aliases.length) reason = 'no-alias'
  else return { state: 'ok' }
  const age = now - candidate.createdAt
  if (Number.isNaN(age)) return { state: 'pending', reason, deleteInMs: null, locked }
  if (locked) return { state: 'pending', reason, deleteInMs: null, locked }
  if (age < graceMs) return { state: 'pending', reason, deleteInMs: graceMs - age, locked }
  return { state: 'orphan', reason }
}

/**
 * Classify the indices named after a dataset; an index named otherwise is left out. Extra fields of
 * the candidates (e.g. their size) are kept.
 */
export const classifyDatasetIndices = <C extends OrphanIndexCandidate>(
  candidates: C[],
  indicesPrefix: string,
  existingDatasetIds: Set<string>,
  lockedDatasetIds: Set<string>,
  now: number,
  graceMs: number
): Array<C & { datasetId: string } & IndexState> => {
  const out: Array<C & { datasetId: string } & IndexState> = []
  for (const candidate of candidates) {
    const datasetId = parseIndexName(candidate.index, indicesPrefix)
    if (!datasetId) continue
    const state = classifyIndex(candidate, existingDatasetIds.has(datasetId), lockedDatasetIds.has(datasetId), now, graceMs)
    out.push({ ...candidate, datasetId, ...state })
  }
  return out
}

/** The indices the sweep deletes: the `orphan` ones of classifyDatasetIndices. */
export const selectOrphanIndices = (
  candidates: OrphanIndexCandidate[],
  indicesPrefix: string,
  existingDatasetIds: Set<string>,
  lockedDatasetIds: Set<string>,
  now: number,
  graceMs: number
): OrphanIndex[] => {
  const orphans: OrphanIndex[] = []
  for (const c of classifyDatasetIndices(candidates, indicesPrefix, existingDatasetIds, lockedDatasetIds, now, graceMs)) {
    if (c.state === 'orphan') orphans.push({ index: c.index, datasetId: c.datasetId, reason: c.reason })
  }
  return orphans
}

/**
 * Build the candidates from the rows of `cat.indices` (h: index,creation.date,store.size, bytes: b)
 * and of `cat.aliases` (h: alias,index). `cat.aliases` lists the aliases of the cluster state;
 * `indices.getAlias` on a wildcard can answer 404 when an index of the pattern is deleted during
 * the request, on a cluster with constant churn.
 */
export const joinIndexAliases = (
  catIndexRows: Array<Record<string, any>>,
  catAliasRows: Array<Record<string, any>>
): Array<OrphanIndexCandidate & { storeBytes: number }> => {
  const aliasesByIndex = new Map<string, string[]>()
  for (const row of catAliasRows) {
    if (!row.index || !row.alias) continue
    let aliases = aliasesByIndex.get(row.index)
    if (!aliases) aliasesByIndex.set(row.index, aliases = [])
    aliases.push(row.alias)
  }
  return catIndexRows
    .filter(row => row.index)
    .map(row => ({
      index: row.index as string,
      // Number(null) would be 0, an index as old as can be
      createdAt: row['creation.date'] == null || row['creation.date'] === '' ? NaN : Number(row['creation.date']),
      aliases: aliasesByIndex.get(row.index) ?? [],
      storeBytes: Number(row['store.size'] ?? 0) || 0
    }))
}

/**
 * The indices an alias references, from the rows of `cat.aliases` (h: alias,index). Read this way
 * and not with `indices.getAlias`, which resolves every index of the cluster and can answer 404 when
 * one of them is deleted during the request: a switch would then not remove the alias from its
 * current index.
 */
export const aliasIndices = (catAliasRows: Array<Record<string, any>>, alias: string): string[] =>
  catAliasRows.filter(row => row.alias === alias && row.index).map(row => row.index as string)

/**
 * The actions of an atomic `updateAliases` that leave `alias` on `target` alone (`alsoRemove`:
 * other removals made in the same update). Empty when the alias already references `target` alone.
 */
export const aliasSwitchActions = (
  alias: string,
  currentIndices: string[],
  target: string,
  alsoRemove: Array<{ alias: string, index: string }> = []
): Array<{ remove: { alias: string, index: string } } | { add: { alias: string, index: string } }> => [
  ...alsoRemove.map(remove => ({ remove })),
  ...currentIndices.filter(index => index !== target).map(index => ({ remove: { alias, index } })),
  ...(currentIndices.includes(target) ? [] : [{ add: { alias, index: target } }])
]

// above this share of the dataset indices (and this count), deletions for deleted datasets are refused
export const MAX_DELETED_DATASETS_RATIO = 0.1
export const MAX_DELETED_DATASETS_FREE = 10

/**
 * The `dataset-deleted` reason trusts the datasets collection: data-fair connected to the wrong or
 * an empty database (a misconfiguration, a restore in progress) would see every index as orphan.
 * When that reason covers too many indices, it is refused for the whole run, for an operator to look.
 */
export const deletedDatasetsGuard = (orphans: OrphanIndex[], nbDatasetIndices: number) => {
  const nbDeleted = orphans.filter(o => o.reason === 'dataset-deleted').length
  const refused = nbDeleted > MAX_DELETED_DATASETS_FREE && nbDeleted > nbDatasetIndices * MAX_DELETED_DATASETS_RATIO
  return { refused, nbDeleted, orphans: refused ? orphans.filter(o => o.reason !== 'dataset-deleted') : orphans }
}

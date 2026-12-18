/**
 * The text formatters of the API's agent text (./agent-text.ts): a copy of the formatters of the page tools
 * (agent-tools/, @data-fair/agent-tools-data-fair), deprecated and soon removed, so the MCP tools keep the text the
 * page tools were tuned to without depending on them. Only the formatting is copied, not the tools' schemas nor
 * their queries. The copies are not kept in sync: this one is the one that lives on.
 */
import { stringify as csvStringify } from 'csv-stringify/sync'

// shared helpers

/**
 * Copy only the listed keys (that are defined) from an object. Used to keep
 * structuredContent in sync with output schemas declared with additionalProperties:false:
 * raw API sub-objects (e.g. license, timePeriod) may carry extra keys that MCP hosts reject.
 */
function pick<T extends Record<string, any>> (obj: T, keys: (keyof T)[]): Partial<T> {
  const result: Partial<T> = {}
  for (const key of keys) {
    if (obj[key] !== undefined) result[key] = obj[key]
  }
  return result
}

// the columns are the given ones (the select order), then any other key found in any row in first-seen order:
// Elasticsearch omits the empty fields of a row, so the first row's keys do not cover the page. Booleans as words
// (the library's default writes 1 and an empty field), no record delimiter after the last row.
function toCsv (rows: Record<string, any>[], columns?: string[]): string {
  if (!rows.length) return ''
  const keys = new Set<string>(columns ?? [])
  for (const row of rows) for (const key of Object.keys(row)) keys.add(key)
  return csvStringify(rows, { header: true, columns: [...keys], cast: { boolean: value => String(value) } }).replace(/\n$/, '')
}

/** Models copy the quotes of a quoted example ('"-count"'), which the API rejects as an unknown field. */
function unquoteSortKey (key: string): string {
  return key.trim().replace(/^["'`]+|["'`]+$/g, '')
}

/**
 * Drop incomplete _geo_distance sort entries (without :lon:lat suffix).
 * LLMs sometimes write sort: "_geo_distance" redundantly when a geoDistance filter is already present.
 * The API already auto-sorts by distance when a geo_distance filter is set.
 */
function normalizeSort (sort: string): string {
  return sort.split(',').map(part => {
    const trimmed = unquoteSortKey(part)
    if (/^-?_geo_distance$/.test(trimmed)) return null
    return trimmed
  }).filter(Boolean).join(',')
}

/**
 * Build the filter-relevant query params from common tool input params.
 * Returns a URL query string (e.g. "nom_search=Jean&_c_geo_distance=2.35,48.85,10km").
 * Excludes pagination (size, page) and tool-specific params (metric, field, etc.).
 *
 * `q`, `bbox`, `geo_distance` and `date_match` are emitted with the `_c_` prefix
 * (concept filters) so they survive the table/map URL sync, which only forwards
 * `_c_`-prefixed params through `useConceptFilters`. The API accepts both forms
 * interchangeably.
 */
export function buildFilterQueryString (params: { q?: string, filters?: Record<string, any>, sort?: string, select?: string, bbox?: string, geoDistance?: string, dateMatch?: string }): string | undefined {
  const searchParams = new URLSearchParams()
  if (params.q) searchParams.set('_c_q', params.q)
  if (params.filters) {
    for (const [key, value] of Object.entries(params.filters)) searchParams.set(key, String(value))
  }
  if (params.sort) {
    const normalized = normalizeSort(params.sort)
    if (normalized) searchParams.set('sort', normalized)
  }
  // A filterQuery is pasted into table/map page links, and pages choose their columns
  // with `cols`; `select` is the API's and the table page ignored it, so links promised
  // columns the page did not hide. `_id` is not a column a page can show.
  const cols = params.select?.split(',').map(s => s.trim()).filter(k => k && k !== '_id')
  if (cols?.length) searchParams.set('cols', cols.join(','))
  if (params.bbox) searchParams.set('_c_bbox', params.bbox)
  if (params.geoDistance) searchParams.set('_c_geo_distance', params.geoDistance)
  if (params.dateMatch) searchParams.set('_c_date_match', params.dateMatch)
  const qs = searchParams.toString()
  return qs || undefined
}

/**
 * A column the platform adds to every row (_geopoint, _geoshape, _updatedAt, _attachment_url…),
 * as opposed to one of the producer's data. Extension outputs are `_`-prefixed too, but they
 * are columns the owner chose to add, so they stay with the data.
 */
function isPlatformColumn (col: any): boolean {
  return !!col?.['x-calculated'] && typeof col.key === 'string' && col.key.startsWith('_') && !col['x-extension']
}

// a dataset documented column by column (115 columns, several sentences each) gave a 60 KB table
const COLUMN_DESCRIPTION_MAX = 160

/** A text on one markdown table cell: whitespace collapsed, pipes escaped, cut after max characters. */
function tableCell (text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const cut = flat.length > max ? flat.slice(0, max).trimEnd() + '…' : flat
  return cut.replace(/\|/g, '\\|')
}

function escapePipes (text: string): string {
  return text.replace(/\|/g, '\\|')
}

const SCHEMA_TABLE_HEADER = ['| Key | Type | Title | Notes |', '|-----|------|-------|-------|']

/**
 * The schema as markdown: the data columns, then the platform columns in a table of their
 * own. One table mixing both had the assistant describe a dataset to its owner with
 * `_geopoint` among its columns.
 */
function formatSchemaTable (schema: any[]): string[] {
  const rows = (cols: any[]) => formatSchemaColumns(cols) ?? []
  const lines = [...SCHEMA_TABLE_HEADER, ...rows((schema ?? []).filter(col => !isPlatformColumn(col)))]
  const platform = rows((schema ?? []).filter(isPlatformColumn))
  if (platform.length) {
    lines.push('', '### Platform columns', 'Computed by Data Fair, not part of the data: usable in queries, never presented as columns of the dataset.', ...SCHEMA_TABLE_HEADER, ...platform)
  }
  return lines
}

/**
 * The line ending the schema of an editable dataset: which tool writes its lines. The forms earn their
 * cost on a column whose accepted values come from a request (x-fromUrl, master-data columns), which
 * form_getFieldSuggestions resolves; otherwise a JSON write with the table's rules is the default.
 */
export function writingLinesAdvice (schema: any[]): string {
  const fromUrl = (schema ?? [])
    .filter(col => !col['x-extension'] && !col['x-calculated'] && !String(col.key).startsWith('_') && col['x-fromUrl'])
    .map(col => col.key)
  if (fromUrl.length) {
    return `Writing lines: use the forms datafair_create_line and datafair_edit_line; they suggest the accepted values of ${fromUrl.join(', ')} (form_getFieldSuggestions). datafair_bulk_lines also works for many lines, with the exact keys of those columns.`
  }
  return 'Writing lines: use datafair_bulk_lines, for one line or many; the table above gives every rule a line must meet.'
}

/** A caller who may write the lines: the operations the API grants (editPage is given on the same ones). */
const canWriteLines = (dataset: any): boolean =>
  !!dataset.editPage || ['createLine', 'postLine', 'bulkLines'].some(operation => dataset.userPermissions?.includes(operation))

const CONSTRAINT_LABELS: Record<string, (c: any) => string> = {
  unique: c => `unique on ${(c.properties ?? []).join(', ')}`,
  dateCoherence: () => 'dateCoherence: end date after start date'
}

/** The primary key and the constraints a line write is checked against. */
function writeRuleLines (dataset: any): string[] {
  const lines: string[] = []
  if (dataset.primaryKey?.length) lines.push(`Primary key: ${dataset.primaryKey.join(', ')}`)
  for (const c of dataset.constraints ?? []) lines.push(`Constraint: ${(CONSTRAINT_LABELS[c.type] ?? (() => String(c.type)))(c)}`)
  return lines
}

/**
 * Format schema columns into markdown table rows.
 * Filters out internal columns (_i, _id, _rand).
 */
function formatSchemaColumns (schema: any[]): string[] | undefined {
  return schema
    ?.filter((col: any) => !['_i', '_id', '_rand'].includes(col.key))
    .map((col: any) => {
      const notes: string[] = []
      if (col.description) notes.push(tableCell(col.description, COLUMN_DESCRIPTION_MAX))
      // _geopoint/_geocorners are stored lat,lon — warn that geo_distance/bbox filters use the reverse order
      if (col.key === '_geopoint' || col.key === '_geocorners') notes.push('⚠️ geo_distance/bbox filters use the REVERSE order (lon,lat)')
      if (col['x-concept']?.title) notes.push(escapePipes(`concept: ${col['x-concept'].title}`))
      if (col.enum) {
        const shown = escapePipes(col.enum.slice(0, 20).join(', '))
        notes.push(col.enum.length > 20 ? `enum: ${shown}… (${col.enum.length} total)` : `enum: ${shown}`)
      }
      if (col['x-labels']) {
        const entries = Object.entries(col['x-labels'])
        if (col['x-labelsRestricted']) {
          // every key: a JSON write must use one of them
          notes.push(`labels (restricted): ${entries.map(([k, v]) => escapePipes(`${k}=${v}`)).join(', ')}`)
        } else {
          const shown = escapePipes(entries.slice(0, 10).map(([k, v]) => `${k}=${v}`).join(', '))
          notes.push(entries.length > 10 ? `labels: ${shown}… (${entries.length} total)` : `labels: ${shown}`)
        }
      }
      // the rules a line write checks, so they are not learnt through a 400
      if (col['x-required']) notes.push('required')
      // whole (a pattern must stay exact), pipes escaped so an alternation does not add table columns
      if (col.pattern) notes.push(escapePipes(`pattern: ${col.pattern}${col.patternErrorMessage ? ` (${col.patternErrorMessage})` : ''}`))
      if (col.separator) notes.push(`multi-valued: array or values joined by "${col.separator}"`)
      if (col['x-master']) {
        const key = col['x-concept']?.title
        // x-master.id is the action's id; the dataset is the remote service `dataset:<id>`
        const master = col['x-master']
        const datasetId = typeof master.remoteService === 'string' ? master.remoteService.replace(/^dataset:/, '') : master.title
        notes.push(`refers to dataset ${escapePipes(String(datasetId))}${key ? `, key: ${escapePipes(key)}` : ''}`)
      }
      if (col['x-extension'] || col['x-calculated']) notes.push('read-only')
      // The label the UI shows: a column declared by hand keeps its name in x-originalName
      // with an empty title, and printing only `title` had the assistant tell a person their
      // freshly declared columns had no readable labels.
      return `| \`${col.key}\` | ${col.type} | ${escapePipes(col.title || col['x-originalName'] || '')} | ${notes.join(' — ')} |`
    })
}

// search_data

export interface SearchDataParams {
  datasetId: string
  q?: string
  filters?: Record<string, any>
  select?: string
  sort?: string
  size?: number
  page?: number
  bbox?: string
  geoDistance?: string
  dateMatch?: string
}

/**
 * @param options.nextPage the line telling how to get the next page, given the next URL. Defaults
 * to this tool's `next` input; a caller whose tool pages otherwise (the MCP tool takes `after`)
 * says so here; an empty line leaves the next page out.
 */
export function formatSearchData (data: any, params: SearchDataParams, options?: { nextPage?: (next: string) => string }): { text: string, structuredContent: Record<string, any> } {
  // the internal columns are left out by the query (es/commons.ts, an agent's read), not here: the rows the MCP
  // tool returns beside this text are the same
  const rows = data.results ?? []
  const filterQueryString = buildFilterQueryString(params)
  const totalLabel = data.meta?.totalMarginPct ? `**~${data.total}** rows found (±${data.meta.totalMarginPct}% sampled estimate)` : `**${data.total}** rows found`
  const lines = [
    // a page reached through a cursor (next / after) carries no total, and its number is unknown
    data.total == null ? `Showing ${rows.length} more rows (a following page)` : `${totalLabel} (showing ${rows.length}, page ${params.page || 1})`
  ]
  if (rows.length) lines.push('', toCsv(rows, params.select?.split(',').map(s => s.trim()).filter(Boolean)))
  // defensive: this tool hardcodes q_mode=complete (exempt from adapt) so ignoredWords should
  // not appear today — but render it faithfully rather than silently dropping it if that changes
  if (data.meta?.ignoredWords?.length) {
    lines.push('', `Note: the very frequent words (${data.meta.ignoredWords.join(', ')}) were ignored for filtering (they still count for ranking).`)
  }
  if (data.next) {
    // The cursor only travels back to the model through this text (the harness forwards
    // tool text, not structuredContent). Emit the URL verbatim so the model can pass it as
    // the `next` param instead of fabricating one. See structuredContent.next below.
    // an empty line from options.nextPage: the caller's tool cannot reach that page, nothing is said
    const nextLine = options?.nextPage ? options.nextPage(data.next) : `Next page available — call search_data again with next set to this URL:\n${data.next}`
    if (nextLine) lines.push('', nextLine)
  }
  if (filterQueryString) {
    lines.push('', `Filter query: ${filterQueryString}`)
  }
  if (data.meta?.hints?.length) {
    lines.push('', ...data.meta.hints.map((hint: string) => `> Hint: ${hint}`))
  }
  const structuredContent: Record<string, any> = {
    datasetId: params.datasetId,
    total: data.total,
    results: rows
  }
  if (data.next) structuredContent.next = data.next
  return { text: lines.join('\n'), structuredContent }
}

// aggregate_data

export interface AggregateDataParams {
  datasetId: string
  groupByColumns: string[]
  /** the full-text search (the MCP tools' q) */
  q?: string
  metric?: { column?: string, type?: string }
  filters?: Record<string, any>
  sort?: string
  bbox?: string
  geoDistance?: string
  dateMatch?: string
}

export function formatAggregateData (data: any, params: AggregateDataParams): { text: string, structuredContent: Record<string, any> } {
  const formatAgg = (agg: any, indent: string): string => {
    let line = `${indent}- **${agg.value}**: ${agg.total} rows`
    if (params.metric && params.metric.type !== 'count' && agg.metric != null) {
      line += `, ${params.metric.type}(${params.metric.column}) = ${agg.metric}`
    }
    if (agg.aggs?.length) {
      line += '\n' + agg.aggs.map((sub: any) => formatAgg(sub, indent + '  ')).join('\n')
    }
    return line
  }

  // the sort keys here (count, key, metric) order the groups, not the rows: a table link carrying them fails
  const filterQueryString = buildFilterQueryString({ ...params, sort: undefined })
  const aggs = data.aggs ?? []
  const lines = [
    `**${data.total}** total rows, **${data.total_values}** distinct values of ${params.groupByColumns?.[0]}, **${aggs.length}** groups shown, **${data.total_other}** rows not represented`,
    '',
    ...aggs.map((agg: any) => formatAgg(agg, ''))
  ]
  if (filterQueryString) {
    lines.push('', `Filter query: ${filterQueryString}`)
  }
  if (data.meta?.hints?.length) {
    lines.push('', ...data.meta.hints.map((hint: string) => `> Hint: ${hint}`))
  }
  const text = lines.join('\n')

  return {
    text,
    structuredContent: {
      datasetId: params.datasetId,
      total: data.total,
      total_values: data.total_values,
      total_other: data.total_other,
      aggs: data.aggs ?? []
    }
  }
}

// calculate_metric

export interface CalculateMetricParams {
  datasetId: string
  fieldKey: string
  metric: string
  /** the full-text search (the MCP tools' q) */
  q?: string
  percents?: string
  filters?: Record<string, any>
  bbox?: string
  geoDistance?: string
  dateMatch?: string
}

/**
 * The API answers percentiles as an ARRAY of `{key, value}` pairs — metric-agg.ts
 * sets `keyed = false`, so Elasticsearch is asked for the unkeyed form. This
 * tool's outputSchema and description both promise an object keyed by
 * percentage, and JSON Schema counts array as its own type, so the call used to
 * fail at the output boundary with `Instance type "array" is invalid` and the
 * model quietly gave up on a metric it had been offered.
 */
function keyPercentiles (metric: any): any {
  if (!Array.isArray(metric)) return metric
  const keyed: Record<string, any> = {}
  for (const entry of metric) {
    if (entry && typeof entry === 'object' && 'key' in entry) keyed[String(entry.key)] = entry.value
  }
  return Object.keys(keyed).length ? keyed : metric
}

export function formatCalculateMetric (data: any, params: CalculateMetricParams): { text: string, structuredContent: Record<string, any> } {
  const metric = params.metric === 'percentiles' ? keyPercentiles(data.metric) : data.metric
  let result: string
  if (params.metric === 'stats' && typeof metric === 'object') {
    result = Object.entries(metric).map(([k, v]) => `${k}: ${v}`).join(', ')
  } else if (params.metric === 'percentiles' && typeof metric === 'object') {
    result = Object.entries(metric).map(([k, v]) => `p${k}: ${v}`).join(', ')
  } else {
    result = String(metric)
  }

  const filterQueryString = buildFilterQueryString(params)
  const lines = [
    `**${params.metric}** of \`${params.fieldKey}\``,
    `Total rows: ${data.total}`,
    `Result: **${result}**`
  ]
  if (filterQueryString) {
    lines.push('', `Filter query: ${filterQueryString}`)
  }
  if (data.meta?.hints?.length) {
    lines.push('', ...data.meta.hints.map((hint: string) => `> Hint: ${hint}`))
  }

  return {
    text: lines.join('\n'),
    structuredContent: {
      datasetId: params.datasetId,
      fieldKey: params.fieldKey,
      total: data.total,
      metric
    }
  }
}

// describe_dataset

/**
 * Build structuredContent from the raw API dataset.
 */
function buildStructuredContent (fetchedData: any, link?: string): Record<string, any> {
  const dataset: any = {
    id: fetchedData.id,
    title: fetchedData.title
  }

  // Guarded like every other field below, and for a concrete reason: a dataset
  // the wizard has just created has no rows and no public page, so assigning
  // these unconditionally left keys whose value is literally `undefined`. The
  // host rejects those ("Instances of 'undefined' type are not supported"), so
  // describe_dataset threw precisely when the assistant looked at a dataset it
  // had just helped create.
  const page = link ?? fetchedData.page
  if (page !== undefined) dataset.page = page
  if (fetchedData.count !== undefined) dataset.count = fetchedData.count

  if (fetchedData.slug) dataset.slug = fetchedData.slug
  if (fetchedData.summary) dataset.summary = fetchedData.summary
  if (fetchedData.description) {
    dataset.description = fetchedData.description.length > 2000
      ? fetchedData.description.slice(0, 2000) + '… (truncated, see dataset page for full description)'
      : fetchedData.description
  }
  // Presence is the signal — absent rather than false for a dataset whose rows
  // come from a file, where line entry is not a thing that exists.
  if (fetchedData.isRest) dataset.editable = true
  if (fetchedData.keywords) dataset.keywords = fetchedData.keywords
  if (fetchedData.origin) dataset.origin = fetchedData.origin
  // Pick only the declared fields — the raw API license/timePeriod may carry extra keys
  // (and structuredContent is validated by MCP hosts under additionalProperties:false).
  if (fetchedData.license) {
    dataset.license = pick(fetchedData.license, ['href', 'title'])
  }
  if (fetchedData.topics) dataset.topics = fetchedData.topics.map((topic: any) => topic.title)
  if (fetchedData.spatial) dataset.spatial = fetchedData.spatial
  if (fetchedData.temporal) dataset.temporal = fetchedData.temporal
  if (fetchedData.frequency) dataset.frequency = fetchedData.frequency

  if (Array.isArray(fetchedData.bbox) && fetchedData.bbox.length > 0) {
    dataset.geolocalized = true
    dataset.bbox = fetchedData.bbox
  }

  if (fetchedData.timePeriod) {
    dataset.temporalDataset = true
    dataset.timePeriod = pick(fetchedData.timePeriod, ['startDate', 'endDate'])
  }

  if (fetchedData.schema) {
    dataset.schema = fetchedData.schema
      .filter((col: any) => !['_i', '_id', '_rand'].includes(col.key))
      .map((col: any) => {
        const colResult: any = { key: col.key, type: col.type }
        if (col.title) colResult.title = col.title
        if (col.description) colResult.description = col.description
        if (col['x-concept']?.title || col['x-concept']?.id) {
          colResult.concept = col['x-concept']?.title || col['x-concept']?.id
        }
        if (col.enum) {
          if (col.enum.length <= 20) {
            colResult.enum = col.enum
          } else {
            colResult.enum = col.enum.slice(0, 20)
            colResult.enumTruncated = true
            colResult.enumTotal = col.enum.length
          }
        }
        if (col['x-labels']) colResult.labels = col['x-labels']
        if (isPlatformColumn(col)) colResult.platform = true
        return colResult
      })
  }

  return dataset
}

/**
 * The visibility as an agent should read it. The API's `visibility` is about listing: an anonymous `read`
 * entry without `list` is "protected", though anyone can read the dataset (`public: true`). Reading
 * "protected", an agent told a person to open such a dataset to the public.
 */
const visibilityLabel = (dataset: any): string => {
  if (dataset.visibility === 'public') return 'public'
  if (dataset.public === true) return 'readable by anyone, anonymous visitors included, but not listed for them in the catalog'
  if (dataset.visibility === 'protected') return 'protected (shared with some accounts, not by anonymous visitors)'
  return dataset.visibility || '?'
}

/**
 * Serialize full dataset metadata + schema into markdown.
 */
/**
 * @param options.datasetLink overrides the link for the dataset. Defaults to the API `page` field (the
 * portal page through a portal).
 */
export function formatDescribeDataset (fetchedData: any, options?: { datasetLink?: (d: any) => string }): { text: string, structuredContent: Record<string, any> } {
  const link = options?.datasetLink ? options.datasetLink(fetchedData) : fetchedData.page
  const structuredContent = buildStructuredContent(fetchedData, link)

  const meta: string[] = [
    `# ${fetchedData.title}`,
    `- **ID:** \`${fetchedData.id}\``,
    `- **Status:** ${fetchedData.status || 'unknown'}`,
    `- **Rows:** ${fetchedData.count ?? '?'}`
  ]
  meta.push(`- **Visibility:** ${visibilityLabel(fetchedData)}`)
  if (fetchedData.slug) meta.push(`- **Slug:** ${fetchedData.slug}`)
  if (fetchedData.description) meta.push(`- **Description:** ${fetchedData.description.length > 2000 ? fetchedData.description.slice(0, 2000) + '…' : fetchedData.description}`)
  if (fetchedData.summary) meta.push(`- **Summary:** ${fetchedData.summary}`)
  if (fetchedData.topics?.length) meta.push(`- **Topics:** ${fetchedData.topics.map((t: any) => t.title).join(', ')}`)
  if (fetchedData.keywords?.length) meta.push(`- **Keywords:** ${fetchedData.keywords.join(', ')}`)
  if (fetchedData.license) meta.push(`- **License:** ${fetchedData.license.title}`)
  if (fetchedData.origin) meta.push(`- **Origin:** ${fetchedData.origin}`)
  if (fetchedData.creator) meta.push(`- **Producer:** ${fetchedData.creator}`)
  if (fetchedData.frequency) meta.push(`- **Frequency:** ${fetchedData.frequency}`)
  if (fetchedData.spatial) meta.push(`- **Spatial:** ${typeof fetchedData.spatial === 'string' ? fetchedData.spatial : JSON.stringify(fetchedData.spatial)}`)
  if (fetchedData.temporal) meta.push(`- **Temporal:** ${JSON.stringify(fetchedData.temporal)}`)
  if (Array.isArray(fetchedData.bbox) && fetchedData.bbox.length > 0) {
    meta.push(`- **Geolocalized:** yes (bbox: [${fetchedData.bbox.join(', ')}]). Geo filters (bbox, geoDistance) are available in search_data, aggregate_data, and calculate_metric.`)
  } else {
    // stated, not left out: judged runs offered a map of a dataset that had none
    meta.push('- **Geolocalized:** no — it has no map view and no geo filters, only its table.')
  }
  if (fetchedData.timePeriod) {
    meta.push(`- **Temporal dataset:** yes (${fetchedData.timePeriod.startDate} to ${fetchedData.timePeriod.endDate}). The dateMatch filter is available in search_data, aggregate_data, and calculate_metric.`)
  }
  // Stated rather than left to inference: a judged run concluded history was off on a
  // register that had it, from a 400 on selecting _updatedBy (which exists only with
  // updater tracking), and talked the person into creating a duplicate.
  if (fetchedData.isRest) {
    meta.push(`- **Row history:** ${fetchedData.rest?.history ? 'on' : 'off'}; **updater tracking** (who last changed each row, _updatedBy): ${fetchedData.rest?.storeUpdatedBy ? 'on' : 'off'}`)
  }
  if (link) meta.push(`- **Link:** ${link}`)
  // A judged run asked for a line to be recorded and a typo corrected in an editable dataset, was told
  // nothing of it, concluded it had no tool for either and sent the person to support. The page is the
  // one the API gave in `editPage` (only to a caller who may write the rows, on the back-office host),
  // as a link for the person: an MCP client has no navigation nor page tools, so no tool is promised.
  if (fetchedData.isRest && fetchedData.editPage) meta.push(`- **Editable:** yes. Its rows are added and corrected on its data-entry page: ${fetchedData.editPage} (give this link to the person).`)

  const sections = [...meta]
  if (fetchedData.schema?.length) {
    sections.push('', '## Schema', ...formatSchemaTable(fetchedData.schema))
    const rules = writeRuleLines(fetchedData)
    if (rules.length) sections.push('', ...rules)
    // for a caller who may write the lines, as the API gives editPage
    if (fetchedData.isRest && canWriteLines(fetchedData)) sections.push('', writingLinesAdvice(fetchedData.schema))
  }

  return { text: sections.join('\n'), structuredContent }
}

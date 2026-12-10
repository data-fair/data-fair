import type { SchemaProperty } from '#api/types'
import type { MaybeRefOrGetter } from 'vue'
import { useWindowSize } from '@vueuse/core'
import { withQuery } from 'ufo'
import { useDisplay } from 'vuetify'
import truncateMiddle from 'truncate-middle'
import { dateTimeInOwnTimeZone } from './format-date-logic'
import { formatNumber } from '@data-fair/lib-utils/format/number.js'
import { accountAvatarUrl } from '~/utils/account-avatar'
import { parseCompactJsonText, CompactJsonError, type CompactJsonEnvelope } from '@data-fair/lib-utils/compact-json/reader.js'
import type { CompactRow } from '@data-fair/lib-utils/compact-json/rows.js'
import { pageRowBuilder } from './compact-rows'

export type ExtendedResultValue = {
  raw: number | boolean | string,
  formatted: string,
  filterable: boolean,
  displayDetail: boolean,
  // decoration for the columns holding an account reference: an avatar rendered before the value,
  // captioned with the readable name that lives in the companion _*Name column
  avatar?: string,
  avatarTitle?: string
}
export type ExtendedResult = {
  _id: string,
  _thumbnail?: string,
  _geopoint?: object,
  _highlight?: Record<string, string[]>,
  // the row of the compact-json page behind one getter per column: a missing value reads null, and the
  // getters live on the prototype, so Object.keys, spread and for…in see no column (use rowToObject());
  // a plain object for a page whose columns the accessor class refuses (compact-rows.ts)
  raw: CompactRow,
  values: Record<string, ExtendedResultValue | ExtendedResultValue[]>
}

export const useLines = (displayMode: MaybeRefOrGetter<string>, pageSize: MaybeRefOrGetter<number>, selectedCols: MaybeRefOrGetter<string[]>, q: Ref<string>, sort: MaybeRefOrGetter<string | undefined>, extraParams: MaybeRefOrGetter<Record<string, string>>, indexedAt: MaybeRefOrGetter<string | undefined>, linesOwner?: MaybeRefOrGetter<string | undefined>) => {
  const { id, dataset, draft } = useDatasetStore()
  const { width: windowWidth } = useWindowSize()

  const display = useDisplay()
  const localeDayjs = useLocaleDayjs()

  const truncate = computed(() => {
    if (!toValue(selectedCols).length) return 200
    if (toValue(displayMode) === 'list') return 200
    const minTruncate = display.mdAndUp.value ? 50 : 40
    const maxTruncate = 200
    const estimatedTruncate = windowWidth.value / toValue(selectedCols).length / 8 // 8px is about a char's width
    const roundedTruncate = Math.round(estimatedTruncate / 20) * 20
    let truncate = Math.min(maxTruncate, Math.max(minTruncate, roundedTruncate))
    if (toValue(displayMode) === 'table-dense') truncate -= 10
    return truncate
  })
  const baseFetchUrl = computed(() => {
    if (!dataset.value?.schema) return null
    if (truncate.value === null) return null
    const query: Record<string, string | number | boolean | undefined> = {
      format: 'compact-json',
      draft,
      size: toValue(pageSize),
      truncate: truncate.value,
      q: q.value || undefined,
      sort: toValue(sort) || undefined,
      ...toValue(extraParams)
    }
    if (toValue(indexedAt)) query.indexedAt = toValue(indexedAt)
    else query.finalizedAt = dataset.value.finalizedAt
    // own-lines mode: read through own/{owner}/lines so a holder of manageOwnLines (and nothing more)
    // sees and edits only their own lines — the route filters on _owner server-side
    const owner = toValue(linesOwner)
    const path = owner ? `/datasets/${id}/own/${owner}/lines` : `/datasets/${id}/lines`
    return withQuery($apiPath + path, query)
  })

  const total = ref<number>()
  type LinesMeta = { totalMarginPct?: number, ignoredWords?: string[], hints?: string[] }
  const meta = ref<LinesMeta>()
  const next = ref<string>()
  const results = ref<ExtendedResult[]>([])

  // the page being read: a reset aborts it, and its end then clears the loading state while the
  // reset's page is still read, so a scroll could ask for that same page a second time
  let inFlight: AbortController | undefined
  const fetchResults = useAsyncAction(async (reset?: boolean) => {
    if (!next.value) return
    if (!reset && inFlight) return
    const controller = inFlight = new AbortController()
    try {
      await fetchPage(controller.signal, reset)
    } finally {
      if (inFlight === controller) inFlight = undefined
    }
  })

  const fetchPage = async (signal: AbortSignal, reset?: boolean) => {
    const extendedResults: ExtendedResult[] = []
    // one class per page, the row arrays are held as they are parsed: objects rebuilt from them
    // retained twice the memory of format=json objects, the arrays behind accessors less than them
    let buildRow: ((values: any[]) => CompactRow) | undefined
    const onRow = (row: any[]) => { extendedResults.push(prepareExtendedResult(buildRow!(row))) }
    // a failed page stops the infinite scroll, or a visible sentinel would retry it in a loop;
    // an aborted one was replaced by a reset, which already set next
    const data = await readLinesPage(next.value!, signal, head => { buildRow = pageRowBuilder(head.columns) }, onRow)
      .catch(err => { if (!signal.aborted) next.value = undefined; throw err })
    if (signal.aborted) return
    if (reset) results.value = extendedResults
    else results.value.push(...extendedResults)
    next.value = data.next
    if (data.total !== undefined) {
      total.value = data.total
      // assigned together with total (page 1 only) so navigating back to an exact query clears it
      meta.value = data.meta
    }
  }

  const prepareExtendedResult = (raw: CompactRow): ExtendedResult => {
    const extendedResult: ExtendedResult = {
      _id: raw._id,
      _thumbnail: raw._thumbnail ?? undefined,
      _geopoint: raw._geopoint ?? undefined,
      _highlight: raw._highlight ?? undefined,
      raw: markRaw(raw),
      values: markRaw({})
    }
    // TODO: preserve non property value ? like _thumbnail, etc.
    for (const property of dataset.value?.schema ?? []) {
      if (property.separator) {
        const values = raw[property.key]?.split(property.separator).map((v: string) => v.trim()) ?? []
        extendedResult.values[property.key] = values.map((v: string) => {
          const extendedValue = prepareExtendedResultValue(v, property, truncate.value, localeDayjs)
          if (property['x-refersTo'] === 'https://github.com/data-fair/lib/account') {
            extendedValue.avatar = accountAvatarUrl($sdUrl, v)
          }
          return extendedValue
        })
      } else {
        const extendedValue = prepareExtendedResultValue(raw[property.key], property, truncate.value, localeDayjs)
        if (property['x-refersTo'] === 'http://schema.org/DigitalDocument') {
          if (raw._attachment_url) {
            extendedValue.raw = raw._attachment_url
            const pathName = decodeURIComponent(new URL(raw._attachment_url).pathname.split('/').pop() ?? '')
            extendedValue.formatted = pathName ? truncateMiddle(pathName, truncate.value - 4, 4, '...') : raw._attachment_url
          } else if (raw[property.key]) {
            extendedValue.formatted = truncateMiddle(raw[property.key], truncate.value - 10, 10, '...')
          }
        }
        // the API skips truncating these concepts to keep the raw value usable, so truncate the display here
        if (untruncatedConcepts.has(property['x-refersTo'] as string) && typeof raw[property.key] === 'string') {
          extendedValue.formatted = truncateMiddle(raw[property.key], truncate.value - 10, 10, '...')
        }
        // an api key writes lines under an "apiKey:<id>" identity, which has no avatar
        if (property.key === '_updatedBy' && raw._updatedBy && !raw._updatedBy.startsWith('apiKey:')) {
          extendedValue.avatar = `${$sdUrl}/api/avatars/user/${raw._updatedBy}/avatar.png`
          extendedValue.avatarTitle = raw._updatedByName
        }
        if (property.key === '_owner') {
          extendedValue.avatar = accountAvatarUrl($sdUrl, raw._owner)
          if (extendedValue.avatar) extendedValue.avatarTitle = raw._ownerName
        }
        // no readable name exists for this concept, so the identifier stays the visible value
        if (property['x-refersTo'] === 'https://github.com/data-fair/lib/account') {
          extendedValue.avatar = accountAvatarUrl($sdUrl, raw[property.key])
        }

        extendedResult.values[property.key] = extendedValue
      }
    }
    return extendedResult
  }

  const reset = () => {
    if (!baseFetchUrl.value) return
    next.value = baseFetchUrl.value
    inFlight?.abort()
    fetchResults.execute(true)
  }
  watch(baseFetchUrl, reset, { immediate: true })

  return { baseFetchUrl, total, meta, next, results, fetchResults, truncate }
}

// one compact-json page of /lines, read whole; a non-2xx response throws an error shaped as $fetch's (status, text as data)
const readLinesPage = async (url: string, signal: AbortSignal, onHead: (head: CompactJsonEnvelope) => void, onRow: (row: any[]) => void) => {
  const res = await fetch(url, { signal })
  if (!res.ok || !res.body) {
    const text = await res.text()
    throw Object.assign(new Error(`${res.status} - ${text || res.statusText}`), { status: res.status, statusCode: res.status, data: text || res.statusText })
  }
  // a table page is used once complete: one pass on its text costs less than reading it as a stream.
  // A cut body (the server's error line then a cut connection) rejects res.text() and loses the text: it is
  // a truncated CompactJsonError like the ones the reader throws, without the server's details
  let text: string
  try {
    text = await res.text()
  } catch (err) {
    if (signal.aborted) throw err
    throw new CompactJsonError('compact-json: the response was cut', { truncated: true, cause: err })
  }
  return parseCompactJsonText(text, { onHead, onRow })
}

// FieldValue is kept as `any` because dataset field values come from dynamic API responses
// with heterogeneous types determined by the schema at runtime

const untruncatedConcepts = new Set(['https://schema.org/WebPage', 'http://schema.org/image', 'https://www.w3.org/2006/vcard/ns#email'])

const prepareExtendedResultValue = (value: any, property: SchemaProperty, truncate: number = 50, localeDayjs: ReturnType<typeof useLocaleDayjs>): ExtendedResultValue => {
  const displayDetail = shouldDisplayDetail(value, property, truncate)
  return {
    raw: value,
    formatted: formatValue(value, property, null, localeDayjs),
    displayDetail,
    // a value long enough to be truncated is no useful filter, and often too long for an
    // exact one (keyword fields ignore values over 200 characters): it offers its full value only
    filterable: !displayDetail && isFilterable(value, property)
  }
}

const shouldDisplayDetail = (value: any, property: SchemaProperty, truncate: number): boolean => {
  if (property['x-refersTo'] === 'http://schema.org/DigitalDocument') return false
  if (property['x-refersTo'] === 'https://schema.org/WebPage') return false
  if (!property.separator && value && (property['x-display'] === 'markdown' || property['x-refersTo'] === 'http://schema.org/description')) return true
  return property.type === 'string' && !property.separator && value && truncate < value.length
}

const isFilterable = (value: any, property: SchemaProperty): boolean => {
  if (property['x-capabilities'] && property['x-capabilities'].index === false) return false
  if (property['x-refersTo'] === 'https://purl.org/geojson/vocab#geometry') return false
  if (value === undefined || value === null || value === '') return false
  if (typeof value === 'string' && (value.length > 200 || value.startsWith('{'))) return false
  return true
}

export const formatValue = (value: any, property: SchemaProperty, truncate: number | null = 50, localeDayjs: ReturnType<typeof useLocaleDayjs>): string => {
  if (value === undefined || value === null) return ''
  if (property['x-labels'] && property['x-labels']['' + value]) return property['x-labels']['' + value] as string
  if (property.format === 'date-time') {
    // show the date-time in its own stored timezone, not the viewer's browser timezone
    // (see format-date-logic.ts and docs/architecture/date-management.md)
    return dateTimeInOwnTimeZone(localeDayjs.dayjs, value).format('lll')
  }
  if (property.format === 'date') {
    return localeDayjs.dayjs(value).format('L')
  }
  if (property.type === 'boolean') {
    if (typeof value === 'string') return value === 'true' ? 'oui' : 'non'
    return value ? 'oui' : 'non'
  }
  if (property.type === 'number' || property.type === 'integer') {
    // a number can come as a string, from the URL of a filter
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
    return typeof n === 'number' && Number.isFinite(n) ? formatNumber(n, localeDayjs.locale) : value + ''
  }
  if (truncate) return truncateMiddle(value + '', truncate, 0, '...')
  return value
}

export default useLines

import { marked } from 'marked'
import { prepareThumbnailUrl } from '../misc/utils/thumbnails.ts'

export const clean = (publicUrl: string, baseApp: any, thumbnail?: string, html = false) => {
  baseApp.title = baseApp.title || baseApp.meta.title
  baseApp.applicationName = baseApp.applicationName || baseApp.meta['application-name']
  baseApp.version = baseApp.version || baseApp.meta.version || baseApp.url.split('/').slice(-2, -1).pop()
  baseApp.description = baseApp.description || baseApp.meta.description || ''
  if (html) baseApp.description = marked.parse(baseApp.description)
  baseApp.image = baseApp.image || baseApp.url + 'thumbnail.png'
  baseApp.thumbnail = prepareThumbnailUrl(publicUrl + '/api/v1/base-applications/' + encodeURIComponent(baseApp.id) + '/thumbnail', thumbnail)
  return baseApp
}

/**
 * The copy of a base application stored on the applications using it (baseApp, baseAppDraft): what a
 * reader of the application needs without fetching the base application, kept in sync by syncBaseApp.
 * The descriptive fields fall back on the page's meta as clean does.
 */
export const baseAppReference = (baseApp: any) => {
  const reference: Record<string, unknown> = { id: baseApp.id, url: baseApp.url, meta: baseApp.meta, datasetsFilters: baseApp.datasetsFilters }
  const title = baseApp.title || baseApp.meta?.title
  const applicationName = baseApp.applicationName || baseApp.meta?.['application-name']
  const version = baseApp.version || baseApp.meta?.version || baseApp.url?.split('/').slice(-2, -1).pop()
  const description = baseApp.description || baseApp.meta?.description
  if (title) reference.title = title
  if (applicationName) reference.applicationName = applicationName
  if (version) reference.version = version
  if (description) reference.description = description
  if (baseApp.deprecated) reference.deprecated = true
  return reference
}

type Translate = (key: string, params?: Record<string, string>) => string

/**
 * The requirements of one dataset slot of a base application (one entry of its datasetsFilters), as
 * phrases. With `available` (what the account's datasets offer), the ones already met are left out.
 */
export const slotRequirements = (filter: any, __: Translate, conceptTitle: (concept: string) => string, available?: { bbox: boolean, concepts: string[], types: string[] }): string[] => {
  const requirements: string[] = []
  if (filter.bbox && !available?.bbox) requirements.push(__('appRequire.geoData'))
  const concepts: string[] = filter.concepts ?? []
  if (concepts.length && !concepts.some(concept => available?.concepts.includes(concept))) {
    if (concepts.length === 1) requirements.push(__('appRequire.aConcept', { concept: conceptTitle(concepts[0]) }))
    else requirements.push(__('appRequire.oneOfConcepts', { concepts: concepts.map(conceptTitle).join(__('appRequire.orJoin')) }))
  }
  const types: string[] = filter['field-type'] ?? []
  if (types.length && !available?.types.some(type => types.includes(type))) {
    if (types.length === 1) requirements.push(__('appRequire.aType', { type: types[0] }))
    else requirements.push(__('appRequire.oneOfTypes', { types: types.join(__('appRequire.orJoin')) }))
  }
  return requirements
}

/**
 * One sentence saying what datasets a base application's configuration asks for, from its datasetsFilters
 * (one entry per dataset slot), for a reader choosing a base application before any dataset is picked.
 * Several slots are counted and numbered, so two datasets do not read like one with two constraints.
 */
export const datasetsNeeds = (datasetsFilters: any[] | undefined, __: Translate, conceptTitle: (concept: string) => string): string => {
  if (!datasetsFilters?.length) return __('appRequire.noDataset')
  const slots = datasetsFilters.map(filter => {
    const requirements = slotRequirements(filter, __, conceptTitle)
    return requirements.length ? __('appRequire.aDatasetWith', { requirements: requirements.join(__('appRequire.requiresJoin')) }) : __('appRequire.aDataset')
  })
  if (slots.length === 1) return `${__('appRequire.requires')}${slots[0]}.`
  return `${__('appRequire.requires')}${__('appRequire.nDatasets', { count: String(slots.length) })}${slots.map((slot, i) => `${i + 1}) ${slot}`).join(__('appRequire.slotsJoin'))}.`
}

export const prepareQuery = (query: URLSearchParams) => {
  return [...query.entries()]
    .filter(entry => !['skip', 'size', 'q', 'status', '{context.datasetFilter}', 'owner'].includes(entry[0]) && !entry[0].startsWith('${'))
    .reduce((a, entry) => { a[entry[0]] = entry[1].split(','); return a }, ({} as Record<string, string[]>))
}

export const getFragmentFetchUrl = (fragment: any): string | null => {
  if (!fragment) return null
  if (fragment['x-fromUrl']) return fragment['x-fromUrl']
  if (fragment.layout?.getItems?.url) {
    if (typeof fragment.layout.getItems.url === 'string') return fragment.layout.getItems.url
    return fragment.layout.getItems.url.expr
  }
  return null
}

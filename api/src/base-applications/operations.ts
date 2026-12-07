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
 * One sentence saying what datasets a base application's configuration asks for, from its datasetsFilters
 * (one entry per dataset slot): for a reader choosing a base application, before any dataset is picked.
 */
export const datasetsNeeds = (datasetsFilters: any[] | undefined, __: (key: string, params?: Record<string, string>) => string, conceptTitle: (concept: string) => string): string => {
  if (!datasetsFilters?.length) return __('appRequire.noDataset')
  const slots = datasetsFilters.map(filter => {
    const requirements: string[] = []
    if (filter.bbox) requirements.push(__('appRequire.geoData'))
    const concepts: string[] = filter.concepts ?? []
    if (concepts.length === 1) requirements.push(__('appRequire.aConcept', { concept: conceptTitle(concepts[0]) }))
    else if (concepts.length > 1) requirements.push(__('appRequire.oneOfConcepts', { concepts: concepts.map(conceptTitle).join(__('appRequire.orJoin')) }))
    const types: string[] = filter['field-type'] ?? []
    if (types.length === 1) requirements.push(__('appRequire.aType', { type: types[0] }))
    else if (types.length > 1) requirements.push(__('appRequire.oneOfTypes', { types: types.join(__('appRequire.orJoin')) }))
    return requirements.length ? requirements.join(__('appRequire.requiresJoin')) : __('appRequire.aDataset')
  })
  return `${__('appRequire.requires')}${slots.join(__('appRequire.requiresJoin'))}.`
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

import config from '#config'
import mongo from '#mongo'
import axios from '../misc/utils/axios.ts'
import i18n from 'i18n'
import * as parse5 from 'parse5'
import slug from 'slugify'
import log from '@data-fair/lib-node/log.js'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { clean, prepareQuery, getFragmentFetchUrl, baseAppReference } from './operations.ts'
import { resolveLocalRefs } from '../misc/utils/json-refs.ts'
import { compare as compareVersions, validate as validateVersion } from 'compare-versions'
import { i18nHttpError } from '../misc/utils/i18n-errors.ts'
import { completeConfigSchema, resolveConfigSchemaContext, applicationConfigContext } from '@data-fair/data-fair-shared/application-config-schema.ts'
import type { Application, BaseApp } from '#types'

// Meta field names that may appear multiple times with a lang attribute.
// For these we pick the variant matching the requester's locale, with fallback.
const langAwareMetaNames = ['description', 'keywords']

// Extract a flat meta map from an application's index.html, respecting
// `lang` attributes on <title> and lang-aware meta tags.
// Selection order for lang-aware tags:
//   1. tag with lang === locale
//   2. tag with lang === defaultLocale
//   3. first tag (with or without lang)
function extractHeadMeta (html: string, locale: string, defaultLocale: string): Record<string, string> {
  const meta: Record<string, string> = {}
  const doc = parse5.parse(html) as any
  const htmlNode = doc.childNodes?.find((c: any) => c.tagName === 'html')
  const head = htmlNode?.childNodes?.find((c: any) => c.tagName === 'head')
  if (!head) return meta

  const attr = (node: any, name: string): string | undefined =>
    node.attrs?.find((a: any) => a.name === name)?.value

  const titles: { lang?: string, text: string }[] = []
  const metasByName = new Map<string, { lang?: string, content?: string }[]>()

  for (const node of head.childNodes as any[]) {
    if (node.tagName === 'title') {
      const text = node.childNodes?.find((c: any) => c.nodeName === '#text')?.value ?? ''
      titles.push({ lang: attr(node, 'lang'), text })
    } else if (node.tagName === 'meta') {
      const name = attr(node, 'name')
      if (!name) continue
      if (!metasByName.has(name)) metasByName.set(name, [])
      metasByName.get(name)!.push({ lang: attr(node, 'lang'), content: attr(node, 'content') })
    }
  }

  const pick = <T extends { lang?: string }>(items: T[]): T | undefined =>
    items.find(i => i.lang === locale) ??
    items.find(i => i.lang === defaultLocale) ??
    items[0]

  const pickedTitle = pick(titles)
  if (pickedTitle) meta.title = pickedTitle.text

  for (const [name, tags] of metasByName) {
    const picked = langAwareMetaNames.includes(name) ? pick(tags) : tags[0]
    if (picked?.content != null) meta[name] = picked.content
  }

  return meta
}

// Fill the collection using the default base applications from config
// and cleanup non-public apps that are not used anywhere
export const init = async () => {
  await removeDeprecated()
  await Promise.all(config.applications.map(app => failSafeInitBaseApp(app)))
}

// Auto removal of deprecated apps used in 0 configs
async function removeDeprecated () {
  const baseApps = await mongo.baseApplications.find({ deprecated: true }).limit(10000).toArray()
  for (const baseApp of baseApps) {
    const nbApps = await mongo.applications.countDocuments({ url: baseApp.url })
    if (nbApps === 0) await mongo.baseApplications.deleteOne({ id: baseApp.id })
  }
}

async function failSafeInitBaseApp (app) {
  try {
    // refreshed from its page at startup: the copies stored on its applications follow
    await syncBaseApp(await initBaseApp(app))
  } catch (err) {
    log.error('failed to initialize a base application', { code: 'app-init', err })
  }
}

// Attempts to init an application's description from a URL.
// `locale` is the locale of the admin triggering the import — used to pick
// the right variant when the app declares multiple <title>/<meta> tags with
// a `lang` attribute. Falls back to the API's default locale when absent.
export async function initBaseApp (app, locale?: string) {
  if (app.url[app.url.length - 1] !== '/') app.url += '/'
  const defaultLocale = config.i18n.defaultLocale
  const effectiveLocale = locale || defaultLocale
  let html: string
  try {
    html = (await axios.get(app.url + 'index.html')).data
  } catch (err) {
    throw httpError(400, i18n.__({ phrase: 'errors.noAppAtUrl', locale: effectiveLocale }, { url: app.url }))
  }
  const meta = extractHeadMeta(html, effectiveLocale, defaultLocale)
  const patch: Partial<BaseApp> = {
    meta,
    id: slug(app.url, { lower: true }),
    updatedAt: new Date().toISOString(),
    ...app
  }

  try {
    const res = (await axios.get(app.url + 'config-schema.json'))
    if (typeof res.data !== 'object') throw new Error('Invalid json')
    const configSchema: any = resolveLocalRefs(res.data)

    patch.hasConfigSchema = true

    // Read the config schema to deduce filters on datasets
    const datasetsDefinition = (configSchema.properties && configSchema.properties.datasets) || (configSchema.allOf && configSchema.allOf[0].properties && configSchema.allOf[0].properties.datasets)
    let datasetsFetches: { fromUrl: string, properties: Record<string, any> }[] = []
    if (datasetsDefinition) {
      if (datasetsDefinition.items && getFragmentFetchUrl(datasetsDefinition)) datasetsFetches = [{ fromUrl: getFragmentFetchUrl(datasetsDefinition), properties: datasetsDefinition.items.properties }]
      if (getFragmentFetchUrl(datasetsDefinition.items)) datasetsFetches = [{ fromUrl: getFragmentFetchUrl(datasetsDefinition.items), properties: datasetsDefinition.items.properties }]
      if (Array.isArray(datasetsDefinition.items)) datasetsFetches = datasetsDefinition.items.filter(item => getFragmentFetchUrl(item)).map(item => ({ fromUrl: getFragmentFetchUrl(item), properties: item.properties }))
    }
    const datasetsFilters: any[] = []
    for (const datasetFetch of datasetsFetches) {
      const info = prepareQuery(new URL(datasetFetch.fromUrl, config.publicUrl).searchParams) as Record<string, any>
      info.fromUrl = datasetFetch.fromUrl
      if (datasetFetch.properties) info.properties = datasetFetch.properties
      datasetsFilters.push(info)
    }
    patch.datasetsFilters = datasetsFilters
  } catch (err) {
    patch.hasConfigSchema = false
    log.error('failed to build the configuration schema of a base application', { code: 'app-config-schema', err })
  }

  if (!patch.hasConfigSchema && !(patch.meta && patch.meta['application-name'])) {
    throw httpError(400, i18n.__({ phrase: 'errors.noAppAtUrl', locale: effectiveLocale }, { url: app.url }))
  }

  patch.datasetsFilters = patch.datasetsFilters || []

  const storedBaseApp = await mongo.baseApplications
    .findOneAndUpdate({ id: patch.id }, { $set: patch }, { upsert: true, returnDocument: 'after' })
  clean(config.publicUrl, storedBaseApp)
  return storedBaseApp as BaseApp
}

/**
 * The configuration schema of an application, as its configuration form sees it: the base application's
 * schema completed like the back-office form does, with the form's context resolved for the application
 * (pickers filtered on its owner and family, fetch URLs absolute on publicUrl). Never cached: the schema
 * of a base application changes with its deployments. 502 when the base application does not serve it.
 */
export async function readApplicationConfigSchema (application: Pick<Application, 'id' | 'url' | 'owner' | 'partOf' | 'attachments'>, publicUrl: string) {
  const url = application.url.endsWith('/') ? application.url : application.url + '/'
  let schema: any
  try {
    // an uncached read, anonymous on a public application: bound what one request may cost
    schema = (await axios.get(url + 'config-schema.json', { timeout: 10000, maxContentLength: 2 * 1024 * 1024 })).data
  } catch (err: any) {
    throw i18nHttpError(502, 'errors.baseAppConfigSchemaUnavailable', { url, reason: err.status ? `HTTP ${err.status}` : (err.message ?? String(err)) })
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw i18nHttpError(502, 'errors.baseAppConfigSchemaUnavailable', { url, reason: 'not a JSON object' })
  }
  return resolveConfigSchemaContext(completeConfigSchema(schema), { ...applicationConfigContext(application), publicUrl })
}

/**
 * The newer version of a base application that an owner may move to, as the back-office offers it:
 * same application name, not deprecated, public or reserved to the owner, the greatest semver strictly
 * greater than the current one. Nothing for a version that is not semver (master, a branch).
 */
export async function findUpgrade (baseApp: { url: string, applicationName?: string, version?: string }, owner: { type: string, id: string }): Promise<{ url: string, version: string, title?: string } | undefined> {
  const { applicationName, version } = baseApp
  if (!applicationName || !version || !validateVersion(version)) return
  const candidates = await mongo.baseApplications.find({
    $and: [
      { $or: [{ applicationName }, { 'meta.application-name': applicationName }] },
      { deprecated: { $ne: true } },
      { url: { $ne: baseApp.url } },
      { $or: [{ public: true }, { privateAccess: { $elemMatch: { type: owner.type, id: owner.id } } }] }
    ]
  }, { projection: { id: 1, url: 1, meta: 1, title: 1, applicationName: 1, version: 1, datasetsFilters: 1 } }).toArray()
  let best: { url: string, version: string, title?: string } | undefined
  for (const candidate of candidates) {
    const reference = baseAppReference(candidate) as { url: string, version?: string, title?: string }
    if (!reference.version || !validateVersion(reference.version)) continue
    if (!compareVersions(reference.version, best?.version ?? version, '>')) continue
    best = { url: reference.url, version: reference.version, ...(reference.title ? { title: reference.title } : {}) }
  }
  return best
}

/**
 * The urls of the base applications to move away from, for an account (undefined: anonymous): the
 * deprecated ones, and those with a newer version the account may use (findUpgrade's rule).
 */
export async function outdatedBaseAppUrls (account?: { type: string, id: string }): Promise<string[]> {
  const all = await mongo.baseApplications.find({}, { projection: { id: 1, url: 1, meta: 1, title: 1, applicationName: 1, version: 1, deprecated: 1, public: 1, privateAccess: 1 } }).toArray()
  const usable = (b: any) => !b.deprecated && (b.public || (account && (b.privateAccess ?? []).some((p: any) => p.type === account.type && p.id === account.id)))
  const latest = new Map<string, string>()
  for (const b of all) {
    const { applicationName, version } = baseAppReference(b) as { applicationName?: string, version?: string }
    if (!applicationName || !version || !validateVersion(version) || !usable(b)) continue
    const current = latest.get(applicationName)
    if (!current || compareVersions(version, current, '>')) latest.set(applicationName, version)
  }
  const urls: string[] = []
  for (const b of all) {
    if (b.deprecated) { urls.push(b.url); continue }
    const { applicationName, version } = baseAppReference(b) as { applicationName?: string, version?: string }
    if (!applicationName || !version || !validateVersion(version)) continue
    const newest = latest.get(applicationName)
    if (newest && compareVersions(newest, version, '>')) urls.push(b.url)
  }
  return urls
}

export async function syncBaseApp (baseApp: BaseApp) {
  const reference = baseAppReference(baseApp)
  await mongo.applications.updateMany({ url: baseApp.url }, { $set: { baseApp: reference } })
  await mongo.applications.updateMany({ urlDraft: baseApp.url }, { $set: { baseAppDraft: reference } })
}

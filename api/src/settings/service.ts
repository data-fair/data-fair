import crypto from 'crypto'
import nanoid from '../misc/utils/nanoid.ts'
import slug from 'slugify'
import dayjs from 'dayjs'
import equal from 'fast-deep-equal'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { i18nHttpError } from '../misc/utils/i18n-errors.ts'
import type { DatasetsMetadataOptions, Settings } from '#types/settings/index.js'
import type { DepartmentSettings } from '#types/department-settings/index.js'
import * as topicsUtils from '../misc/utils/topics.ts'
import config from '#config'
import mongo from '#mongo'
import standardLicenses from '../../contract/licenses.js'
import debugLib from 'debug'
import type { AccountKeys, SessionStateAuthenticated } from '@data-fair/lib-express'
import log from '@data-fair/lib-node/log.js'
import { ownerLogFields } from '../misc/utils/log-fields.ts'
import clone from '@data-fair/lib-utils/clone.js'
import { clearApiKeysCache } from '../misc/utils/api-key.ts'
import { markStale } from '../misc/utils/text-search/mark-stale.ts'
import { scoreInputs } from '#types/metadata-completeness.ts'
import * as notifications from '../misc/utils/notifications.ts'
import { getProjection } from '../projections/registry.ts'
import { validateSettings, cleanSettings, fillSettings, cleanDatasetsMetadata, trimSettings, isMainSettings, isDepartmentSettings, rootSettingsFilter, matchAgentChatAudience, type SettingsParams } from './operations.ts'
import { stampHistorizeMany } from '../integrity/outbox.ts'
import { notShelved } from '../bin/operations.ts'

const debugPublicationSites = debugLib('publication-sites')

/** The scopes of an api key, in the body of its notifications. */
const apiKeyScopesParam = (scopes: string[]) => {
  const text = scopes.length
    ? notifications.localizedParam('notifications.settings.scopes', { scopes: scopes.join(', ') })
    : notifications.localizedParam('notifications.settings.no-scope')
  return { en: { scopes: text.en }, fr: { scopes: text.fr } }
}

export type SettingsWriteContext = SettingsParams & {
  sessionState: SessionStateAuthenticated
  host: string
}

export const getSettings = async (params: SettingsParams) => {
  const { ownerFilter } = params
  const settings = mongo.settings
  const result = await settings
    .findOne(ownerFilter, { projection: { _id: 0, id: 0, type: 0 } })
  return result ? cleanSettings(result) : {}
}

type FreeVirtualDatasets = NonNullable<Settings['freeVirtualDatasets']>

// the comparable part of a grant: the names are synced from the directory
const grantKey = (grant: FreeVirtualDatasets[number]) => JSON.stringify([!!grant.all, (grant.datasets ?? []).map(d => d.id).sort()])
const grantsByOrg = (grants: FreeVirtualDatasets | undefined) => new Map((grants ?? []).map(g => [g.id, grantKey(g)]))

// the organizations whose grant was added, removed or changed
const changedGrantees = (before: FreeVirtualDatasets | undefined, after: FreeVirtualDatasets | undefined) => {
  const beforeMap = grantsByOrg(before)
  const afterMap = grantsByOrg(after)
  return [...new Set([...beforeMap.keys(), ...afterMap.keys()])].filter(id => beforeMap.get(id) !== afterMap.get(id))
}

const writeSettings = async (ctx: SettingsWriteContext, existingSettings: Settings | DepartmentSettings | null, settings: any) => {
  const { owner, ownerFilter } = ctx
  const user = ctx.sessionState.user

  // free use of the data by other organizations is a commercial term: superadmin only.
  // Left out of the body of another user (the settings page sends it in superadmin mode only), it keeps its stored value
  const previousGrants = existingSettings && isMainSettings(existingSettings) ? existingSettings.freeVirtualDatasets : undefined
  if (!user.adminMode && !ctx.department) {
    if (settings.freeVirtualDatasets === undefined) {
      if (previousGrants) settings.freeVirtualDatasets = previousGrants
    } else if (changedGrantees(previousGrants, settings.freeVirtualDatasets).length) {
      throw i18nHttpError(403, 'errors.masterData.superadminOnly', { property: 'freeVirtualDatasets' })
    }
  }
  fillSettings(owner, user, settings)
  trimSettings(settings)
  validateSettings(settings)

  settings.apiKeys = settings.apiKeys ?? []
  const existingApiKeys = existingSettings?.apiKeys ?? []

  // a duplicate would survive the removal of its twin
  const apiKeyIds = settings.apiKeys.map((k: any) => k.id).filter(Boolean)
  if (new Set(apiKeyIds).size !== apiKeyIds.length) throw httpError(400, 'duplicate API key id')

  // a copy of the api keys where the clearKey is returned for the user that created a new key
  const returnedApiKeys = settings.apiKeys?.map(apiKey => ({ ...apiKey })) || []

  for (let i = 0; i < settings.apiKeys.length; i++) {
    const apiKey = settings.apiKeys[i]

    // extra safety on top of the creation and immutability checks below; an unchanged existing key can be re-sent
    if (apiKey.adminMode && !user.isAdmin && !(apiKey.id && existingApiKeys.some(k => k.id === apiKey.id))) {
      log.alert('a non-admin user attempted to manage settings that include an adminMode api key', { code: 'df.apikeys.manageadmin', ...ownerLogFields(owner) })
      throw httpError(403, 'Only superadmin can manage api keys with adminMode=true')
    }

    if (apiKey.key) {
      log.alert('a user attempted to write an api key internal secret', { code: 'df.apikeys.writesecret', ...ownerLogFields(owner) })
      throw httpError(403, 'Attempt to write an api key secret')
    }

    if (apiKey.notifiedJ3At !== undefined || apiKey.notifiedJAt !== undefined) {
      log.alert('a user attempted to write an api key internal notification flag', { code: 'df.apikeys.writeflag', ...ownerLogFields(owner) })
      throw httpError(400, 'API key notification flags are internal and not user-writable')
    }

    if (!apiKey.id) {
      // creating a new key

      const returnedApiKey = returnedApiKeys[i]
      if (apiKey.adminMode && !user.adminMode) {
        log.alert('a user attempted to create an adminMode api key', { code: 'df.apikeys.createadmin', ...ownerLogFields(owner) })
        throw httpError(403, 'Only superadmin can create api keys with adminMode=true')
      }
      if (apiKey.email) {
        log.alert('a user attempted to define the email address of an api key', { code: 'df.apikeys.setemail', ...ownerLogFields(owner) })
        throw httpError(403, 'API key email is readonly')
      }
      if (apiKey.expireAt && apiKey.expireAt > dayjs().add(config.apiKeysMaxDuration + 1, 'day').format('YYYY-MM-DD')) {
        throw httpError(400, 'API key expiration is too far in the future')
      }
      returnedApiKey.id = apiKey.id = nanoid()

      const clearKeyParts = [owner.type.slice(0, 1), owner.id]
      if (owner.department) clearKeyParts.push(owner.department)
      clearKeyParts.push(nanoid())
      returnedApiKey.clearKey = Buffer.from(clearKeyParts.join(':')).toString('base64url')
      const hash = crypto.createHash('sha512')
      hash.update(returnedApiKey.clearKey)
      returnedApiKey.key = apiKey.key = hash.digest('hex')

      if (settings.type === 'user' && apiKey.scopes.length) {
        returnedApiKey.email = apiKey.email = (settings as Settings).email
      } else {
        returnedApiKey.email = apiKey.email = `${slug.default(apiKey.title, { lower: true, strict: true })}-${apiKey.id}@api-key.${ctx.host}`
      }

      log.info(`a user created an api key ${apiKey.title} (${apiKey.id}), scopes=${apiKey.scopes.join(', ')}`, { code: 'df.apikeys.create', ...ownerLogFields(owner) })
      await notifications.send({
        ...notifications.eventTexts('settings.api-key-created', { title: apiKey.title, full: `${apiKey.title} (${apiKey.id})` }, {}, apiKeyScopesParam(apiKey.scopes)),
        topic: {
          key: 'data-fair:settings:api-key-created'
        },
        sender: owner
      }, ctx.sessionState)
    } else {
      // re-sending an existing key

      const existingApiKey = existingApiKeys.find(k => k.id === apiKey.id)
      if (!existingApiKey) {
        log.alert('a user tried to create an api key with id', { code: 'df.apikeys.setid', ...ownerLogFields(owner) })
        throw httpError(400, 'API key cannot be created with an id')
      }
      // should be covered by next general immutability check, but double check to be sure
      if (apiKey.adminMode && !existingApiKey.adminMode && !user.adminMode) {
        log.alert('a user attempted to mutate an api key and make it admin', { code: 'df.apikeys.setadmin', ...ownerLogFields(owner) })
        throw httpError(403, 'Only superadmin can delete api keys with adminMode=true')
      }
      if (existingApiKey.key) {
        apiKey.key = existingApiKey.key
      } else {
        log.warn(`an API key ${apiKey.id} seems to be missing its internal secret`, { code: 'df.apikeys.missingKey', ...ownerLogFields(owner) })
      }
      // notifiedJ3At / notifiedJAt are internal flags set by the expiration worker; they are
      // stripped from API responses and never sent back by the user, so exclude them from the
      // immutability comparison (otherwise any key the worker has notified becomes un-resavable).
      const { notifiedJ3At: _nj3, notifiedJAt: _nj, ...comparableExistingApiKey } = existingApiKey as any
      if (!equal(comparableExistingApiKey, apiKey)) {
        log.alert(`a user tried to mutate an existing api key ${existingApiKey.title} (${existingApiKey.id})`, { code: 'df.apikeys.mutate', ...ownerLogFields(owner) })
        throw httpError(400, 'existing API keys are immutable')
      }
    }
  }

  // deleting an api key
  for (const existingApiKey of existingApiKeys) {
    if (!settings.apiKeys.some(k => k.id === existingApiKey.id)) {
      if (existingApiKey.adminMode && !user.adminMode) {
        log.alert('a user attempted to delete an admin api key', { code: 'df.apikeys.deleteadmin', ...ownerLogFields(owner) })
        throw httpError(403, 'Only superadmin can delete api keys with adminMode=true')
      }
      await notifications.send({
        ...notifications.eventTexts('settings.api-key-deleted', { title: existingApiKey.title, full: `${existingApiKey.title} (${existingApiKey.id})` }, {}, apiKeyScopesParam(existingApiKey.scopes)),
        topic: {
          key: 'data-fair:settings:api-key-deleted'
        },
        sender: owner
      }, ctx.sessionState)
    }
  }

  if (isMainSettings(settings) && settings.privateVocabulary) {
    for (const concept of settings.privateVocabulary) {
      if (!concept.id) concept.id = slug.default(concept.title, { lower: true, strict: true })
      if (!concept.identifiers || !concept.identifiers.length) concept.identifiers = [concept.id]
    }
  }

  if (isMainSettings(settings) && settings.topics) {
    const seenIds = new Map<string, string>()
    for (const topic of settings.topics) {
      if (!topic.id) topic.id = nanoid()
      const existing = seenIds.get(topic.id)
      if (existing) throw i18nHttpError(400, 'errors.settings.duplicateTopicId', { first: existing, second: String(topic.title) })
      seenIds.set(topic.id, topic.title)
    }
  }

  if (isMainSettings(settings) && settings.projections) {
    // the selection only shapes the editor, but it must name codes of the registry when written
    for (const code of settings.projections) {
      if (!getProjection(code)) throw httpError(400, `The projection ${code} is not in the EPSG registry.`)
    }
  }

  if (isMainSettings(settings) && settings.licenses) {
    // the href identifies a license, on datasets as in the license picker
    const seenHrefs = new Map<string, string>(standardLicenses.map(l => [l.href, l.title]))
    for (const license of settings.licenses) {
      const existing = seenHrefs.get(license.href)
      if (existing) throw i18nHttpError(400, 'errors.settings.duplicateLicenseHref', { first: existing, second: license.title })
      seenHrefs.set(license.href, license.title)
    }
  }

  if (isMainSettings(settings) && settings.datasetsMetadata) {
    cleanDatasetsMetadata(settings.datasetsMetadata)
    // category keys are tab values on the dataset page, next to the fixed tabs
    const seenKeys = new Map<string, string>()
    for (const group of settings.datasetsMetadata.groups ?? []) {
      if (['informations', 'coverage', 'attachments'].includes(group.key!)) throw i18nHttpError(400, 'errors.settings.reservedGroupKey', { title: String(group.title) })
      const existing = seenKeys.get(group.key!)
      if (existing) throw i18nHttpError(400, 'errors.settings.duplicateGroupKey', { first: existing, second: String(group.title) })
      seenKeys.set(group.key!, group.title)
    }
  }

  const oldSettings = (await mongo.settings.findOneAndReplace(ownerFilter, settings, { upsert: true }))

  // api key creation/revocation must apply immediately on this node
  clearApiKeysCache()

  if (oldSettings && isMainSettings(oldSettings) && isMainSettings(settings) && settings.topics) {
    await topicsUtils.updateTopics(owner, oldSettings.topics || [], settings.topics)
  }

  if (oldSettings && isMainSettings(oldSettings) && isMainSettings(settings) && settings.licenses) {
    await updateLicenses(owner, oldSettings.licenses || [], settings.licenses)
  }

  if (oldSettings && isMainSettings(oldSettings) && isMainSettings(settings) && settings.datasetsMetadata) {
    await updateDatasetsMetadata(owner, oldSettings.datasetsMetadata || {}, settings.datasetsMetadata)
  }

  if (isMainSettings(settings)) {
    const oldDatasetsMetadata = oldSettings && isMainSettings(oldSettings) ? oldSettings.datasetsMetadata : undefined
    // the worker rescores the owner's datasets, as it reindexes them after a topic rename; fragments have no score
    if (!equal(scoreInputs(oldDatasetsMetadata), scoreInputs(settings.datasetsMetadata))) {
      await markStale(mongo.datasets, { 'owner.type': owner.type, 'owner.id': owner.id, partOf: { $exists: false } })
    }
  }

  if (isMainSettings(settings)) {
    // a grant decides what the receiver's virtual datasets are billed: re-finalize them, finalization
    // recomputes their storage and cascades to their parents
    const grantees = changedGrantees(previousGrants, settings.freeVirtualDatasets)
    if (grantees.length) {
      await mongo.datasets.updateMany(
        { isVirtual: true, 'owner.type': 'organization', 'owner.id': { $in: grantees }, ...notShelved },
        { $set: { status: 'indexed' } }
      )
    }
  }

  // disabling the bin purges what it holds. Fire and forget: the hourly cron is the safety net
  if (oldSettings && isMainSettings(oldSettings) && isMainSettings(settings) && oldSettings.bin?.active && !settings.bin?.active) {
    import('../bin/service.ts')
      .then(({ purgeOwner }) => purgeOwner({ type: owner.type, id: owner.id }))
      .catch(err => log.error('bin purge on disabling failed', { code: 'bin-purge-disable', err }))
  }

  return cleanSettings({ ...settings, apiKeys: returnedApiKeys })
}

// a removed license stays on datasets: the API accepts any license there
const updateLicenses = async (owner: AccountKeys, oldLicenses: NonNullable<Settings['licenses']>, newLicenses: NonNullable<Settings['licenses']>) => {
  for (const license of newLicenses) {
    const oldLicense = oldLicenses.find(l => l.href === license.href)
    if (!oldLicense || oldLicense.title === license.title) continue
    for (const path of ['license', 'draft.license']) {
      await mongo.datasets.updateMany(
        { 'owner.type': owner.type, 'owner.id': owner.id, [`${path}.href`]: license.href },
        { $set: { [`${path}.title`]: license.title } })
    }
  }
}

const updateDatasetsMetadata = async (owner: AccountKeys, oldDatasetsMetadata: DatasetsMetadataOptions, newDatasetsMetadata: DatasetsMetadataOptions) => {
  if (equal(oldDatasetsMetadata, newDatasetsMetadata)) return
  for (const oldMeta of oldDatasetsMetadata.custom ?? []) {
    // clean up the metadata off datasets when its definition was removed, or its values changed shape
    const newMeta = newDatasetsMetadata.custom?.find(nc => nc.key === oldMeta.key)
    if (!newMeta || (newMeta.type ?? 'string') !== (oldMeta.type ?? 'string') || !!newMeta.multiple !== !!oldMeta.multiple) {
      const customMetadataFilter = { 'owner.type': owner.type, 'owner.id': owner.id, [`customMetadata.${oldMeta.key}`]: { $exists: true } }
      // stamp BEFORE the $unset: the unset removes the very key this filter's $exists checks,
      // so stamping after would match nothing (over-stamping here is harmless, the relay dedupes)
      await stampHistorizeMany(customMetadataFilter)
      await mongo.datasets.updateMany(customMetadataFilter, { $unset: { [`customMetadata.${oldMeta.key}`]: 1 } })
      await mongo.datasets.updateMany(
        { 'owner.type': owner.type, 'owner.id': owner.id, [`draft.customMetadata.${oldMeta.key}`]: { $exists: true } },
        { $unset: { [`draft.customMetadata.${oldMeta.key}`]: 1 } })
    } else if (newMeta.enum?.length && !equal(newMeta.enum, oldMeta.enum)) {
      // values no longer in the list are removed, a list left empty goes with them
      for (const path of [`customMetadata.${oldMeta.key}`, `draft.customMetadata.${oldMeta.key}`]) {
        const ownerFilter = { 'owner.type': owner.type, 'owner.id': owner.id }
        const staleFilter = { ...ownerFilter, [path]: newMeta.multiple ? { $elemMatch: { $nin: newMeta.enum } } : { $exists: true, $nin: newMeta.enum } }
        const updatedAt = { [path.startsWith('draft.') ? 'draft.updatedAt' : 'updatedAt']: new Date().toISOString() }
        // stamp BEFORE the write, as for the removal above
        if (!path.startsWith('draft.')) await stampHistorizeMany(staleFilter)
        if (newMeta.multiple) {
          const kept = { $filter: { input: '$' + path, cond: { $in: ['$$this', newMeta.enum] } } }
          await mongo.datasets.updateMany(staleFilter, [{ $set: { [path]: { $cond: [{ $eq: [{ $size: kept }, 0] }, '$$REMOVE', kept] }, ...updatedAt } }])
        } else {
          await mongo.datasets.updateMany(staleFilter, { $unset: { [path]: 1 }, $set: updatedAt })
        }
      }
    }
  }
}

export const updateSettings = async (ctx: SettingsWriteContext, settings: any) => {
  const existingSettings = await mongo.settings.findOne(ctx.ownerFilter)
  return writeSettings(ctx, existingSettings, settings)
}

export const patchSettings = async (ctx: SettingsWriteContext, partialSettings: any) => {
  const existingSettings = await mongo.settings.findOne(ctx.ownerFilter, { projection: { _id: 0 } })
  const settings = cleanSettings({ ...(clone(existingSettings ?? {})), ...partialSettings })
  return writeSettings(ctx, existingSettings, settings)
}

export const getTopics = async (params: SettingsParams) => {
  const { ownerFilter } = params
  const settings = mongo.settings
  const result = await settings.findOne(ownerFilter)
  const topics = result && isMainSettings(result) && result.topics ? result.topics : []
  for (const topic of topics) {
    if (topic.icon) topic.icon = { name: topic.icon.name, svgPath: topic.icon.svgPath }
  }
  return topics
}

export const getLicenses = async (params: SettingsParams) => {
  const { ownerFilter } = params
  const settings = mongo.settings
  const result = await settings.findOne(ownerFilter)
  const licenses: { href: string, title: string }[] = []
  for (const l of standardLicenses) {
    licenses.push({ href: l.href, title: l.title })
  }
  if (result && isMainSettings(result)) {
    for (const l of result.licenses ?? []) {
      licenses.push(l)
    }
  }

  return licenses
}

export const getDatasetsMetadata = async (params: SettingsParams) => {
  const { ownerFilter } = params
  const settings = mongo.settings
  const result = await settings.findOne(ownerFilter)
  return result && isMainSettings(result) && result.datasetsMetadata ? result.datasetsMetadata : {}
}

export const getProjections = async (params: SettingsParams): Promise<{ code: string, title: string }[]> => {
  const result = await mongo.settings.findOne(rootSettingsFilter(params.owner), { projection: { _id: 0, projections: 1 } }) as { projections?: string[] } | null
  const codes = result?.projections?.length ? result.projections : config.defaultProjections
  // a code a later regeneration dropped from the registry is skipped, it must not break the read
  return codes.map(code => getProjection(code)).filter(p => !!p).map(p => ({ code: p.code, title: p.title }))
}

export const getAgentChat = async (params: SettingsParams, sessionState: SessionStateAuthenticated) => {
  // the AI assistant is activated at the organization level only, departments inherit the activation
  const result = await mongo.settings.findOne(rootSettingsFilter(params.owner), { projection: { _id: 0, agentChat: 1, agentChatAudience: 1 } })
  if (!(result && isMainSettings(result) && result.agentChat)) return { agentChat: false }
  const { owner } = params
  if (owner.type === 'user' || sessionState.user.adminMode) return { agentChat: true }
  // the audience is matched against the role and department of the caller's active account in this organization
  const { account, accountRole } = sessionState
  if (account.type !== owner.type || account.id !== owner.id) return { agentChat: false }
  return { agentChat: matchAgentChatAudience(result.agentChatAudience, { role: accountRole, department: account.department }) }
}

export const getPublicationSites = async (params: SettingsParams) => {
  const { owner, ownerFilter, department } = params
  const filter = [ownerFilter]
  if (owner.department) {
    filter.push({ ...ownerFilter, department: { $exists: false } })
  } else if (department === '*') {
    filter[0] = { ...ownerFilter }
    delete filter[0].department
  }
  const settingsArray = await mongo.settings.find({ $or: filter }, { projection: { _id: 0 } }).toArray()
  const publicationSites = []
  for (const settings of settingsArray) {
    for (const publicationSite of settings.publicationSites || []) {
      if (isDepartmentSettings(settings)) publicationSite.department = settings.department
      if (owner.department && publicationSite.settings?.contributorDepartments?.includes(owner.department)) {
        (publicationSite as any).canContributeAsDepartment = true
      }
      publicationSites.push(publicationSite)
    }
  }
  return publicationSites
}

export const upsertPublicationSite = async (ctx: SettingsWriteContext, body: any): Promise<{ created: boolean }> => {
  const { owner, ownerFilter } = ctx
  debugPublicationSites('post site', body)
  if (owner.department && body.settings?.contributorDepartments && body.settings.contributorDepartments.length) {
    throw httpError(400, 'contributorDepartments is only allowed on org-root publication sites')
  }
  let settings = (await mongo.settings.findOne(ownerFilter, { projection: { _id: 0 } })) as Settings | DepartmentSettings
  if (!settings) {
    settings = fillSettings(owner, ctx.sessionState.user, {})
  }
  settings.publicationSites = settings.publicationSites || []
  const index = settings.publicationSites.findIndex(ps => ps.type === body.type && ps.id === body.id)
  if (index === -1) {
    settings.publicationSites.push(body)
  } else {
    settings.publicationSites[index] = { ...body, settings: { ...(settings.publicationSites[index].settings || {}), ...(body.settings || {}) } }
  }
  validateSettings(settings)
  await mongo.settings.replaceOne(ownerFilter, settings, { upsert: true })
  return { created: index === -1 }
}

export const deletePublicationSite = async (ctx: SettingsWriteContext, siteType: string, siteId: string) => {
  debugPublicationSites('delete site', { siteType, siteId })
  const { owner, ownerFilter } = ctx

  let settings = (await mongo.settings.findOne(ownerFilter, { projection: { _id: 0 } })) as Settings | DepartmentSettings
  if (!settings) {
    settings = fillSettings(owner, ctx.sessionState.user, {})
  }
  settings.publicationSites = settings.publicationSites || []
  settings.publicationSites = settings.publicationSites.filter(ps => ps.type !== siteType || ps.id !== siteId)
  validateSettings(settings)
  await mongo.settings.replaceOne(ownerFilter, settings, { upsert: true })
  const ref = `${siteType}:${siteId}`
  // a pending publication request points at the site too, it becomes dangling if left behind
  const publicationSitesFilter = { $or: [{ publicationSites: ref }, { requestedPublicationSites: ref }] }
  const pullRef = { $pull: { publicationSites: ref, requestedPublicationSites: ref } }
  // stamp BEFORE the $pull: the pull removes the very element this filter matches, so stamping
  // after would match nothing (over-stamping here is harmless, the relay dedupes)
  await stampHistorizeMany(publicationSitesFilter)
  await mongo.datasets.updateMany(publicationSitesFilter, pullRef)
  await mongo.applications.updateMany(publicationSitesFilter, pullRef)
}

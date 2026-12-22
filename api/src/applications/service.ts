import { notShelved } from '../bin/operations.ts'
import mongo from '#mongo'
import config from '#config'
import moment from 'moment'
import slug from 'slugify'
import { nanoid } from 'nanoid'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { i18nHttpError } from '../misc/utils/i18n-errors.ts'
import type { AccountKeys, SessionState, SessionStateAuthenticated } from '@data-fair/lib-express'
import * as fragmentsService from '../fragments/service.ts'
import { partOfListFilter } from '../fragments/operations.ts'
import { baseAppReference } from '../base-applications/operations.ts'
import { outdatedBaseAppUrls } from '../base-applications/service.ts'
import log from '@data-fair/lib-node/log.js'
import { ownerLogFields, resourceLogFields } from '../misc/utils/log-fields.ts'
import * as wsEmitter from '@data-fair/lib-node/ws-emitter.js'
import * as findUtils from '../misc/utils/find.ts'
import * as permissions from '../misc/utils/permissions.ts'
import * as journals from '../misc/utils/journals.ts'
import * as capture from '../misc/utils/capture.ts'
import * as publicationSites from '../misc/utils/publication-sites.ts'
import { clearApplicationKeysCaches } from '../misc/utils/application-key.ts'
import * as notifications from '../misc/utils/notifications.ts'
import { clean, dir, attachmentPath } from './utils.ts'
import { assertDatasetsAllowed } from './user-visualisations.ts'
import { setUniqueRefs, trimApplication } from './operations.ts'
import filesStorage from '#files-storage'
import { syncApplications } from '../datasets/service.ts'
import type { Application, Event, Permission } from '#types'
import { patchKeys } from '#doc/applications/patch-req/schema.js'
import { RESPONSE_EXCLUDED_FIELD_NAMES, indexPatch, assignIndexFields, mergeIndexUpdate } from '../misc/utils/text-search/index.ts'
import { applicationsTextSearch, applicationsStats } from '../misc/utils/text-search/collections.ts'

// applications-keys only needs the owner parts used by the application-key middleware
// filter (type/id/department) — see api/src/misc/utils/application-key.ts
const applicationKeyOwner = (owner: { type: string, id: string, department?: string }) => {
  const keyOwner: { type: string, id: string, department?: string } = { type: owner.type, id: owner.id }
  if (owner.department) keyOwner.department = owner.department
  return keyOwner
}

const filterFields = {
  status: 'status',
  url: 'url',
  'base-application': 'url',
  dataset: 'configuration.datasets.id',
  application: 'configuration.applications.id',
  topics: 'topics.id',
  publicationSites: 'publicationSites',
  requestedPublicationSites: 'requestedPublicationSites'
}
const facetFields = {
  ...filterFields,
  topics: 'topics'
}
const nullFacetFields = ['publicationSites']
const fieldsMap = {
  ids: 'id',
  id: 'id',
  ...filterFields
}

export type ApplicationWriteContext = {
  sessionState: SessionStateAuthenticated
}

export const findApplications = async (locale: string, publicationSite: any, publicBaseUrl: string, reqQuery: Record<string, string>, sessionState: SessionState, asVisitorFilters?: any[]) => {
  if (reqQuery.service &&
      !reqQuery.service.startsWith('http://') &&
      !reqQuery.service.startsWith('https://')) {
    reqQuery.service = config.publicUrl + '/api/v1/remote-services/' + reqQuery.service
  }

  const extraFilters: any[] = [notShelved]
  if (asVisitorFilters) extraFilters.push(...asVisitorFilters)

  // the api exposed on a secondary domain should not be able to access resources outside of the owner account
  // except the visualisations of its own users, listed on demand only (catalog listings stay the site owner's)
  if (publicationSite) {
    const originSite = `${publicationSite.type}:${publicationSite.id}`
    extraFilters.push(reqQuery.originSite === originSite
      ? { originSite }
      : { 'owner.type': publicationSite.owner.type, 'owner.id': publicationSite.owner.id })
  } else if (reqQuery.originSite) {
    extraFilters.push({ originSite: reqQuery.originSite })
  }

  if (reqQuery.filterConcepts === 'true') {
    extraFilters.push({ 'baseApp.meta.df:filter-concepts': 'true' })
  }
  if (reqQuery.syncState === 'true') {
    extraFilters.push({ 'baseApp.meta.df:sync-state': 'true' })
  }
  if (reqQuery.overflow === 'true') {
    extraFilters.push({ 'baseApp.meta.df:overflow': 'true' })
  }

  // the applications to maintain: a deprecated base application, or one with a newer version for the active account
  if (reqQuery.baseAppOutdated === 'true') {
    const account = sessionState.account ? { type: sessionState.account.type, id: sessionState.account.id } : undefined
    extraFilters.push({ $or: [{ 'baseApp.deprecated': true }, { url: { $in: await outdatedBaseAppUrls(account) } }] })
  }

  // fragments are reached from their parent, not from the catalog (spec §4)
  const partOfFilter = partOfListFilter(reqQuery)
  if (partOfFilter) extraFilters.push(partOfFilter)

  // an application publication-site filter is a strict owner equality, so the site owner is
  // always the full corpus for this request
  const ownerScope = findUtils.ownerScopeOf(reqQuery, publicationSite, { siteOwnerOnly: true })
  // a term no document the caller may list contains counts as unknown, see StatsProvider.get
  const plan = reqQuery.q ? await applicationsTextSearch.plan(reqQuery.q, applicationsStats, ownerScope, { $or: permissions.filter(sessionState, 'applications') }) : null
  // A query whose every term is unknown must return NOTHING, never an unfiltered list.
  const textFilter = reqQuery.q ? (plan ? applicationsTextSearch.matchFilter(plan) : { _id: null }) : undefined

  const query = findUtils.query(reqQuery, locale, sessionState, 'applications', fieldsMap, false, extraFilters, textFilter)

  const sort = findUtils.sort(reqQuery.sort || (!reqQuery.q && '-createdAt') || '', reqQuery.q, applicationsTextSearch.sortSpec())
  const project = findUtils.project(reqQuery.select, ['configuration', 'configurationDraft', ...RESPONSE_EXCLUDED_FIELD_NAMES], reqQuery.raw === 'true')
  const [skip, size] = findUtils.pagination(reqQuery)

  const countPromise = reqQuery.count !== 'false' && mongo.applications.countDocuments(query)
  // a text filter must run uncollated or it COLLSCANs — see findUtils.resultsOptions
  const resultsOptions = findUtils.resultsOptions(textFilter)
  // Only pay for $addFields + $sort-by-expression when the score is actually read (relevance sort).
  const relevanceSorted = !!plan && !reqQuery.sort
  const resultsPromise = size > 0 && (relevanceSorted
    ? mongo.applications.aggregate([
      { $match: query },
      { $addFields: { _score: applicationsTextSearch.scoreExpression(plan) } },
      { $sort: sort },
      { $skip: skip },
      { $limit: size },
      { $project: project }
    ], resultsOptions).toArray()
    : mongo.applications.find(query, resultsOptions).limit(size).skip(skip).sort(sort).project(project).toArray())
  // extraFilters passed like findDatasets does: without them the facets counted fragments that the
  // list itself hides (and ignored the publicationSite owner scoping)
  const facetsPromise = reqQuery.facets && mongo.applications.aggregate(findUtils.facetsQuery(reqQuery, sessionState, 'applications', facetFields, filterFields, nullFacetFields, extraFilters, textFilter)).toArray()
  const [count, results, facets] = await Promise.all([countPromise, resultsPromise, facetsPromise])
  /** @type {any} */
  const response: any = {}
  if (countPromise) response.count = count
  if (resultsPromise) response.results = results
  else response.results = []
  if (facetsPromise) response.facets = findUtils.parseFacets(facets, nullFacetFields)

  for (const r of response.results) {
    if (reqQuery.raw !== 'true') r.userPermissions = permissions.list('applications', r, sessionState)
    // asVisitor audit mode: tell the auditing admin why the visitor reaches each resource
    if (asVisitorFilters) r.accessSources = permissions.accessSources('applications', r, sessionState)
    clean(r, publicBaseUrl, publicationSite, reqQuery)
  }

  return response
}

export const curateApplication = async (application: Application) => {
  trimApplication(application)
  if (application.url) {
    const baseApp = await mongo.baseApplications.findOne({ url: application.url })
    if (!baseApp) {
      throw httpError(400, 'Base application not found')
    }
    application.baseApp = baseAppReference(baseApp) as any
  } else {
    delete application.baseApp
  }
  if (application.urlDraft) {
    const baseAppDraft = await mongo.baseApplications.findOne({ url: application.urlDraft })
    if (!baseAppDraft) {
      throw httpError(400, 'Base draft application not found')
    }
    application.baseAppDraft = baseAppReference(baseAppDraft) as any
  } else {
    delete application.baseAppDraft
  }
  setUniqueRefs(application)
}

// update references to an application into the datasets it references (or used to reference before a patch)
export const syncDatasets = async (newApp: any, oldApp: any = {}) => {
  const ids = [...(newApp?.configuration?.datasets || []), ...(oldApp?.configuration?.datasets || [])]
    .map((dataset: any) => dataset.id ?? dataset.href.replace(config.publicUrl + '/api/v1/datasets/', ''))
  for (const id of [...new Set(ids)]) {
    await syncApplications(id as string)
  }
}

/**
 * The url of the base application a creation body names by its id (baseApp.id, as the base applications listing
 * returns it) instead of its url: one the owner may use (public or in its private access, not deprecated).
 * Unknown and inaccessible are the same 400.
 */
export const resolveBaseAppUrl = async (baseAppId: unknown, owner: AccountKeys) => {
  if (typeof baseAppId !== 'string' || !baseAppId) throw httpError(400, 'the base application is required: its url or baseApp.id')
  const baseApp = await mongo.baseApplications.findOne({
    id: baseAppId,
    deprecated: { $ne: true },
    $or: [{ public: true }, { privateAccess: { $elemMatch: { type: owner.type, id: owner.id } } }]
  }, { projection: { url: 1 } })
  if (!baseApp) throw httpError(400, `unknown base application "${baseAppId}": use the id of a base application listed by GET /base-applications`)
  return baseApp.url
}

/** The url a write body names its base application by: its url, else baseApp.id checked for the application's owner. */
export const resolveBodyUrl = async (body: any, owner: AccountKeys) => {
  if (!body.url) body.url = await resolveBaseAppUrl(body.baseApp?.id, owner)
}

export const initNewApplication = async (body: any, owner: AccountKeys, user: { id: string }, id?: string) => {
  const application = { ...body }
  // the bin marker is set by DELETE only (the body schema already refuses it, defense in depth)
  delete application.shelved
  // the portal of a user visualisation comes from the request host only (user-visualisations.ts)
  delete application.originSite
  // a PUT create chooses the id: it is also the slug, as for datasets. Without a slug no _uniqueRefs is
  // set, and every such application of an owner collided on the (non-sparse) unique-refs index
  if (id) {
    application.id = id
    application.slug = application.slug || id
  }
  application.owner = owner
  const date = moment().toISOString()
  application.createdAt = application.updatedAt = date
  application.createdBy = application.updatedBy = { id: user.id }
  application.permissions = []
  await curateApplication(application)
  return application
}

/** creation defaults, or the ACL derived from the parent for a fragment (spec §3.7) */
export const initApplicationPermissions = async (sessionState: SessionState, application: any) => {
  if (application.partOf) {
    application.permissions = (await fragmentsService.preparePartOf('applications', application, application.partOf, sessionState)).permissions
  } else {
    permissions.initResourcePermissions(application)
  }
}

export const createApplication = async (ctx: ApplicationWriteContext, application: any) => {
  application.id = nanoid()

  if (application.initFrom) {
    const parentApplication = await mongo.applications.findOne({ id: application.initFrom.application, ...notShelved })
    if (!parentApplication) throw httpError(404, 'unknown initialization application ' + application.initFrom.application)
    // mongo findOne returns WithId<Application>, not Resource — cast bridges the gap
    const parentApplicationPermissions = permissions.list('applications', parentApplication as any, ctx.sessionState)
    if (!parentApplicationPermissions.includes('readDescription')) {
      throw new Error(`[noretry] missing permission on the initialization application "${parentApplication.slug}" (${parentApplication.id})`)
    }
    if (parentApplication.url !== application.url) throw httpError(400, 'application.url and initFrom application do not match')
    // a copy would be born to maintain, and would keep the deprecated base application from being removed
    if (application.baseApp?.deprecated) {
      throw i18nHttpError(400, 'errors.copyDeprecatedBaseApp', { replacement: application.baseApp.description ?? '' })
    }
    application.configuration = parentApplication.configuration
    if (parentApplication.summary) application.summary = parentApplication.summary
    if (parentApplication.description) application.description = parentApplication.description
    if (parentApplication.attachments?.length) {
      for (const attachment of parentApplication.attachments) {
        const newPath = attachmentPath(application, attachment.name)
        await filesStorage.copyFile(attachmentPath(parentApplication as any, attachment.name), newPath)
      }
      application.attachments = parentApplication.attachments
    }
  }

  // the configuration of a user visualisation, given by the body or copied, follows the rule of its portal
  await assertDatasetsAllowed(application, application.configuration)
  await assertDatasetsAllowed(application, application.configurationDraft)

  // Generate ids and try insertion until there is no conflict on id
  const toks = application.url.split('/').filter((part: string) => !!part)
  const lastUrlPart = toks[toks.length - 1]
  application.title = application.title || application.applicationName || lastUrlPart
  const baseslug = application.slug || slug(application.title, { lower: true, strict: true })
  application.slug = baseslug
  setUniqueRefs(application)
  await initApplicationPermissions(ctx.sessionState, application)
  assignIndexFields(application, indexPatch(applicationsTextSearch, application))
  let insertOk = false
  let i = 1
  while (!insertOk) {
    try {
      await mongo.db.collection('applications').insertOne(application)
      insertOk = true
    } catch (err: any) {
      if (err.code !== 11000) throw err
      i += 1
      application.slug = `${baseslug}-${i}`
      setUniqueRefs(application)
    }
  }
  application.status = 'created'

  log.info(`created application ${application.slug} (${application.id})`, { code: 'df.applications.create', ...resourceLogFields('applications', application) })

  await journals.log('applications', application, { type: 'application-created', href: config.publicUrl + '/application/' + application.id } as Event)
  await notifications.sendResourceEvent('applications', application, ctx.sessionState, 'application-created')
  return application
}

export const tryInsertApplication = async (ctx: ApplicationWriteContext, newApplication: any): Promise<boolean> => {
  assignIndexFields(newApplication, indexPatch(applicationsTextSearch, newApplication))
  try {
    await mongo.db.collection('applications').insertOne(newApplication)

    log.info(`created application ${newApplication.slug} (${newApplication.id})`, { code: 'df.applications.create', ...resourceLogFields('applications', newApplication) })

    await journals.log('applications', newApplication, { type: 'application-created', href: config.publicUrl + '/application/' + newApplication.id } as Event)
    await notifications.sendResourceEvent('applications', newApplication, ctx.sessionState, 'application-created')

    return true
  } catch (err: any) {
    if (err.code !== 11000) throw err
    return false
  }
}

export const replaceApplication = async (ctx: ApplicationWriteContext, existingApplication: Application, newApplication: any, isNew: boolean) => {
  // the bin marker is set by DELETE only, never by a body (a shelved application 404s before here)
  delete newApplication.shelved
  // a base application named by its id is one the application's owner may use (not the caller's account)
  await resolveBodyUrl(newApplication, existingApplication.owner)
  // preserve all readonly properties, the rest is overwritten
  for (const key of Object.keys(existingApplication)) {
    if (!(patchKeys as string[]).includes(key)) {
      newApplication[key] = (existingApplication as any)[key]
    }
  }
  newApplication.updatedAt = moment().toISOString()
  newApplication.updatedBy = { id: ctx.sessionState.user.id }
  newApplication.created = true

  // parentage is changed through PATCH only; PUT preserves it. A divergent value is refused
  // upstream by the shared fragmentWriteGuard mounted on the route (fragments/middlewares.ts),
  // which also refuses the publication keys on a fragment
  if (existingApplication.partOf) newApplication.partOf = existingApplication.partOf

  // baseApp is preserved above (not a patch key) while url may change: derive it from url again, as PATCH does
  await curateApplication(newApplication)

  assignIndexFields(newApplication, indexPatch(applicationsTextSearch, newApplication))

  // the publication sites checks and notifications of PATCH: a replacement publishes and unpublishes too
  // Application is not structurally assignable to Resource (Pick<Dataset>); same cast as patchApplication
  if (!isNew) await publicationSites.applyPatch(existingApplication as any, newApplication, ctx.sessionState, 'applications')

  if (!isNew) {
    log.info(`updated application ${newApplication.slug} (${newApplication.id})`, { code: 'df.applications.update', ...resourceLogFields('applications', newApplication) })
    const sessionState = ctx.sessionState
    await notifications.send({
      ...notifications.eventTexts('applications.updated', { title: newApplication.title, full: `${newApplication.title} (${newApplication.slug})` }),
      topic: {
        key: `data-fair:application-updated:${newApplication.id}`
      },
      sender: newApplication.owner,
      resource: { type: 'application', title: newApplication.title, id: newApplication.id }
    }, sessionState)
  }

  await mongo.db.collection('applications').replaceOne({ id: existingApplication.id }, newApplication)
  return newApplication
}

export const patchApplication = async (ctx: ApplicationWriteContext, application: Application, patch: any) => {
  // Retry previously failed publications
  if (!patch.publications) {
    const failedPublications = (application.publications || []).filter((p: any) => p.status === 'error')
    if (failedPublications.length) {
      for (const p of failedPublications) {
        p.status = 'waiting'
      }
      patch.publications = application.publications
    }
  }

  patch.updatedAt = moment().toISOString()
  patch.updatedBy = { id: ctx.sessionState.user.id }
  patch.id = application.id
  patch.slug = patch.slug || application.slug
  await curateApplication(patch)

  // Application is not structurally assignable to Resource (Pick<Dataset>); cast until Resource is widened (Phase 5)
  await publicationSites.applyPatch(application as any, { ...application, ...patch }, ctx.sessionState, 'applications')

  // kept out of `patch` itself: patch's keys are reported to the user/event log as the fields they modified
  const applicationUpdate = mergeIndexUpdate({ $set: { ...patch } }, indexPatch(applicationsTextSearch, { ...application, ...patch }))

  let patchedApplication
  try {
    patchedApplication = await mongo.applications
      .findOneAndUpdate({ id: application.id }, applicationUpdate, { returnDocument: 'after' })
  } catch (err: any) {
    if (err.code !== 11000) throw err
    throw httpError(400, 'errors.dupSlug')
  }
  // configuration.datasets changes affect the application-key middleware matching
  clearApplicationKeysCaches()

  log.info(`patched application ${patchedApplication!.slug} (${patchedApplication!.id}), keys=${JSON.stringify(Object.keys(patch))}`, { code: 'df.applications.patch', ...resourceLogFields('applications', patchedApplication!) })

  const sessionState = ctx.sessionState
  await notifications.send({
    ...notifications.eventTexts('applications.patched-properties', { title: application.title, full: `${application.title} (${application.slug})` }, { keys: Object.keys(patch).join(', ') }),
    topic: {
      key: `data-fair:application-patched-properties:${application.id}`
    },
    sender: application.owner,
    resource: { type: 'application', title: application.title, id: application.id }
  }, sessionState)

  await syncDatasets(patchedApplication!, application)
  return patchedApplication! as Application
}

// `fragmentPermissions` is given for a fragment, whose ACL is derived from its parent's new ACL rather than reset
export const changeApplicationOwner = async (ctx: ApplicationWriteContext, application: Application, newOwner: any, fragmentPermissions?: Permission[]) => {
  const sessionState = ctx.sessionState

  const patch: any = {
    owner: newOwner,
    updatedBy: { id: sessionState.user.id },
    updatedAt: moment().toISOString()
  }
  const sameOrg = application.owner.type === 'organization' && application.owner.type === newOwner.type && application.owner.id === newOwner.id
  if (sameOrg && !application.owner.department && newOwner.department) {
    // moving from org root to a department, we keep the publicationSites
  } else {
    patch.publicationSites = []
  }
  if (!sameOrg && newOwner.publications) {
    patch.publications = []
  }

  patch.permissions = fragmentPermissions ?? await permissions.ownerChangePermissions(application as any, newOwner)

  // owner.name/owner.departmentName are indexed fields — carrying the old owner's terms across a
  // transfer would leave the index pointing at the wrong owner (found under the old name, not the
  // new one). Recompute rather than let this direct $set bypass patchApplication's unconditional
  // index recompute.
  const changeOwnerUpdate = mergeIndexUpdate({ $set: patch }, indexPatch(applicationsTextSearch, { ...application, owner: patch.owner }))

  const patchedApp = await mongo.applications
    .findOneAndUpdate({ id: application.id }, changeOwnerUpdate, { returnDocument: 'after' })

  // keep applications-keys.owner in sync — the application-key middleware queries this collection
  // with an ownerFilter built from the dataset's owner, so a stale owner here silently breaks
  // existing protected links after an ownership transfer
  await mongo.applicationsKeys
    .updateOne({ _id: application.id }, { $set: { owner: applicationKeyOwner(patch.owner) } })
  clearApplicationKeysCaches()

  const arrowStr = `${application.owner.name} (${application.owner.type}:${application.owner.id}) -> ${patch.owner.name} (${patch.owner.type}:${patch.owner.id})`
  const eventLogMessage = `changed owner of application ${application.slug} (${application.id}), ${arrowStr}`
  log.info(eventLogMessage, { code: 'df.applications.changeOwnerFrom', ...resourceLogFields('applications', application) })
  log.info(eventLogMessage, { code: 'df.applications.changeOwnerTo', ...resourceLogFields('applications', application), ...ownerLogFields(newOwner) })

  const event = {
    ...notifications.eventTexts('applications.change-owner', { title: application.title, full: `${application.title} (${application.slug})` }, {
      from: `${application.owner.name} (${application.owner.type}:${application.owner.id})`,
      to: `${patch.owner.name} (${patch.owner.type}:${patch.owner.id})`
    }),
    topic: {
      key: `data-fair:application-change-owner:${application.id}`
    },
    resource: { type: 'application', title: application.title, id: application.id },
    sender: { ...application.owner, role: 'admin' }
  }
  await notifications.send(event, sessionState)
  await notifications.send({ ...event, sender: { ...patch.owner, role: 'admin' } }, sessionState)

  await syncDatasets(patchedApp)
  return patchedApp! as Application
}

/** The purge (bin) runs without a session and without the deletion notification, sent at shelving time. */
export const deleteApplication = async (ctx: { sessionState?: SessionStateAuthenticated }, application: Application, opts: { notify?: boolean } = {}) => {
  const db = mongo.db
  await db.collection('applications').deleteOne({ id: application.id })
  await db.collection('journals').deleteOne({ type: 'application', id: application.id })
  await mongo.applicationsKeys.deleteOne({ _id: application.id })
  clearApplicationKeysCaches()
  try {
    await filesStorage.removeFile(capture.captureFilePath(application))
  } catch (err) {
    log.warn('failure to remove application capture file', { code: 'application-remove-capture', applicationId: application.id, err })
  }
  try {
    await filesStorage.removeDir(dir(application))
  } catch (err) {
    log.warn('failure to remove application directory', { code: 'application-remove-dir', applicationId: application.id, err })
  }

  log.info(`deleted application ${application.slug} (${application.id})`, { code: 'df.applications.delete', ...resourceLogFields('applications', application) })

  if (opts.notify !== false) {
    await notifications.send({
      ...notifications.eventTexts('applications.delete', { title: application.title, full: `${application.title} (${application.slug})` }),
      topic: {
        key: `data-fair:application-delete:${application.id}`
      },
      sender: application.owner
    }, ctx.sessionState)
  }

  await syncDatasets(application)
}

export const writeApplicationConfig = async (ctx: ApplicationWriteContext, application: Application, appConfig: any) => {
  await assertDatasetsAllowed(application, appConfig)
  const db = mongo.db
  await db.collection('applications').updateOne(
    { id: application.id },
    {
      $unset: {
        errorMessage: '',
        configurationDraft: '',
        errorMessageDraft: ''
      },
      $set: {
        configuration: appConfig,
        updatedAt: moment().toISOString(),
        updatedBy: { id: ctx.sessionState.user.id },
        lastConfigured: moment().toISOString(),
        status: 'configured'
      }
    }
  )

  log.info(`wrote application config ${application.slug} (${application.id})`, { code: 'df.applications.writeConfig', ...resourceLogFields('applications', application) })

  await journals.log('applications', application, { type: 'config-updated' } as Event)
  // sync the validated config and reconcile back-references against the previous configuration
  await syncDatasets({ configuration: appConfig }, application)
}

export const writeConfigDraft = async (ctx: ApplicationWriteContext, application: Application, appConfig: any) => {
  await assertDatasetsAllowed(application, appConfig)
  await mongo.db.collection('applications').updateOne(
    { id: application.id },
    {
      $unset: {
        errorMessageDraft: ''
      },
      $set: {
        configurationDraft: appConfig,
        updatedAt: moment().toISOString(),
        updatedBy: { id: ctx.sessionState.user.id },
        // the published version stays in error until a configuration is validated
        status: application.errorMessage ? 'error' : 'configured-draft'
      }
    }
  )
  log.info(`validated application config draft ${application.slug} (${application.id})`, { code: 'df.applications.validateDraft', ...resourceLogFields('applications', application) })

  await journals.log('applications', application, { type: 'config-draft-updated' } as Event)
}

export const deleteConfigDraft = async (ctx: ApplicationWriteContext, application: Application) => {
  await mongo.db.collection('applications').updateOne(
    { id: application.id },
    {
      $unset: {
        configurationDraft: '',
        errorMessageDraft: ''
      },
      $set: {
        updatedAt: moment().toISOString(),
        updatedBy: { id: ctx.sessionState.user.id },
        status: application.errorMessage ? 'error' : application.configuration ? 'configured' : 'created'
      }
    }
  )

  log.info(`cancelled application config draft ${application.slug} (${application.id})`, { code: 'df.applications.cancelDraft', ...resourceLogFields('applications', application) })

  await journals.log('applications', application, { type: 'config-draft-cancelled' } as Event)
}

export const getApplicationJournal = async (application: Application) => {
  const journal = await mongo.db.collection('journals').findOne({
    type: 'application',
    id: application.id,
    'owner.type': application.owner.type,
    'owner.id': application.owner.id
  })
  if (!journal) return []
  delete journal.owner
  journal.events.reverse()
  return journal.events
}

export const declareApplicationError = async (application: Application, message: string, draftMode: boolean, rawBody: any) => {
  if (draftMode) {
    // websocket notifications of draft mode errors
    await mongo.db.collection('applications').updateOne({ id: application.id }, { $set: { errorMessageDraft: message } })
    await wsEmitter.emit(`applications/${application.id}/draft-error`, rawBody)
  } else if (application.configuration) {
    const previous = await mongo.db.collection('applications').findOneAndUpdate(
      { id: application.id },
      { $set: { status: 'error', errorMessage: message } },
      { projection: { errorMessage: 1 } }
    )
    await wsEmitter.emit(`applications/${application.id}/error`, message)
    // reported again at every view by an admin (maybe in another language), the notification is sent once
    if (previous?.errorMessage) return
    await journals.log('applications', application, { type: 'error', data: rawBody.message } as Event)
  }
}

export const getApplicationKeys = async (applicationId: string) => {
  const applicationKeys = await mongo.applicationsKeys.findOne({ _id: applicationId })
  return (applicationKeys && applicationKeys.keys) || []
}

export const writeApplicationKeys = async (ctx: ApplicationWriteContext, application: Application, keys: any[]) => {
  for (const key of keys) {
    if (!key.id) key.id = nanoid()
  }
  // replaceOne with custom schema shape — the runtime doc has {_id, keys, owner} which doesn't match ApplicationKey's id/title fields
  await mongo.db.collection<{ _id: string }>('applications-keys').replaceOne({ _id: application.id }, { _id: application.id, keys, owner: applicationKeyOwner(application.owner) } as any, { upsert: true })
  clearApplicationKeysCaches()

  log.info(`wrote application keys ${application.slug} (${application.id})`, { code: 'df.applications.writeKeys', ...resourceLogFields('applications', application) })

  const sessionState = ctx.sessionState
  await notifications.send({
    ...notifications.eventTexts('applications.write-keys', { title: application.title, full: `${application.title} (${application.slug})` }),
    topic: {
      key: `data-fair:application-write-keys:${application.id}`
    },
    sender: { ...application.owner, role: 'admin' },
    resource: { type: 'application', title: application.title, id: application.id }
  }, sessionState)
}

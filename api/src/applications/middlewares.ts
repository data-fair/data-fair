import type { RequestHandler } from 'express'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { i18nHttpError } from '../misc/utils/i18n-errors.ts'
import { type AccountKeys, type SessionStateAuthenticated, reqSessionAuthenticated, reqUserAuthenticated } from '@data-fair/lib-express'
import mongo from '#mongo'
import { withLogContext } from '@data-fair/lib-node/log.js'
import { resourceLogFields } from '../misc/utils/log-fields.ts'
import * as findUtils from '../misc/utils/find.ts'
import { clean as cleanBaseApp } from '../base-applications/operations.ts'
import * as permissions from '../misc/utils/permissions.ts'
import { classByOperation } from '@data-fair/data-fair-shared/permissions/operations.ts'
import { reqPublicationSite, reqMainPublicationSite, assertCanPublishAtCreation } from '../misc/utils/publication-sites.ts'
import { reqPublicBaseUrl } from '../misc/utils/public-base-url.ts'
import { defineReqContext } from '../misc/utils/req-context.ts'
import * as usersUtils from '../misc/utils/users.ts'
import * as limits from '../limits/service.ts'
import * as service from './service.ts'
import { matchApplicationKey } from './proxy-service.ts'
import { clean } from './utils.ts'
import type { Application, BaseApp } from '#types'
import { findShelvedRef } from '../bin/service.ts'

// The global `/app-sw.js` route reads the application optionally (no middleware sets it there → undefined,
// service-worker served for the whole site); all other readers use reqApplication (throws).
const application = defineReqContext<Application>('application')
export const setReqApplication = application.set
export const reqApplication = application.get
export const reqApplicationOptional = application.getOptional

// baseApp / isNewApplication / matchingApplicationKey are fully internal to the applications
// module; all readers/setters use the accessors, so the legacyProp dual-write was dropped (Task 7).
const baseApp = defineReqContext<BaseApp>('baseApp')
export const setReqBaseApp = baseApp.set
export const reqBaseApp = baseApp.get

const isNewApplication = defineReqContext<boolean>('isNewApplication')
export const setReqIsNewApplication = isNewApplication.set
export const reqIsNewApplication = isNewApplication.getOptional

const matchingApplicationKey = defineReqContext<string>('matchingApplicationKey')
export const setReqMatchingApplicationKey = matchingApplicationKey.set
export const reqMatchingApplicationKey = matchingApplicationKey.getOptional

export const readApplication: RequestHandler = async (req, res, next) => {
  const publicationSite = reqPublicationSite(req)
  const mainPublicationSite = reqMainPublicationSite(req)

  // req.params is cast to the shape getByUniqueRef expects (untyped find.js, typed via its caller);
  // ParamsDictionary values are strings at runtime for the :applicationId route. find.js → ts in Phase 5 removes this.
  const application = await findUtils.getByUniqueRef(publicationSite, mainPublicationSite, req.params as Record<string, string>, 'application', null) as Application | undefined
  if (!application) return res.status(404).send(req.__('errors.missingApp'))

  permissions.setReqResourceType(req, 'applications')
  permissions.setReqResource(req, application)
  setReqApplication(req, application)
  withLogContext(resourceLogFields('applications', application), next)
}

// proxy-specific resource resolver: protected application can be given either as
// /applicationKey:applicationId or /applicationId?key=applicationKey
export const setProxyResource: RequestHandler = async (req, res, next) => {
  const publicationSite = reqPublicationSite(req)
  const mainPublicationSite = reqMainPublicationSite(req)
  const publicBaseUrl = reqPublicBaseUrl(req)

  // protected application can be given either as /applicationKey:applicationId or /applicationId?key=applicationKey
  let application = await findUtils.getByUniqueRef(publicationSite, mainPublicationSite, req.params as Record<string, string>, 'application', null) as Application | undefined
  let applicationKeyId = req.query.key as string | undefined
  if (!application && !applicationKeyId) {
    const keys = (req.params.applicationId as string).split(':')
    applicationKeyId = keys[0]
    const applicationIdCandidate = (req.params.applicationId as string).replace(keys[0] + ':', '')
    application = await findUtils.getByUniqueRef(publicationSite, mainPublicationSite, req.params as Record<string, string>, 'application', applicationIdCandidate) as Application | undefined
  }
  if (!application) return res.status(404).send(req.__('errors.missingApp'))
  const ownerFilter = {
    'owner.type': application.owner.type,
    'owner.id': application.owner.id,
    'owner.department': application.owner.department ? application.owner.department : { $exists: false }
  }
  if (applicationKeyId && await matchApplicationKey(application, applicationKeyId, ownerFilter)) {
    setReqMatchingApplicationKey(req, applicationKeyId)
  }
  findUtils.setResourceLinks(application, 'application', publicBaseUrl, null, encodeURIComponent(req.params.applicationId as string))

  permissions.setReqResourceType(req, 'applications')
  permissions.setReqResource(req, application)
  setReqApplication(req, application)
  withLogContext(resourceLogFields('applications', application), next)
}

export const readBaseApp: RequestHandler = async (req, res, next) => {
  const baseApp = await mongo.db.collection('base-applications').findOne({ url: reqApplication(req).url }) as BaseApp | null
  if (!baseApp) return res.status(404).send(req.__('errors.missingBaseApp'))
  cleanBaseApp(reqPublicBaseUrl(req), baseApp)
  setReqBaseApp(req, baseApp)
  next()
}

/**
 * Publication keys of a creation body, when there is no ACL yet: publications need the owner's
 * class of writePublications, publicationSites the same checks as a dataset creation.
 * Throws 403.
 */
export const assertCreateBodyPermissions = async (owner: AccountKeys, body: Record<string, any>, sessionState: SessionStateAuthenticated) => {
  if (body.publications?.length && !permissions.canDoForOwner(owner, 'applications', classByOperation.applications.writePublications, sessionState)) {
    throw i18nHttpError(403, 'errors.permissions.missingNamedOperation', { operation: 'writePublications' })
  }
  if (body.publicationSites?.length) await assertCanPublishAtCreation(owner, body.publicationSites, sessionState, 'applications')
}

// PUT used to create or update: try insertion if the user is authorized,
// in case of conflict go on with the update scenario
export const attemptInsert: RequestHandler = async (req, res, next) => {
  if (typeof req.params.applicationId !== 'string') throw httpError(400, 'invalid path parameters')
  // validate the request body (not the curated application), like the POST route: the curated object
  // carries internal fields (_uniqueRefs) and a generated id that are absent from the input schema
  const { body } = (await import('#doc/applications/post-req/index.js')).returnValid(req)
  // reqUserAuthenticated (below) throws 401 for an anonymous request — same as the legacy code,
  // where initNew() called reqUserAuthenticated() before the session/permission checks. So an
  // anonymous PUT 401s here, exactly as before; it does not fall through to readApplication.
  const owner = usersUtils.owner(req) as AccountKeys
  const user = reqUserAuthenticated(req)
  const ctx = { sessionState: reqSessionAuthenticated(req) }

  // canDoForOwner alone does not tell apart a genuine create from a PUT to an existing document: it is
  // evaluated against the new application's owner, which for a caller with no active organization resolves to
  // their own personal account and is then almost always true, whether or not this application id already
  // exists. The existence check below is what actually distinguishes the two: without it, deriving/validating
  // a fragment's parent ACL (initApplicationPermissions) would run against a throwaway document on every PUT
  // to an existing fragment, and could wrongly 404 on the parent for a caller who only holds a derived (not
  // direct) permission on the existing sub-resource. It is an optimization, not a TOCTOU-safe guard on its
  // own — tryInsertApplication's duplicate-key handling right below remains the actual source of truth.
  const alreadyExists = await mongo.applications.countDocuments({ id: req.params.applicationId }, { limit: 1 }) > 0
  // the id or slug of a resource in the bin stays taken: an explicit create must not fall through to a 404
  if (await findShelvedRef('applications', owner, req.params.applicationId)) throw httpError(409, req.__('errors.shelvedRef'))

  // Try insertion if the user is authorized, in case of conflict go on with the update scenario
  if (!alreadyExists && permissions.canDoForOwner(owner, 'applications', 'post', ctx.sessionState)) {
    // the base application named by its id is checked for this owner, once the creation is allowed (an update
    // checks it for the existing application's owner, service.replaceApplication)
    await service.resolveBodyUrl(body, owner)
    const newApplication = await service.initNewApplication(body, owner, user, req.params.applicationId)
    // a refusal here is final: it must not fall through to the update branch
    await assertCreateBodyPermissions(newApplication.owner, body, ctx.sessionState)
    if ((await limits.remainingApplications(newApplication.owner)) === 0) throw httpError(429, req.__('errors.exceedLimitNbApplications'))
    // only derive/validate the parent ACL on a genuine create
    await service.initApplicationPermissions(ctx.sessionState, newApplication)
    const inserted = await service.tryInsertApplication(ctx, newApplication)
    if (inserted) {
      setReqIsNewApplication(req, true)
      res.status(201).json(clean(newApplication, reqPublicBaseUrl(req), reqPublicationSite(req)))
      return
    }
  }
  next()
}

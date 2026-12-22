import path from 'path'
import express, { type RequestHandler } from 'express'
import moment from 'moment'
import equal from 'deep-equal'
import mongo from '#mongo'
import config from '#config'
import sanitizeHtml from '@data-fair/data-fair-shared/sanitize-html.js'
import applicationAPIDocs from '../../contract/application-api-docs.ts'
import * as ajv from '../misc/utils/ajv.ts'
import applicationKeys from '../../contract/application-keys.js'
import { clean as cleanBaseApp } from '../base-applications/operations.ts'
import { readApplicationConfigSchema, findUpgrade } from '../base-applications/service.ts'
import * as permissions from '../misc/utils/permissions.ts'
import * as usersUtils from '../misc/utils/users.ts'
import * as capture from '../misc/utils/capture.ts'
import * as rateLimiting from '../misc/utils/rate-limiting.ts'
import { pseudoSessionCookie, assertPreviewConfigured } from '../misc/utils/pseudo-session.ts'
import { clean, refreshConfigDatasetsRefs, updateStorage, attachmentPath, attachmentsDir } from './utils.ts'
import * as service from './service.ts'
import * as userVisualisations from './user-visualisations.ts'
import * as fragmentsService from '../fragments/service.ts'
import { fragmentWriteGuard } from '../fragments/middlewares.ts'
import { clearApplicationKeysCaches } from '../misc/utils/application-key.ts'
import { readApplication, readBaseApp, attemptInsert, assertCreateBodyPermissions, reqApplication, reqBaseApp, reqIsNewApplication } from './middlewares.ts'
import * as cacheHeaders from '../misc/utils/cache-headers.ts'
import * as publicationSites from '../misc/utils/publication-sites.ts'
import { reqPublicationSite } from '../misc/utils/publication-sites.ts'
import { reqPublicBaseUrl } from '../misc/utils/public-base-url.ts'
import { checkStorage } from '../datasets/middlewares.ts'
import { updateTotalStorage } from '../datasets/utils/storage.ts'
import * as limits from '../limits/service.ts'
import * as attachments from '../misc/utils/metadata-attachments.ts'
import * as clamav from '../misc/utils/clamav.ts'
import { getThumbnail } from '../misc/utils/thumbnails.ts'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { i18nHttpError } from '../misc/utils/i18n-errors.ts'
import { type AccountKeys, reqSession, reqSessionAuthenticated, reqUserAuthenticated, secretKeyMatches, assertReqInternal, markScopeChecked } from '@data-fair/lib-express'
import { secretSessionState } from '../settings/operations.ts'
import { notShelved } from '../bin/operations.ts'
import { getAsVisitorContext } from '../misc/utils/as-visitor.ts'
import { downloadFileFromStorage } from '../files-storage/utils.ts'
import resolvePath from 'resolve-path'
import filesStorage from '#files-storage'
import type { Application, Request, RequestWithResource } from '#types'
import { binActiveFor, shelveApplication } from '../bin/service.ts'

const validateKeys = ajv.compile(applicationKeys)

// permissions.middleware/router return handlers typed against RequestWithResource (which requires
// publicBaseUrl); cast to the plain RequestHandler so they compose in route chains. Same idiom as
// permissions.ts itself (`middleware(...) as RequestHandler`). The cast is on the factory, not per call.
const permissionMiddleware = permissions.middleware as (operationId: string, operationClass: string, trackingCategory?: string, acceptMissing?: boolean) => RequestHandler

const router = express.Router()
export default router

router.use((req, res, next) => {
  permissions.setReqResourceType(req, 'applications')
  next()
})

// Get the list of applications
router.get('', cacheHeaders.listBased, async (req, res) => {
  const reqQuery = req.query as Record<string, string>
  // an org admin can browse the list as a hypothetical visitor (access audit view)
  let sessionState = reqSession(req)
  let asVisitorFilters: any[] | undefined
  if (reqQuery.asVisitor) {
    const ctx = getAsVisitorContext(reqQuery.asVisitor, sessionState, config.adminRole as string, 'applications')
    sessionState = ctx.sessionState
    asVisitorFilters = [ctx.ownerFilter]
  }
  const response = await service.findApplications(
    req.getLocale(),
    reqPublicationSite(req),
    reqPublicBaseUrl(req),
    reqQuery,
    sessionState,
    asVisitorFilters
  )
  res.json(response)
})

// Create an application configuration
router.post('', async (req, res) => {
  const sessionState = reqSession(req)
  const { body } = (await import('#doc/applications/post-req/index.js')).returnValid(req)
  const owner = usersUtils.owner(req) as AccountKeys
  const user = reqUserAuthenticated(req)
  // the permission first: the base application's access is checked for this owner, and must not be probed for another's
  if (!permissions.canDoForOwner(owner, 'applications', 'post', sessionState)) return res.status(403).type('text/plain').send()
  await service.resolveBodyUrl(body, owner)
  const application = await service.initNewApplication(body, owner, user)
  await userVisualisations.initOriginSite(application, owner, reqPublicationSite(req), reqSessionAuthenticated(req))
  await assertCreateBodyPermissions(application.owner, body, reqSessionAuthenticated(req))
  if ((await limits.remainingApplications(application.owner)) === 0) throw httpError(429, req.__('errors.exceedLimitNbApplications'))

  const ctx = { sessionState: reqSessionAuthenticated(req) }
  const created = await service.createApplication(ctx, application)
  res.status(201).json(clean(created, reqPublicBaseUrl(req), reqPublicationSite(req)))
})

// a portal receiving a visualisation of one of its users as a reuse proposal keeps its own copy of it
const portalsSecret: RequestHandler = (req, res, next) => {
  if (!secretKeyMatches(req.get('x-secret-key'), config.secretKeys.portals)) throw httpError(401, 'missing secret key')
  assertReqInternal(req)
  markScopeChecked(req)
  next()
}

router.post('/:applicationId/site-copy', portalsSecret, async (req, res) => {
  const { site, owner, submitter } = req.body ?? {}
  if (typeof site !== 'string' || typeof owner?.type !== 'string' || typeof owner?.id !== 'string' || typeof submitter?.id !== 'string') {
    throw httpError(400, 'site, owner and submitter are required')
  }
  const source = await mongo.applications.findOne({ id: req.params.applicationId, ...notShelved })
  if (!source) throw httpError(404, 'application not found')
  const copyBody = await userVisualisations.copyToSiteOwner(source, { site, owner, submitter })
  const copyOwner = { type: owner.type, id: owner.id, name: owner.name, ...(owner.department ? { department: owner.department } : {}) }
  const application = await service.initNewApplication(copyBody, copyOwner, { id: submitter.id })
  // private to the portal owner until the reuse that embeds it is accepted
  const created = await service.createApplication({ sessionState: secretSessionState(copyOwner) }, application)
  res.status(201).json({ id: created.id, title: created.title })
})

// reachable by its link (it is listed nowhere) while its reuse is published on a portal
router.patch('/:applicationId/site-copy', portalsSecret, async (req, res) => {
  if (typeof req.body?.public !== 'boolean') throw httpError(400, 'public is required')
  const { matchedCount } = await mongo.applications.updateOne(
    { id: req.params.applicationId, proposedFrom: { $exists: true }, ...notShelved },
    { $set: { permissions: req.body.public ? [{ classes: ['read'] }] : [] } }
  )
  if (!matchedCount) throw httpError(404, 'application copy not found')
  res.sendStatus(204)
})

router.delete('/:applicationId/site-copy', portalsSecret, async (req, res) => {
  const copy = await mongo.applications.findOne({ id: req.params.applicationId, proposedFrom: { $exists: true } })
  if (copy) await service.deleteApplication({ sessionState: secretSessionState(copy.owner as AccountKeys) }, copy as any)
  res.sendStatus(204)
})

router.use('/:applicationId/permissions', readApplication, (req, res, next) => {
  if (req.method === 'PUT') userVisualisations.assertPermissions(reqApplication(req), req.body)
  next()
}, permissions.router('applications', 'application', async (req, patchedApplication) => {
  // this callback function is called when the resource becomes public
  await publicationSites.onPublic(patchedApplication, 'applications', reqSessionAuthenticated(req))
}, async (patchedApplication) => {
  await fragmentsService.syncFragmentPermissions('applications', patchedApplication)
  // the application-context session proof memoizes this application's permissions for 30s
  // (findCallingApplication in application-key.ts) — an ACL edit must invalidate it immediately,
  // as a key write (writeApplicationKeys), a PATCH (patchApplication) and an attach/detach
  // (applyPartOfChange) already do. NB: PUT /config and /configuration-draft do NOT clear these
  // caches today, so a configuration.datasets edit made that way stays visible for up to 30s
  clearApplicationKeysCaches()
}))

// retrieve a application by its id
router.get('/:applicationId', readApplication, permissionMiddleware('readDescription', 'read'), cacheHeaders.noCache, async (req, res, next) => {
  const application = reqApplication(req)
  // userPermissions is a request-time enrichment not in the Application schema (same gap as utils.ts clean); precise cast, not `any`
  const userPermissions = permissions.list('applications', application, reqSession(req))
  ;(application as Application & { userPermissions?: string[] }).userPermissions = userPermissions
  // the newer version its owner may move to depends on the other base applications: read now, never stored
  // only for who may act on it: what the owner may move to is no reader's concern
  if (application.baseApp && userPermissions.includes('writeConfig')) {
    const upgrade = await findUpgrade(application.baseApp as { url: string, applicationName?: string, version?: string }, application.owner)
    if (upgrade) application.baseApp = { ...application.baseApp, upgrade } as Application['baseApp']
  }
  res.status(200).send(clean(application, reqPublicBaseUrl(req), reqPublicationSite(req), req.query as Record<string, string>))
})

const permissionsWritePublications = permissionMiddleware('writePublications', 'admin')
// shared by PATCH and PUT: a write that changes the publications needs writePublications; the
// publicationSites changes are checked by publicationSites.applyPatch in the service, for both
const writePublicationsGuard = (changesPublications: (req: express.Request) => boolean): RequestHandler =>
  (req, res, next) => changesPublications(req) ? permissionsWritePublications(req, res, next) : next()

// PUT used to create or update
// the fragment guard is mounted after attemptInsert (which answers 201 and stops the chain on a
// genuine create, where partOf is legitimate and validated by initApplicationPermissions) and after
// the permission middleware, so an unauthorized caller still gets a 403 rather than a 400
// PUT replaces the publications: leaving them out removes them, so any difference is a change
router.put('/:applicationId', attemptInsert, readApplication, permissionMiddleware('writeDescription', 'write'),
  writePublicationsGuard(req => !equal(req.body.publications ?? [], reqApplication(req).publications ?? [])),
  fragmentWriteGuard(false), async (req, res) => {
    await userVisualisations.assertWrite(reqApplication(req), req.body)
    const ctx = { sessionState: reqSessionAuthenticated(req) }
    const newApplication = await service.replaceApplication(ctx, reqApplication(req), req.body, !!reqIsNewApplication(req))
    res.status(200).json(clean(newApplication, reqPublicBaseUrl(req), reqPublicationSite(req)))
  })

// Update an application configuration
router.patch('/:applicationId',
  readApplication,
  permissionMiddleware('writeDescription', 'write'),
  writePublicationsGuard(req => !!req.body.publications),
  // fragments are never publishable — shared with the other three write routes (spec §5)
  fragmentWriteGuard(true),
  async (req, res) => {
    const application = reqApplication(req)
    const { body: patch } = (await import('#doc/applications/patch-req/index.js')).returnValid(req)
    await userVisualisations.assertWrite(application, patch)

    // partOf changes are a dedicated write (spec §5); the publication-keys refusal is applied by
    // the fragmentWriteGuard mounted above
    let partOfUpdated: any
    if ('partOf' in patch) {
      partOfUpdated = await fragmentsService.applyPartOfChange('applications', application, patch.partOf ?? null, reqSession(req))
      delete patch.partOf
      if (!Object.keys(patch).length) {
        res.status(200).json(clean(partOfUpdated, reqPublicBaseUrl(req), reqPublicationSite(req)))
        return
      }
    }

    // Strip publicBaseUrl from image URL for multi-domain compatibility
    if (patch.image?.startsWith(reqPublicBaseUrl(req))) {
      patch.image = patch.image.slice(reqPublicBaseUrl(req).length)
    }

    const ctx = { sessionState: reqSessionAuthenticated(req) }
    let patched
    try {
      patched = await service.patchApplication(ctx, partOfUpdated ?? application, patch)
    } catch (err: any) {
      if (err?.message === 'errors.dupSlug') throw httpError(400, req.__('errors.dupSlug'))
      throw err
    }
    res.status(200).json(clean(patched, reqPublicBaseUrl(req), reqPublicationSite(req)))
  }
)

// Change ownership of an application
router.put('/:applicationId/owner', readApplication, permissionMiddleware('delete', 'admin'), async (req, res) => {
  const sessionState = reqSessionAuthenticated(req)

  const application = reqApplication(req)
  usersUtils.normalizeOwner(req.body)
  if (application.partOf) throw i18nHttpError(403, 'errors.fragments.noOwnerChange')
  if (application.originSite) throw httpError(400, 'a user visualisation stays in the account of its author')

  // Must be able to delete the current application, and to create a new one for the new owner to proceed
  // (checked against all the user's memberships, the new owner is rarely the active account)
  if (!permissions.canDoForOwner(req.body, 'applications', 'post', sessionState, true)) return res.status(403).type('text/plain').send(req.__('errors.applications.ownerChangeCreate'))

  // fragments have their parent's owner: they follow it, like they follow its deletion
  const fragments = await fragmentsService.prepareFragmentsOwnerChange('application', application, req.body, sessionState)
  const limitError = await limits.changeOwnerLimitError(application.owner, req.body, fragments.datasets, 1 + fragments.applications.length)
  if (limitError) return res.status(429).type('text/plain').send(req.__('errors.' + limitError))

  const ctx = { sessionState }
  const newPermissions = await permissions.ownerChangePermissions(application as any, req.body)
  await fragmentsService.changeFragmentsOwner(ctx, 'applications', fragments, req.body, newPermissions)
  const patchedApp = await service.changeApplicationOwner(ctx, application, req.body, newPermissions)
  // the application's own attachments count in its owner's storage, not only its dataset fragments
  await updateTotalStorage(application.owner)
  await updateTotalStorage(req.body)
  res.status(200).json(clean(patchedApp, reqPublicBaseUrl(req), reqPublicationSite(req)))
})

// Delete an application configuration
router.delete('/:applicationId', readApplication, permissionMiddleware('delete', 'admin'), async (req, res) => {
  const ctx = { sessionState: reqSessionAuthenticated(req) }
  const application = reqApplication(req)
  if (await binActiveFor(application.owner)) {
    await shelveApplication(ctx.sessionState, application)
  } else {
    // fragments first: a failed fragment deletion leaves a still-consistent parent (spec §6)
    await fragmentsService.deleteFragments(null, ctx, 'application', application.id, application.owner)
    await service.deleteApplication(ctx, application)
  }
  res.sendStatus(204)
})

// Get only the configuration part of the application
const getConfig: express.RequestHandler = async (req, res, next) => {
  // schemaOnly: the configuration form's view (the agents' form tools), without the keys it would strip
  await refreshConfigDatasetsRefs(req as Request, reqApplication(req), false, true, req.query.schemaOnly === 'true')
  res.status(200).send(reqApplication(req).configuration || {})
}
// 2 paths kept for compatibility.. but /config is deprecated because not homogeneous with the structure of the object
router.get('/:applicationId/config', readApplication, permissionMiddleware('readConfig', 'read'), cacheHeaders.resourceBased(), getConfig)
router.get('/:applicationId/configuration', readApplication, permissionMiddleware('readConfig', 'read'), cacheHeaders.resourceBased(), getConfig)

// Update only the configuration part of the application
const writeConfig: express.RequestHandler = async (req, res) => {
  const { returnValid } = await import('#types/app-config/index.js')
  const appConfig = returnValid(req.body)
  const ctx = { sessionState: reqSessionAuthenticated(req) }
  await service.writeApplicationConfig(ctx, reqApplication(req), appConfig)
  res.status(200).json(req.body)
}
router.put('/:applicationId/config', readApplication, permissionMiddleware('writeConfig', 'write'), writeConfig)
router.put('/:applicationId/configuration', readApplication, permissionMiddleware('writeConfig', 'write'), writeConfig)

// Configuration draft management
router.get('/:applicationId/configuration-draft', readApplication, permissionMiddleware('writeConfig', 'read'), cacheHeaders.resourceBased(), async (req, res) => {
  // schemaOnly: the consumer is the config editor (vjsf), which strips fields not in the
  // app schema. Full enrichment caused phantom drafts on mount (diff between server-enriched
  // configDraft and vjsf-normalized editConfig). We keep the refresh for schema-declared keys
  // (e.g. dataset title) but skip extras like slug and non-schema select fields.
  await refreshConfigDatasetsRefs(req as Request, reqApplication(req), true, true, true)
  const application = reqApplication(req)
  res.status(200).send(application.configurationDraft || application.configuration || {})
})
router.put('/:applicationId/configuration-draft', readApplication, permissionMiddleware('writeConfig', 'write'), async (req, res, next) => {
  const { returnValid } = await import('#types/app-config/index.js')
  const appConfig = returnValid(req.body)
  const ctx = { sessionState: reqSessionAuthenticated(req) }
  await service.writeConfigDraft(ctx, reqApplication(req), appConfig)
  res.status(200).json(req.body)
})
router.delete('/:applicationId/configuration-draft', readApplication, permissionMiddleware('writeConfig', 'write'), async (req, res, next) => {
  const ctx = { sessionState: reqSessionAuthenticated(req) }
  await service.deleteConfigDraft(ctx, reqApplication(req))
  res.status(200).json(req.body)
})

router.get('/:applicationId/base-application', readApplication, permissionMiddleware('readBaseApp', 'read'), readBaseApp, cacheHeaders.noCache, async (req, res) => {
  res.send(cleanBaseApp(reqPublicBaseUrl(req), reqBaseApp(req), reqPublicBaseUrl(req), req.query.html as unknown as boolean))
})

// the configuration schema resolved for this application, for a form that runs outside the back-office
router.get('/:applicationId/config-schema', readApplication, permissionMiddleware('readConfig', 'read'), cacheHeaders.noCache, async (req, res) => {
  res.send(await readApplicationConfigSchema(reqApplication(req), reqPublicBaseUrl(req)))
})

router.get('/:applicationId/api-docs.json', readApplication, permissionMiddleware('readApiDoc', 'read'), cacheHeaders.resourceBased(), async (req, res) => {
  const application = reqApplication(req)
  const settings = await mongo.db.collection('settings')
    .findOne({ type: application.owner.type, id: application.owner.id }, { projection: { info: 1 } })
  res.send(applicationAPIDocs(application, (settings && settings.info) || {}, reqPublicBaseUrl(req)))
})

router.get('/:applicationId/status', readApplication, permissionMiddleware('readConfig', 'read'), cacheHeaders.noCache, (req, res) => {
  res.send(reqApplication(req).status)
})

router.get('/:applicationId/journal', readApplication, permissionMiddleware('readJournal', 'read'), cacheHeaders.noCache, async (req, res) => {
  res.json(await service.getApplicationJournal(reqApplication(req)))
})

// Used by applications to declare an error
router.post('/:applicationId/error', readApplication, permissionMiddleware('writeConfig', 'write'), cacheHeaders.noCache, async (req, res) => {
  if (!req.body.message) return res.status(400).type('text/plain').send(req.__('errors.applications.errorMessageRequired'))

  const referer = req.headers.referer || req.headers.referrer
  const draftMode = !!(referer && referer.includes('draft=true'))

  const message = sanitizeHtml(req.body.message)

  await service.declareApplicationError(reqApplication(req), message, draftMode, req.body)
  res.status(204).send()
})

router.get('/:applicationId/capture', readApplication, permissionMiddleware('readCapture', 'read'), cacheHeaders.resourceBased(), async (req, res) => {
  await capture.screenshot(req as Request as RequestWithResource, res)
})
const booleanQuery = (value: unknown, name: string): boolean => {
  if (value === undefined || value === 'false') return false
  if (value === 'true') return true
  throw httpError(400, `query parameter "${name}" must be true or false`)
}

// renders the application as the caller and returns a screenshot with a report of the render (the preview_application agent tool)
router.get('/:applicationId/preview', readApplication, permissionMiddleware('readCapture', 'read'), cacheHeaders.noCache, async (req, res) => {
  // the cheap refusals come before the budget: session, query, configuration
  const session = reqSessionAuthenticated(req)
  const query = req.query as Record<string, unknown>
  const draft = booleanQuery(query.draft, 'draft')
  const fullPage = booleanQuery(query.fullPage, 'fullPage')
  if (query.viewport !== undefined && query.viewport !== 'desktop' && query.viewport !== 'mobile') throw httpError(400, 'query parameter "viewport" must be desktop or mobile')
  assertPreviewConfigured()
  if (!rateLimiting.consume(req, 'appPreviews')) {
    rateLimiting.setRetryAfter(res, rateLimiting.retryAfterMs(req, 'appPreviews'))
    return res.status(429).type('text/plain').send(req.__('errors.exceedRateLimiting'))
  }
  const target = capture.appTargetUrl(reqApplication(req).id, query)
  if (draft) target.searchParams.set('draft', 'true')
  const cookie = await pseudoSessionCookie(session)
  // the application declares the errors only its code can detect by POSTing to <application.href>/error (the
  // route above), capture intercepts them and returns them in its report
  const declaredErrorUrl = `${config.publicUrl}/api/v1/applications/${encodeURIComponent(reqApplication(req).id)}/error`
  const result = await capture.inspect(target.href, cookie, { mobile: query.viewport === 'mobile', fullPage, declaredErrorUrl })
  // outside the draft, an error the render reports sets the application in error, as when an admin opens it
  const declaredErrors = result?.report?.declaredErrors as string[] | undefined
  if (!draft && declaredErrors?.length && permissions.can('applications', reqApplication(req), 'writeConfig', session)) {
    await service.declareApplicationError(reqApplication(req), sanitizeHtml(declaredErrors[0]), false, { message: declaredErrors[0] })
  }
  res.json(result)
})
router.get('/:applicationId/print', readApplication, permissionMiddleware('readPrint', 'read'), cacheHeaders.resourceBased(), async (req, res) => {
  await capture.print(req as Request as RequestWithResource, res)
})

// keys for readonly access to application
router.get('/:applicationId/keys', readApplication, permissionMiddleware('getKeys', 'admin'), async (req, res) => {
  res.send(await service.getApplicationKeys(reqApplication(req).id))
})
router.post('/:applicationId/keys', readApplication, permissionMiddleware('setKeys', 'admin'), async (req, res) => {
  if (reqApplication(req).originSite) throw httpError(400, 'a user visualisation has no application keys')
  validateKeys(req.body)
  const ctx = { sessionState: reqSessionAuthenticated(req) }
  await service.writeApplicationKeys(ctx, reqApplication(req), req.body)
  res.send(req.body)
})

// attachment files
// clamav.ts types middleware with the DOM Response, not express — cast until clamav.ts is fixed (parking lot)
router.post('/:applicationId/attachments', readApplication, permissionMiddleware('postAttachment', 'write'), checkStorage(false), attachments.metadataUpload(), clamav.middleware as unknown as RequestHandler, async (req, res, next) => {
  req.body.size = req.file!.size
  req.body.updatedAt = moment().toISOString()
  await updateStorage(reqApplication(req))
  res.status(200).send(req.body)
})

router.get('/:applicationId/attachments/*attachmentPath', readApplication, permissionMiddleware('downloadAttachment', 'read'), cacheHeaders.noCache, async (req, res, next) => {
  const relFilePath = path.join(...req.params.attachmentPath)
  await downloadFileFromStorage(
    resolvePath(attachmentsDir(reqApplication(req)), relFilePath),
    req, res, { dispositionType: 'inline' })
})

router.delete('/:applicationId/attachments/*attachmentPath', readApplication, permissionMiddleware('deleteAttachment', 'write'), async (req, res, next) => {
  await filesStorage.removeFile(attachmentPath(reqApplication(req), path.join(...req.params.attachmentPath)))
  await updateStorage(reqApplication(req))
  res.status(204).send()
})

router.get('/:applicationId/thumbnail', readApplication, permissionMiddleware('readDescription', 'read'), async (req, res, next) => {
  const application = reqApplication(req)
  if (!application.image) return res.status(404).send("application doesn't have an image")
  await getThumbnail(req, res, application.image)
})

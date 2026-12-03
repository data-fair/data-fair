// Dataset creation, file update (POST/PUT) and draft validate/cancel routes (extracted from router.js, phase 6d)
import type { Router, RequestHandler, Response } from 'express'
import type { Request as DfRequest, Event } from '#types'
import mongo from '#mongo'
import fs from 'fs-extra'
import equal from 'deep-equal'
import slug from 'slugify'
import clone from '@data-fair/lib-utils/clone.js'
import debugModule from 'debug'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import log from '@data-fair/lib-node/log.js'
import { resourceLogFields } from '../../misc/utils/log-fields.ts'
import { reqSession, reqSessionAuthenticated, type SessionStateAuthenticated } from '@data-fair/lib-express'
import config from '#config'
import { readDataset, reqDataset, reqDatasetOptional, reqDatasetFull, checkStorage, lockDataset, setReqDraft, assertWriteBodyPermissions, assertCreateBodyPermissions } from '../middlewares.ts'
import { apiKeyMiddlewareWrite, apiKeyMiddlewareAdmin } from './_common.ts'
import * as permissions from '../../misc/utils/permissions.ts'
import { can } from '../../misc/utils/permissions.ts'
import * as rateLimiting from '../../misc/utils/rate-limiting.ts'
import * as usersUtils from '../../misc/utils/users.ts'
import * as clamav from '../../misc/utils/clamav.ts'
import * as limits from '../../limits/service.ts'
import * as journals from '../../misc/utils/journals.ts'
import * as notifications from '../../misc/utils/notifications.ts'
import * as publicationSites from '../../misc/utils/publication-sites.ts'
import { emit as workerPing } from '../../workers/ping.ts'
import { syncDataset as syncRemoteService } from '../../remote-services/service.ts'
import { createDataset, applyPatch, cancelDraft, deleteDataset, changeDatasetType, typeChangeDependents } from '../service.ts'
import { datasetContext, datasetTypeTargets, type DatasetType } from '@data-fair/data-fair-shared/permissions/operations.ts'
import { countFragments } from '../../fragments/service.ts'
import catalogsPublicationQueue from '../../misc/utils/catalogs-publication-queue.ts'
import filesStorage from '#files-storage'
import { findShelvedRef } from '../../bin/service.ts'
import { whoFromReq } from '../../integrity/who.ts'
import { assertFragmentWriteBody } from '../../fragments/middlewares.ts'
import { preparePatch } from '../utils/patch.ts'
import { initDatasetIndex, switchAlias } from '../es/manage-indices.ts'
import { NEW_INDEX_SHAPE } from '../es/operations.ts'
import * as restDatasetsUtils from '../utils/rest.ts'
import * as uploadUtils from '../utils/upload.ts'
import { updateStorage, updateTotalStorage } from '../utils/storage.ts'
import { clearTaskProgress } from '../utils/task-progress.ts'
import * as datasetUtils from '../utils/index.ts'
import { prepareCustomMetadata } from '../utils/custom-metadata.ts'

const clean = datasetUtils.clean
const debugLimits = debugModule('limits')
const debugCreateDataset = debugModule('create-dataset')

// Create a dataset
const createDatasetRoute = async (req: DfRequest, res: Response) => {
  const db = mongo.db
  const es = req.app.get('es')
  const locale = req.getLocale()
  const sessionState = reqSessionAuthenticated(req)
  const draft = req.query.draft === 'true'

  debugCreateDataset('upload files')
  const files = await uploadUtils.getFiles(req, res) as any[] | undefined
  debugCreateDataset('uploaded files', files)

  try {
    if (files) {
      await clamav.checkFiles(files, sessionState.user)
      debugCreateDataset('clamav check ok')
    }

    req.body = uploadUtils.getFormBody(req.body)
    const { body } = (await import('#doc/datasets/post-req/index.js')).returnValid(req)

    const owner: any = usersUtils.owner(req)
    if (!permissions.canDoForOwner(owner, 'datasets', 'post', sessionState)) {
      throw httpError(403, req.__('errors.missingPermission'))
    }
    // the keys PATCH reserves to the admin operations (read API key, master data, publications...)
    await assertCreateBodyPermissions(owner, body, sessionState)
    if (body.customMetadata) await prepareCustomMetadata(owner, body.customMetadata)
    if ((await limits.remaining(owner)).nbDatasets === 0) {
      debugLimits('exceedLimitNbDatasets/beforeUpload', { owner })
      throw httpError(429, req.__('errors.exceedLimitNbDatasets'))
    }

    // this is kept for retro-compatibility, but we should think of deprecating it
    // self chosen ids are not a good idea
    // there is a reason why we use a unique id generator and a slug system)
    const datasetId = req.params.datasetId as string | undefined
    if (datasetId) {
      if (!datasetId.match(/^[a-z0-9_\\-]+$/)) {
        throw httpError(400, req.__('errors.urlFriendly', { value: datasetId, slug: slug(datasetId, { lower: true, strict: true }) }))
      }
      (body as any).id = datasetId
      // the id or slug of a resource in the bin stays taken: an explicit create must not silently get another one
      if (await findShelvedRef('datasets', owner, datasetId)) throw httpError(409, req.__('errors.shelvedRef'))
    }

    const onClose = (callback: () => void) => res.on('close', callback)
    res.setMaxListeners(100)

    debugCreateDataset('call createDataset')
    const dataset = await createDataset(db, es, locale, sessionState, owner, body, files, draft, onClose)

    if (dataset.isRest && dataset.status === 'finalized') {
      debugCreateDataset('init rest dataset')
      // case where we simply initialize the empty dataset
      // being empty this is not costly and can be performed by the API
      try {
        await restDatasetsUtils.initDataset(dataset)
        const indexName = await initDatasetIndex(dataset)
        await switchAlias(dataset, indexName)
        await restDatasetsUtils.configureHistory(dataset)
      } catch (err) {
        // the dataset is already stored as finalized: do not leave it behind without its index
        await deleteDataset(req.app, dataset)
        throw err
      }
      // the ES index was just built empty by the stamping code -> trivially fully stamped
      // (every doc has _bytes, vacuously true with zero docs), and the invariant holds forever
      // after since every REST write path indexes through the same stamping indexStream
      dataset._esLineBytes = true
      // initDatasetIndex just created a fresh index -> stamp its shape, as the indexer worker does
      dataset._indexShape = NEW_INDEX_SHAPE
      await mongo.datasets.updateOne({ id: dataset.id }, { $set: { _esLineBytes: true, _indexShape: NEW_INDEX_SHAPE } })
      await updateStorage(dataset)
      onClose(() => {
        // this is only to maintain compatibilty, but clients should look for the status in the response
        // and not wait for an event if the dataset is created already finalized
        journals.log('datasets', dataset, { type: 'finalize-end' } as Event).catch(err => {
          log.error('failure when sending finalize-end to journal after rest dataset creation', { code: 'rest-finalize-end-journal', err })
        })
      })
    }
    if (dataset.isMetaOnly) {
      await updateStorage(dataset)
    }

    log.info(`created a dataset ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.create', ...resourceLogFields('datasets', dataset) })

    debugCreateDataset('final steps')
    await journals.log('datasets', dataset, { type: 'dataset-created', href: config.publicUrl + '/dataset/' + dataset.id } as Event)
    await notifications.sendResourceEvent('datasets', dataset, sessionState, 'dataset-created')
    await syncRemoteService(dataset)

    await workerPing('datasets', dataset.id)

    res.status(201).send(clean(req, dataset, draft))
  } catch (err) {
    if (files) {
      for (const file of files) await fs.remove(file.path)
    }
    throw err
  }
}

const updateDatasetRoute = async (req: DfRequest, res: Response) => {
  // deep clone to allow mutation by applyPatch (req.dataset may be an immutable proxy from cache)
  const dataset: any = clone(reqDatasetOptional(req))

  if (!dataset) {
    await createDatasetRoute(req, res)
    return
  }

  // force the file upload middleware to write files in draft directory, as updated datasets always go into draft mode
  setReqDraft(req, true)

  const locale = req.getLocale()
  const sessionState = reqSessionAuthenticated(req)

  const files = await uploadUtils.getFiles(req, res) as any[] | undefined

  try {
    if (files) {
      await clamav.checkFiles(files, sessionState.user)
    }

    req.body = uploadUtils.getFormBody(req.body)

    // this is also done inside preparePatch
    // but in the case of PUT we do it here to tolerate properties usually used at creation time
    for (const key of Object.keys(req.body)) {
      if (equal(req.body[key], dataset[key])) { delete req.body[key] }
    }
    if (req.body.owner && req.body.owner.type === dataset.owner.type && req.body.owner.id === dataset.owner.id) {
      delete req.body.owner
    }

    const patch: any = (await import('#doc/datasets/patch-req/index.js')).returnValid(req).body
    if (patch.customMetadata) await prepareCustomMetadata(dataset.owner, patch.customMetadata, dataset.customMetadata)

    // same fragment write guard as the three other write routes, applied here rather than in the
    // route chain because this route also accepts multipart bodies: `req.body` is only the write
    // body once getFormBody has run just above. Without it `partOf` would flow straight into
    // preparePatch -> applyPatch's $set, bypassing the owner-change gate, the parent validation
    // and the derived-ACL replacement of applyPartOfChange (spec §5).
    assertFragmentWriteBody(patch, dataset, false)

    // the per key checks of PATCH (read API key, master data, publications, exports): the route
    // chain only checked writeData. On the changed keys only, the unchanged ones were dropped above
    assertWriteBodyPermissions(dataset, patch, sessionState, permissions.reqBypassPermissions(req))

    // TODO: do not use always as default value when the dataset is public or published ?
    const canBreak = can('datasets', dataset, 'writeDescriptionBreaking', reqSession(req))
    let draftValidationMode
    if (reqDatasetFull(req).status === 'draft') {
      draftValidationMode = 'never'
    } else {
      if (req.query.draft === 'true') {
        if ((patch.schema ?? dataset.schema).find((f: any) => f['x-refersTo'] === 'http://schema.org/DigitalDocument')) draftValidationMode = 'never'
        else draftValidationMode = 'compatible'
      } else {
        draftValidationMode = req.query.draft ?? 'always'
      }
    }

    if (!['never', 'always', 'compatible', 'compatibleOrCancel'].includes(draftValidationMode)) throw httpError(400, `unknown value for draft validation mode ${draftValidationMode}`)
    if (!canBreak && draftValidationMode === 'always') throw httpError(403, 'draft mode "always" is not permitted')

    const { removedRestProps, attemptMappingUpdate, isEmpty } = await preparePatch(req.app, patch, dataset, sessionState, locale, draftValidationMode, files)
      .catch(err => {
        if (err.code !== 11000) throw err
        throw httpError(400, req.__('errors.dupSlug'))
      })

    if (!isEmpty) {
      await publicationSites.applyPatch(dataset, { ...dataset, ...patch }, sessionState, 'datasets')
      await applyPatch(dataset, patch, removedRestProps, attemptMappingUpdate, whoFromReq(req))

      log.info(`updated dataset ${dataset.slug} (${dataset.id}) keys ${JSON.stringify(Object.keys(patch))}`, { code: 'df.datasets.update', ...resourceLogFields('datasets', dataset) })

      const draft = !!dataset.draftReason
      await notifications.send({
        ...notifications.eventTexts(`datasets.${draft ? 'draft-' : ''}patched-properties`, { title: dataset.title, full: `${dataset.title} (${dataset.slug})` }, { keys: Object.keys(patch).join(', ') }),
        topic: {
          key: `data-fair:dataset${draft ? '-draft' : ''}-patched-properties:${dataset.id}`
        },
        sender: dataset.owner,
        resource: { type: 'dataset', title: dataset.title, id: dataset.id }
      }, sessionState)

      if (files) {
        await journals.log('datasets', dataset, { type: 'data-updated' } as Event)
        // No propagation to virtual parents here: file uploads create a draft on the child,
        // so the data isn't visible to virtual parents yet. Propagation runs from service.ts
        // validateDraft once the draft has been merged into the main collection.
        const i18nKey = `data-updated-${dataset.isRest ? 'rest' : 'file'}`
        await notifications.sendResourceEvent('datasets', dataset, sessionState, 'data-updated', { i18nKey })
      }
      await syncRemoteService(dataset)
    }
  } catch (err) {
    if (files) {
      for (const file of files) await fs.remove(file.path)
    }
    throw err
  }

  res.status(200).json(clean(req, dataset))
}

// Change the type of a dataset in place, keeping its id, metadata and history
const changeTypeRoute = async (req: DfRequest, res: Response) => {
  const datasetFull: any = reqDatasetFull(req)
  const sessionState = reqSessionAuthenticated(req)
  const dryRun = req.query.dryRun === 'true'

  const files = await uploadUtils.getFiles(req, res) as any[] | undefined
  try {
    if (files) await clamav.checkFiles(files, sessionState.user)
    const datasetFile = files?.find(f => f.fieldname === 'file' || f.fieldname === 'dataset')
    const attachmentsFile = files?.find(f => f.fieldname === 'attachments')
    const target = uploadUtils.getFormBody(req.body)?.type as DatasetType

    const ctx = datasetContext(datasetFull)
    if (!datasetTypeTargets(ctx).includes(target)) throw httpError(400, req.__('errors.datasets.changeType.unsupported'))
    if (target === 'file' && !datasetFile && !dryRun) throw httpError(400, req.__('errors.datasets.changeType.fileRequired'))
    if (target !== 'file' && files?.length) throw httpError(400, req.__('errors.datasets.changeType.noFile'))
    if (!ctx.isMetaOnly) {
      if (datasetFull.status !== 'finalized' || datasetFull.draft) throw httpError(409, req.__('errors.datasets.changeType.notFinalized'))
      // the integrity chains of file and REST datasets do not carry over to another type
      if (datasetFull.integrity?.active) throw httpError(409, req.__('errors.datasets.changeType.integrity'))
    }
    // line attachments of a file dataset are not laid out as those of a REST dataset
    if (ctx.isFile && target === 'rest' && datasetFull.schema?.some((p: any) => p['x-refersTo'] === 'http://schema.org/DigitalDocument')) {
      throw httpError(409, req.__('errors.datasets.changeType.attachments'))
    }
    // a file or REST dataset cannot be the parent of dataset fragments
    if (await countFragments('dataset', datasetFull.id)) throw httpError(409, req.__('errors.datasets.changeType.hasFragments'))

    const dependents = await typeChangeDependents(datasetFull, target)
    if (dryRun) {
      res.status(200).json(dependents)
      return
    }
    if (dependents.blocking) throw httpError(409, req.__('errors.datasets.changeType.dependents'))

    const { dataset, from } = await changeDatasetType({ sessionState }, datasetFull, target, datasetFile, attachmentsFile, whoFromReq(req))

    await journals.log('datasets', dataset, { type: 'type-changed' } as Event)
    await notifications.sendResourceEvent('datasets', dataset, sessionState, 'type-changed', { i18nKey: `type-changed-${from}-${target}` })
    catalogsPublicationQueue.updatePublication(dataset.id)
    await syncRemoteService(dataset)
    if (target === 'metaOnly') await updateTotalStorage(dataset.owner)

    res.status(200).json(clean(req, dataset))
  } catch (err) {
    if (files) {
      for (const file of files) await filesStorage.removeFile(file.path)
    }
    throw err
  }
}

export const registerWriteRoutes = (router: Router) => {
  router.post('/:datasetId/type', lockDataset(), readDataset({ noCache: true }), apiKeyMiddlewareAdmin, rateLimiting.middleware, permissions.middleware('changeType', 'admin'), checkStorage(true, true), changeTypeRoute as unknown as RequestHandler)

  router.post('', apiKeyMiddlewareWrite, rateLimiting.middleware, checkStorage(true, true), createDatasetRoute as unknown as RequestHandler)

  router.post('/:datasetId', lockDataset(), readDataset({ acceptedStatuses: ['finalized', 'error'], acceptMissing: true }), apiKeyMiddlewareWrite, rateLimiting.middleware, permissions.middleware('writeData', 'write', null, true), checkStorage(true, true), updateDatasetRoute as unknown as RequestHandler)
  router.put('/:datasetId', lockDataset(), readDataset({ acceptedStatuses: ['finalized', 'error'], acceptMissing: true }), apiKeyMiddlewareWrite, rateLimiting.middleware, permissions.middleware('writeData', 'write', null, true), checkStorage(true, true), updateDatasetRoute as unknown as RequestHandler)

  // validate the draft
  // TODO: apply different permission if draft has breaking changes or not
  router.post('/:datasetId/draft', readDataset({ acceptedStatuses: ['finalized'], alwaysDraft: true }), apiKeyMiddlewareWrite, rateLimiting.middleware, permissions.middleware('validateDraft', 'write'), lockDataset(), async (req, res, next) => {
    const dataset: any = clone(reqDataset(req))
    const sessionState = reqSession(req)

    if (!reqDatasetFull(req).draft) {
      return res.status(409).send(req.__('errors.datasets.notDraft'))
    }

    const patch = { status: 'validated', validateDraft: true }
    await applyPatch(dataset, patch, undefined, undefined, whoFromReq(req))
    await journals.log('datasets', dataset, { type: 'draft-validated', data: 'validation manuelle' } as Event)
    await notifications.sendResourceEvent('datasets', dataset, sessionState as SessionStateAuthenticated, 'validated', { localizedParams: { fr: { cause: 'validation manuelle' }, en: { cause: 'manual validation' } } })
    log.info(`validated dataset draft ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.validateDraft', ...resourceLogFields('datasets', dataset) })

    return res.send(clean(req as DfRequest, dataset))
  })

  // cancel the draft
  router.delete('/:datasetId/draft', readDataset({ acceptedStatuses: ['draft', 'finalized', 'error'], alwaysDraft: true }), apiKeyMiddlewareWrite, rateLimiting.middleware, permissions.middleware('cancelDraft', 'write'), lockDataset(), async (req, res, next) => {
    const dataset: any = clone(reqDataset(req))
    const sessionState = reqSession(req)
    const datasetFull: any = clone(reqDatasetFull(req))

    if (datasetFull.status === 'draft') {
      return res.status(409).send(req.__('errors.datasets.cancelInitialDraft'))
    }
    if (!datasetFull.draft) {
      return res.status(409).send(req.__('errors.datasets.notDraft'))
    }
    const patch = { draft: null }
    await cancelDraft(dataset)
    await applyPatch(datasetFull, patch, undefined, undefined, whoFromReq(req))
    // the draft may have left a failed task progress (e.g. unicity error during indexing);
    // no worker will run on the dataset after the cancellation, so clear it here
    await clearTaskProgress(dataset.id)
    // NOTE: the original call passed a stray 5th `sessionState` arg that journals.log (4 params) ignored;
    // dropped here as a behavior-preserving no-op (parking lot: verify draft-cancelled journal context)
    await journals.log('datasets', dataset, { type: 'draft-cancelled' } as Event, false)

    log.info(`cancelled dataset draft ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.cancelDraft', ...resourceLogFields('datasets', dataset) })
    await notifications.sendResourceEvent('datasets', dataset, sessionState as SessionStateAuthenticated, 'cancelled')

    await updateStorage(datasetFull)

    return res.send(clean(req as DfRequest, datasetFull))
  })
}

import { notShelved } from '../bin/operations.ts'
import config from '#config'
import mongo from '#mongo'
import debugLib from 'debug'
import moment from 'moment'
import log from '@data-fair/lib-node/log.js'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { ownerLogFields, resourceLogFields } from '../misc/utils/log-fields.ts'
import memoize from 'memoizee'
import equal from 'deep-equal'
import * as findUtils from '../misc/utils/find.ts'
import * as permissions from '../misc/utils/permissions.ts'
import * as datasetUtils from './utils/index.ts'
import * as restDatasetsUtils from './utils/rest.ts'
import { validateDraftAlias, deleteIndex, updateDatasetMapping } from './es/manage-indices.ts'
import { assertKnownProjection } from '../projections/registry.ts'
import * as webhooks from '../misc/utils/webhooks.ts'
import { send as sendNotification, sendResourceEvent, propagateDataUpdatedToVirtualParents } from '../misc/utils/notifications.ts'
import catalogsPublicationQueue from '../misc/utils/catalogs-publication-queue.ts'
import { updateStorage, updateTotalStorage } from './utils/storage.ts'
import { dir, filePath, fullFilePath, originalFilePath, attachmentsDir, metadataAttachmentsDir, cancelledDraftDiagnosticFilePath, loadingDir, dataFilesDir } from './utils/files.ts'
import { fixConcepts, getSchemaBreakingChanges, checkSchemaKeys } from './utils/data-schema.ts'
import { checkConstraints, dateCoherenceProps, dateCoherenceViolation } from './utils/constraints.ts'
import { getExtensionKey, prepareExtensions, prepareExtensionsSchema, checkExtensions } from './utils/extensions.ts'
import { indexAndCompletenessPatch } from './utils/completeness.ts'
import { scoredFields } from '#types/metadata-completeness.ts'
import { RESPONSE_EXCLUDED_FIELD_NAMES, assignIndexFields, mergeIndexUpdate } from '../misc/utils/text-search/index.ts'
import { datasetsTextSearch, datasetsStats } from '../misc/utils/text-search/collections.ts'
import assertImmutable from '../misc/utils/assert-immutable.ts'
import { curateDataset, titleFromFileName } from './utils/index.ts'
import { computeModified } from './utils/compute-modified.ts'
import { getDatasetCacheKey, datasetFreshnessProjection, isCachedDatasetFresh } from './operations.ts'
import { datasetContext, datasetTypeOf, permissionsForDatasetContext, type DatasetType } from '@data-fair/data-fair-shared/permissions/operations.ts'
import * as integrityOps from '../integrity/operations.ts'
import { anchorDataset } from '../integrity/relay.ts'
import * as virtualDatasetsUtils from './utils/virtual.ts'
import * as fragmentsService from '../fragments/service.ts'
import { syncDataset as syncRemoteService } from '../remote-services/service.ts'
import { partOfListFilter } from '../fragments/operations.ts'
import i18n from 'i18n'
import filesStorage from '#files-storage'
import type { Db } from 'mongodb'
import type { Client } from '@elastic/elasticsearch'
import type { SessionState, SessionStateAuthenticated } from '@data-fair/lib-express'
import type { VirtualDataset, Permission } from '#types'
import { isRestDataset } from '#types/dataset/index.ts'
import type { Locale } from '../../i18n/utils.ts'
import { i18nHttpError } from '../misc/utils/i18n-errors.ts'

// thin re-export: fragments/service.ts targets this module rather than datasets/utils/index.ts
// directly (cross-module imports target service.ts/operations.ts/types.ts, see code-conventions.md §2)
export { mergeDraft } from './utils/index.ts'

const debugMasterData = debugLib('master-data')

const filterFields = {
  concepts: 'schema.x-refersTo',
  'short-concept': 'schema.x-concept.id',
  'field-type': 'schema.type',
  'field-format': 'schema.format',
  children: 'virtual.children',
  services: 'extensions.remoteService',
  status: 'status',
  draftStatus: 'draft.status',
  topics: 'topics.id',
  publicationSites: 'publicationSites',
  requestedPublicationSites: 'requestedPublicationSites',
  spatial: 'spatial',
  keywords: 'keywords',
  title: 'title'
}
const facetFields = {
  ...filterFields,
  topics: 'topics',
  conformsTo: 'conformsTo',
  customMetadata: 'customMetadata'
}
const sumsFields = { count: 'count' }
const nullFacetFields = ['publicationSites']
const fieldsMap = {
  filename: 'originalFile.name',
  ids: 'id',
  id: 'id',
  slugs: 'slug',
  slug: 'slug',
  rest: 'isRest',
  virtual: 'isVirtual',
  metaOnly: 'isMetaOnly',
  ...filterFields
}

export const findDatasets = async (db: Db, locale: string, publicationSite: any, publicBaseUrl: string, reqQuery: Record<string, string>, sessionState: SessionState, options: { catalogMode?: boolean, extraFilters?: any[] } = {}) => {
  const explain: Record<string, number> | false | undefined = reqQuery.explain === 'true' && sessionState.user && (sessionState.user.isAdmin || sessionState.user.asAdmin) && {}
  const datasets = db.collection('datasets')

  // shelved datasets (bin) are absent from every listing, results, count, facets and sums
  const extraFilters: any[] = [notShelved]
  if (options.extraFilters) extraFilters.push(...options.extraFilters)
  if (reqQuery.bbox === 'true') {
    extraFilters.push({ bbox: { $ne: null } })
  }
  if (reqQuery.queryable === 'true') {
    extraFilters.push({ isMetaOnly: { $ne: true } })
    extraFilters.push({ finalizedAt: { $ne: null } })
  }
  if (reqQuery.masterData) {
    const features = reqQuery.masterData.split(',').filter(f => f === 'virtualDatasets' || f === 'standardSchema')
    if (!features.length) throw httpError(400, 'masterData accepts virtualDatasets or standardSchema')
    extraFilters.push({ $or: features.map(f => ({ [`masterData.${f}.active`]: true })) })
    // listed to the owner and the organizations it is shared with, or to all once a superadmin allows it
    const account = sessionState.account
    const visibility: any[] = [{ 'masterData.visibleToAll': true }]
    if (account) {
      visibility.push({ 'owner.type': account.type, 'owner.id': account.id })
      if (account.type === 'organization') visibility.push({ 'masterData.shareOrgs.id': account.id })
    }
    extraFilters.push({ $or: visibility })
  }

  if (reqQuery.file === 'true') extraFilters.push({ file: { $exists: true } })
  if (reqQuery.type) {
    const typeFilters = []
    for (const type of reqQuery.type.split(',')) {
      if (type === 'file') typeFilters.push({ file: { $exists: true } })
      if (type === 'rest') typeFilters.push({ isRest: true })
      if (type === 'virtual') typeFilters.push({ isVirtual: true })
      if (type === 'metaOnly') typeFilters.push({ isMetaOnly: true })
    }
    if (typeFilters.length) extraFilters.push({ $or: typeFilters })
  }

  // fragments are reached from their parent, not from the catalog (spec §4)
  const partOfFilter = partOfListFilter(reqQuery)
  if (partOfFilter) extraFilters.push(partOfFilter)

  // the api exposed on a secondary domain should not be able to access resources outside of the owner account
  if (publicationSite) {
    if (options.catalogMode) {
      extraFilters.push({ publicationSites: `${publicationSite.type}:${publicationSite.id}` })
    } else {
      // master-data datasets are cross-domain reference data and must remain reachable
      // from a per-domain back-office (as virtual-dataset children or initFrom source); the
      // read permissions of the session still apply on top of this filter
      extraFilters.push({
        $or: [
          { 'owner.type': publicationSite.owner.type, 'owner.id': publicationSite.owner.id },
          { 'masterData.virtualDatasets.active': true },
          { 'masterData.standardSchema.active': true }
        ]
      })
    }
  }

  // Integrity breaches are surfaced under the existing `error` status filter without mutating the
  // dataset's real `status` (a breached dataset stays `finalized`). Build the result/count query from a
  // reqQuery copy with `status` removed, then OR the breach condition in. facetsQuery/sumsQuery below keep
  // using the original reqQuery + extraFilters so the generic facet machinery is unaffected.
  const reqQueryForResults = { ...reqQuery }
  let statusBreachOr: any | undefined
  if (reqQuery.status && reqQuery.status.split(',').includes('error')) {
    delete reqQueryForResults.status
    statusBreachOr = {
      $or: [
        { status: { $in: reqQuery.status.split(',') } },
        { 'integrity.lastCheck.status': 'breach' },
        // an altered trail is as alarming as a data breach: same error-filter surfacing
        { 'integrity.lastCheck.trail.status': 'altered' }
      ]
    }
  }
  // catalogMode is the only mode whose publication-site filter is a strict owner equality;
  // otherwise foreign-owned master-data datasets are in the result set and must be counted too.
  const ownerScope = findUtils.ownerScopeOf(reqQuery, publicationSite, { siteOwnerOnly: options.catalogMode })
  // a term no document the caller may list contains counts as unknown, see StatsProvider.get
  const plan = reqQuery.q ? await datasetsTextSearch.plan(reqQuery.q, datasetsStats, ownerScope, { $or: permissions.filter(sessionState, 'datasets') }) : null
  // A query whose every term is unknown must return NOTHING, never an unfiltered list.
  const textFilter = reqQuery.q ? (plan ? datasetsTextSearch.matchFilter(plan) : { _id: null }) : undefined

  const query = findUtils.query(reqQueryForResults, locale, sessionState, 'datasets', fieldsMap, false, extraFilters, textFilter)
  if (statusBreachOr) (query.$and ||= []).push(statusBreachOr)
  const rawSort = findUtils.sort(reqQuery.sort || (!reqQuery.q && '-createdAt') || '', reqQuery.q, datasetsTextSearch.sortSpec())
  // Sort on `modified` is transparently rewritten to the indexed `_modified` field
  // which fuses modified | dataUpdatedAt | updatedAt (see compute-modified.ts).
  // Rebuild to preserve key ordering — Mongo applies sort keys in insertion order.
  const sort: Record<string, any> = {}
  for (const [k, v] of Object.entries(rawSort)) {
    sort[k === 'modified' ? '_modified' : k] = v
  }
  const project = findUtils.project(reqQuery.select, ['_modified', '_searchText', ...RESPONSE_EXCLUDED_FIELD_NAMES], reqQuery.raw === 'true')
  const [skip, size] = findUtils.pagination(reqQuery)

  const t0 = Date.now()
  const countPromise = reqQuery.count !== 'false' && datasets.countDocuments(query).then(res => {
    if (explain) explain.countMS = Date.now() - t0
    return res
  })
  // a text filter must run uncollated or it COLLSCANs — see findUtils.resultsOptions
  const resultsOptions = findUtils.resultsOptions(textFilter)
  // Only pay for $addFields + $sort-by-expression when the score is actually read (relevance sort).
  // An explicit ?sort= never reads _score, so keep the plain find() path for it.
  const relevanceSorted = !!plan && !reqQuery.sort
  const resultsPromise = size > 0 && (relevanceSorted
    ? datasets.aggregate([
      { $match: query },
      { $addFields: { _score: datasetsTextSearch.scoreExpression(plan) } },
      { $sort: sort },
      { $skip: skip },
      { $limit: size },
      { $project: project }
    ], resultsOptions).toArray()
    : datasets.find(query, resultsOptions).limit(size).skip(skip).sort(sort).project(project).toArray()
  ).then(res => {
    if (explain) explain.resultsMS = Date.now() - t0
    return res
  })
  const facetsPromise = reqQuery.facets && datasets.aggregate(findUtils.facetsQuery(reqQuery, sessionState, 'datasets', facetFields, filterFields, nullFacetFields, extraFilters, textFilter)).toArray().then(res => {
    if (explain) explain.facetsMS = Date.now() - t0
    return res
  })
  const sumsPromise = reqQuery.sums && datasets
    .aggregate(findUtils.sumsQuery(reqQuery, sessionState, 'datasets', sumsFields, filterFields, extraFilters, textFilter)).toArray()
    .then(sumsResponse => {
      const res = sumsResponse[0] || {}
      for (const field of reqQuery.sums.split(',')) {
        res[field] = res[field] || 0
      }
      if (explain) explain.sumsMS = Date.now() - t0
      return res
    })
  const [count, results, facets, sums] = await Promise.all([countPromise, resultsPromise, facetsPromise, sumsPromise])
  const response: Record<string, any> = {}
  if (countPromise) response.count = count
  if (resultsPromise) response.results = results
  else response.results = []
  if (facetsPromise) response.facets = findUtils.parseFacets(facets, nullFacetFields)
  if (sumsPromise) response.sums = sums
  const t1 = Date.now()
  if (explain) {
    explain.cleanMS = Date.now() - t1
    response.explain = explain
  }
  return response
}

type AcceptedStatuses = string[] | ((body: any, dataset: any) => string[] | null)

export const getDataset = async (datasetId: string, publicationSite: string, mainPublicationSite: string, useDraft: boolean | undefined, fillDescendants: boolean | undefined, acceptInitialDraft: boolean | undefined, db: Db, _acceptedStatuses?: AcceptedStatuses, reqBody?: any): Promise<{ dataset?: any, datasetFull?: any }> => {
  let dataset: any, datasetFull: any
  for (let i = 0; i < config.datasetStateRetries.nb; i++) {
    dataset = await findUtils.getByUniqueRef(publicationSite, mainPublicationSite, {}, 'dataset', datasetId)
    if (!dataset) return { }
    datasetFull = { ...dataset }

    // in draft mode the draft is automatically merged and all following operations use dataset.draftReason to adapt
    if (useDraft && dataset.draft) {
      Object.assign(dataset, dataset.draft)
      if (!dataset.draft.finalizedAt) delete dataset.finalizedAt
      if (!dataset.draft.bbox) delete dataset.bbox
    }
    delete dataset.draft

    const acceptedStatuses = typeof _acceptedStatuses === 'function' ? _acceptedStatuses(reqBody, dataset) : _acceptedStatuses

    let isStatusOk = false
    if (acceptedStatuses) isStatusOk = acceptedStatuses.includes('*') || acceptedStatuses.includes(dataset.status)
    else isStatusOk = acceptInitialDraft || dataset.status !== 'draft'

    if (isStatusOk) {
      if (fillDescendants && dataset.isVirtual) {
        // `_indexShape` lets query-time routing (resolveWordsAggField) branch per descendant
        // without a second mongo round trip
        dataset.descendants = await virtualDatasetsUtils.descendants(dataset, ['_indexShape'])
      }
      if (dataset.schema) {
        for (const prop of dataset.schema) {
          if (prop['x-refersTo'] === null) delete prop['x-refersTo']
          if (prop.separator === null) delete prop.separator
        }
      }
      return !_acceptedStatuses ? assertImmutable({ dataset, datasetFull }, `dataset ${dataset.id}`) : { dataset, datasetFull }
    }

    // dataset found but not in proper state.. wait a little while
    await new Promise(resolve => setTimeout(resolve, config.datasetStateRetries.interval))
  }
  throw i18nHttpError(409, 'errors.datasets.badState', { status: String(dataset?.status) })
}

export const memoizedGetDataset = memoize(getDataset, {
  profileName: 'getDataset',
  promise: true,
  // custom normalizer: publicationSite/mainPublicationSite are objects that the default
  // primitive normalizer would collapse to "[object Object]" — see getDatasetCacheKey.
  // It also restricts the key to the first 6 args (ignoring db, acceptedStatuses, reqBody).
  normalizer: getDatasetCacheKey,
  max: 10000,
  maxAge: 1000 * 30 // 30s
})

/**
 * Like getDataset but validates the memoized cache with a lightweight updatedAt check.
 * This avoids full MongoDB reads when the dataset hasn't changed, while still guaranteeing freshness.
 * Returns cached results directly when fresh (protected by assertImmutable in dev/test).
 */
export const getDatasetFresh = async (datasetId: string, publicationSite: string, mainPublicationSite: string, useDraft: boolean | undefined, fillDescendants: boolean | undefined, acceptInitialDraft: boolean | undefined, db: Db, _acceptedStatuses?: AcceptedStatuses, reqBody?: any): Promise<{ dataset?: any, datasetFull?: any }> => {
  // first try the memoized cache
  const cached = await memoizedGetDataset(datasetId, publicationSite, mainPublicationSite, useDraft, fillDescendants, acceptInitialDraft, db, _acceptedStatuses, reqBody)
  if (!cached.dataset) {
    // cache says not found — but is the cache stale? Do a lightweight check
    const fresh = await db.collection('datasets').findOne({ _uniqueRefs: datasetId, ...notShelved }, { projection: { updatedAt: 1, _id: 0 } })
    if (!fresh) return cached // dataset really doesn't exist
    // dataset exists but cache missed it — do a full read
    return getDataset(datasetId, publicationSite, mainPublicationSite, useDraft, fillDescendants, acceptInitialDraft, db, _acceptedStatuses, reqBody)
  }

  // cache has a result — check if it's still fresh via a lightweight query
  const fresh = await db.collection('datasets').findOne({ id: cached.dataset.id, ...notShelved }, { projection: datasetFreshnessProjection(useDraft) })
  if (!fresh) return {} // dataset was deleted

  if (!isCachedDatasetFresh(cached.datasetFull, fresh, useDraft)) {
    return getDataset(datasetId, publicationSite, mainPublicationSite, useDraft, fillDescendants, acceptInitialDraft, db, _acceptedStatuses, reqBody)
  }

  // cache is fresh — return cached result directly (assertImmutable proxy guards against mutations in dev/test)
  return cached
}

/** The fields of a first load of data from a file, at creation and at a change of type. */
const fileLoadFields = (datasetFile: any, attachmentsFile: any | undefined, by: { id: string }, date: string) => ({
  status: 'created',
  dataUpdatedBy: by,
  dataUpdatedAt: date,
  loaded: {
    dataset: {
      md5: datasetFile.md5,
      name: datasetFile.originalname,
      size: datasetFile.size,
      mimetype: datasetFile.mimetype,
      explicitEncoding: datasetFile.explicitEncoding,
      normalizeOptions: datasetFile.normalizeOptions
    },
    attachments: !!attachmentsFile
  }
})

const restWithDefaults = (rest: any = {}) => ({ ...rest, primaryKeyMode: rest.primaryKeyMode || 'sha256', indiceMode: rest.indiceMode || 'timestamp3' })

export const createDataset = async (db: Db, es: Client, locale: string, sessionState: SessionStateAuthenticated, owner: any, body: any, files: any[] | undefined, draft: boolean, onClose: (callback: () => void) => void): Promise<any> => {
  const datasetFile = files?.find(f => f.fieldname === 'file' || f.fieldname === 'dataset')
  const attachmentsFile = files?.find(f => f.fieldname === 'attachments')

  if ([!!datasetFile, body.isVirtual, body.isRest, body.isMetaOnly].filter(b => b).length > 1) {
    throw i18nHttpError(400, 'errors.datasets.multipleTypes')
  }

  if (body.projection) assertKnownProjection(body.projection)

  const dataset = { ...body }
  dataset.owner = owner
  const date = new Date().toISOString()
  dataset.createdAt = dataset.updatedAt = date
  dataset.createdBy = dataset.updatedBy = { id: sessionState.user.id }
  dataset.permissions = []
  dataset.schema = dataset.schema || []
  // a client-supplied schema is the one place a key that corrupts the ES mapping (a dot, a leading
  // _) can enter data-fair — checked before prepareExtensionsSchema below, which adds the
  // legitimately dotted extension keys. Virtual schemas are derived from the children.
  if (!body.isVirtual) checkSchemaKeys(dataset.schema, [], dataset.analysis?.escapeKeyAlgorithm)
  if (dataset.extensions) {
    prepareExtensions(locale, dataset.extensions)
    await checkExtensions(await datasetUtils.extendedSchema(db, dataset, false), dataset.extensions)
    dataset.schema = await prepareExtensionsSchema(dataset.schema, dataset.extensions)
  }
  await fixConcepts(dataset, dataset.schema)
  if (dataset.constraints?.length) {
    checkConstraints(await datasetUtils.extendedSchema(db, dataset), dataset.constraints, dataset)
  }
  curateDataset(dataset)
  permissions.initResourcePermissions(dataset)
  if (dataset.partOf) {
    // a fragment carries the ACL derived from its parent, never the creation defaults (spec §3.7)
    dataset.permissions = (await fragmentsService.preparePartOf('datasets', dataset, dataset.partOf, sessionState)).permissions
  }

  if (dataset.initFrom) {
    dataset.initFrom.role = permissions.getOwnerRole(dataset.owner, sessionState)
    if (dataset.initFrom.role && dataset.owner.department) {
      dataset.initFrom.department = sessionState.account.department ?? '-'
    }
  }

  if (datasetFile) {
    dataset.title = dataset.title || titleFromFileName(datasetFile.originalname)
    const filePatch: any = fileLoadFields(datasetFile, attachmentsFile, dataset.updatedBy, dataset.updatedAt)
    if (draft) {
      dataset.status = 'draft'
      filePatch.draftReason = { key: 'file-new', message: 'Nouveau jeu de données chargé en mode brouillon', validationMode: 'never' }
      dataset.draft = filePatch
    } else {
      Object.assign(dataset, filePatch)
    }
  } else if (body.isVirtual) {
    if (!body.title) throw i18nHttpError(400, 'errors.datasets.virtualTitleRequired')
    if (attachmentsFile) throw i18nHttpError(400, 'errors.datasets.virtualNoAttachments')
    dataset.virtual = dataset.virtual || { children: [] }
    // readability is checked first (by the schema preparation): the box error names the child
    const virtualPatch = await virtualDatasetsUtils.prepareVirtualDatasetPatch(dataset)
    await virtualDatasetsUtils.assertAddedChildrenOpen(dataset.owner, dataset.virtual.children)
    dataset.schema = virtualPatch.schema
    if (virtualPatch.attachmentsAsImage) dataset.attachmentsAsImage = true
    else if (virtualPatch.attachmentsAsImage === null) delete dataset.attachmentsAsImage
    if (dataset.initFrom) {
      dataset.status = 'created'
    } else {
      dataset.status = 'indexed'
    }
  } else if (body.isRest) {
    if (!body.title) throw i18nHttpError(400, 'errors.datasets.restTitleRequired')
    if (attachmentsFile) throw i18nHttpError(400, 'errors.datasets.restNoAttachments')
    dataset.rest = restWithDefaults(dataset.rest)
    dataset.schema = dataset.schema || []
    if (dataset.initFrom) {
      // case where we go through the full workers sequence
      dataset.status = 'created'
    } else {
      // case where we simply initialize the empty dataset
      // being empty this is not costly and can be performed by the API
      dataset.schema = await datasetUtils.extendedSchema(db, dataset)
      dataset.finalizedAt = (new Date()).toISOString()
      dataset.status = 'finalized'
    }
  } else if (body.isMetaOnly) {
    if (!body.title) throw i18nHttpError(400, 'errors.datasets.metaOnlyTitleRequired')
    if (attachmentsFile) throw i18nHttpError(400, 'errors.datasets.virtualNoAttachments')
  } else if (dataset.initFrom && dataset.initFrom.parts.includes('data')) {
    // case of a file dataset initialized from master data
    if (draft) {
      dataset.status = 'draft'
      dataset.draft = {
        status: 'created',
        draftReason: { key: 'file-new', message: 'Nouveau jeu de données chargé en mode brouillon', validationMode: 'never' }
      }
    } else {
      dataset.status = 'created'
    }
  } else {
    throw i18nHttpError(400, 'errors.datasets.initRequired')
  }

  dataset._modified = computeModified(dataset)
  assignIndexFields(dataset, await indexAndCompletenessPatch(dataset))
  const insertedDatasetFull = await datasetUtils.insertWithId(db, dataset, onClose)
  const insertedDataset = datasetUtils.mergeDraft(insertedDatasetFull)

  if (datasetFile) {
    await filesStorage.removeDir(datasetUtils.loadingDir(insertedDataset))
    await filesStorage.moveFromFs(datasetFile.path, datasetUtils.loadedFilePath(insertedDataset))
    if (attachmentsFile) {
      await filesStorage.moveFromFs(attachmentsFile.path, datasetUtils.loadedAttachmentsFilePath(insertedDataset))
    }
  }
  if (dataset.extensions) debugMasterData(`POST dataset ${dataset.id} (${insertedDataset.slug}) with extensions by ${sessionState.user.name} (${sessionState.user.id})`, insertedDataset.extensions)
  if (dataset.masterData) debugMasterData(`POST dataset ${dataset.id} (${insertedDataset.slug}) with masterData by ${sessionState.user.name} (${sessionState.user.id})`, insertedDataset.masterData)

  return insertedDataset
}

export const deleteDataset = async (app: any, dataset: any) => {
  const db = mongo.db
  // terminal trail revision (integrity round 3, §S2): the trail of an enrolled dataset must end
  // with a signed-off 'delete' revision, or the daily scope audit reads the aging-out tail as an
  // out-of-band disarm. Written BEFORE any destructive step (revision-first ordering — the
  // benign crash residue is a delete revision with a still-live dataset, self-healed by the
  // checker; the reverse residue is indistinguishable from the alarm-kill attack). A store
  // outage therefore blocks deleting an enrolled dataset: fail-loud, retry later.
  if (dataset.integrity?.active && !dataset.draftReason) {
    await anchorDataset(dataset, { operation: 'delete', origin: 'superadmin' }, { force: true })
  }
  try {
    await filesStorage.removeDir(dir(dataset))
  } catch (err) {
    log.warn('error while deleting dataset draft directory', { code: 'dataset-delete-dir', err })
  }
  if (dataset.isRest) {
    try {
      await restDatasetsUtils.deleteDataset(dataset)
    } catch (err) {
      log.warn('error while removing mongodb collection for REST dataset', { code: 'dataset-delete-rest-collection', err })
    }
  }

  await db.collection('datasets').deleteOne({ id: dataset.id })
  // a draft view shares the id of its published dataset, which is not being deleted here
  if (!dataset.draftReason) await virtualDatasetsUtils.detachFromVirtualParents(dataset.id)
  await db.collection('journals').deleteOne({ type: 'dataset', id: dataset.id })

  // notify catalogs that the dataset has been deleted
  catalogsPublicationQueue.deletePublication(dataset.id)

  if (!dataset.isVirtual) {
    try {
      await deleteIndex(dataset)
    } catch (err) {
      log.warn('error while deleting dataset indexes and alias', { code: 'dataset-delete-index', err })
    }
    if (!dataset.draftReason) {
      await updateStorage(dataset, { deleted: true })
    }
  }
}

/**
 * The full deletion of a dataset (the DELETE route without bin, and the bin purge): its fragments
 * first (a failed fragment deletion leaves a still-consistent parent), the dataset itself (and
 * its draft), the remote service sync and the owner's storage totals.
 * `dataset` may be a draft view, `datasetFull` is the stored document. The purge runs without a
 * session and with `notify: false` (the deletion was notified at shelving time).
 */
export const deleteDatasetAndFragments = async (ctx: { sessionState?: SessionStateAuthenticated }, dataset: any, datasetFull: any, opts: { notify?: boolean } = {}) => {
  await fragmentsService.deleteFragments(null, ctx, 'dataset', dataset.id, dataset.owner, opts)

  await deleteDataset(null, dataset)
  if (dataset.draftReason && datasetFull.status !== 'draft') {
    await deleteDataset(null, datasetFull)
  }

  log.info(`dataset deleted ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.delete', ...resourceLogFields('datasets', dataset) })
  if (opts.notify !== false && ctx.sessionState) {
    await sendResourceEvent('datasets', datasetFull, ctx.sessionState, 'delete')
  }

  await syncRemoteService({ ...datasetFull, masterData: null })
  await updateTotalStorage(datasetFull.owner)
}

/**
 * Transfer a dataset to newOwner. `dataset` may be a draft view (?draft=true), `datasetFull` is the stored
 * document. `fragmentPermissions` is given for a fragment, whose ACL is derived from its parent's new ACL
 * rather than reset. The caller checks permissions and quotas, and recomputes the storage totals.
 */
export const changeDatasetOwner = async (ctx: { sessionState: SessionStateAuthenticated }, dataset: any, datasetFull: any, newOwner: any, fragmentPermissions?: Permission[]) => {
  const { sessionState } = ctx
  const patch: any = {
    owner: newOwner,
    updatedBy: { id: sessionState.user.id },
    updatedAt: moment().toISOString()
  }

  const sameOrg = dataset.owner.type === 'organization' && dataset.owner.type === newOwner.type && dataset.owner.id === newOwner.id
  if (sameOrg && !dataset.owner.department && newOwner.department) {
    // moving from org root to a department, we keep the publicationSites
  } else {
    patch.publicationSites = []
  }
  if (!sameOrg && newOwner.publications) {
    patch.publications = []
  }

  patch.permissions = fragmentPermissions ?? await permissions.ownerChangePermissions(dataset, newOwner)

  // owner.name/owner.departmentName are indexed fields, and the permissions the search-text guard reads
  // were just rewritten: recompute rather than carry the old owner's terms across the transfer.
  // the stored document, not the draft-merged one (?draft=true)
  const indexedDataset = { ...datasetFull, owner: patch.owner, permissions: patch.permissions }
  // the score follows the new owner's settings
  const changeOwnerUpdate: any = mergeIndexUpdate({ $set: patch }, await indexAndCompletenessPatch(indexedDataset))
  const patchedDataset: any = await mongo.db.collection('datasets')
    .findOneAndUpdate({ id: dataset.id }, changeOwnerUpdate, { returnDocument: 'after' })

  // Move all files: the published version and a pending draft each have their own directory, move
  // both whichever of the two views the transfer was requested on
  for (const draftReason of [undefined, 'draft']) {
    const srcDir = dir({ id: dataset.id, owner: dataset.owner, draftReason })
    const dstDir = dir({ id: dataset.id, owner: patchedDataset.owner, draftReason })
    if (srcDir === dstDir || !await filesStorage.pathExists(srcDir)) continue
    try {
      await filesStorage.moveDir(srcDir, dstDir)
    } catch (err) {
      log.warn('error while moving dataset directory', { code: 'dataset-move-dir', err })
    }
  }

  const arrowStr = `${dataset.owner.name} (${dataset.owner.type}:${dataset.owner.id}) -> ${patch.owner.name} (${patch.owner.type}:${patch.owner.id})`
  const eventLogMessage = `changed dataset owner ${dataset.slug} (${dataset.id}), ${arrowStr}`

  log.info(eventLogMessage, { code: 'df.datasets.changeOwnerFrom', ...resourceLogFields('datasets', dataset) })
  log.info(eventLogMessage, { code: 'df.datasets.changeOwnerTo', ...resourceLogFields('datasets', dataset), ...ownerLogFields(patch.owner) })
  const event = {
    title: 'Changement de propriétaire d\'un jeu de données',
    body: `${dataset.title} (${dataset.slug}), ${arrowStr}`,
    topic: {
      key: `data-fair:dataset-change-owner:${dataset.id}`
    },
    resource: { type: 'dataset', title: dataset.title, id: dataset.id },
    sender: { ...dataset.owner, role: 'admin' }
  }
  await sendNotification(event, sessionState)
  await sendNotification({ ...event, sender: { ...patch.owner, role: 'admin' } }, sessionState)

  await syncRemoteService(patchedDataset)
  return patchedDataset
}

// the fields that only describe data: a dataset going back to metadata only loses them all
const dataFields = ['isRest', 'rest', 'file', 'originalFile', 'loaded', 'status', 'finalizedAt', 'errorStatus', 'errorRetry', 'dataUpdatedAt', 'dataUpdatedBy', 'primaryKey', 'count', 'bbox', 'timePeriod', 'timeZone', 'projection', 'constraints', 'extensions', 'masterData', 'exports', 'hasFiles', 'attachmentsAsImage', 'analysis', 'previews', 'readApiKey', 'esWarning', 'nonBlockingValidation', '_partialRestStatus', '_needsHistorizingLines', '_esLineBytes', '_indexShape', '_esCopyToSearch', '_esIgnoredKeywordFields']

/** The datasets that use this dataset's data: a change of type towards metadata only is refused while they exist. */
export const typeChangeDependents = async (datasetId: string) => ({
  virtualParents: await mongo.datasets.countDocuments({ 'virtual.children': datasetId, ...notShelved }),
  masterDataConsumers: await mongo.datasets.countDocuments({ 'extensions.remoteService': 'dataset:' + datasetId, ...notShelved })
})

// the creation options a type change accepts, per target: the same keys as POST /datasets
const typeChangeOptionKeys: Record<DatasetType, string[]> = {
  file: ['attachmentsAsImage', 'analysis'],
  rest: ['rest', 'schema', 'attachmentsAsImage'],
  metaOnly: []
}
export type TypeChangeOptions = { rest?: any, schema?: any[], attachmentsAsImage?: boolean, analysis?: any }

/** The options of a type change, checked as the body of a dataset creation; null when a key does not apply to the target. */
export const typeChangeOptions = async (from: DatasetType | null, target: DatasetType, body: Record<string, any>): Promise<TypeChangeOptions | null> => {
  const { type, ...options } = body
  // a file changed into a REST dataset keeps its own columns
  const allowed = typeChangeOptionKeys[target].filter(key => !(key === 'schema' && from !== 'metaOnly'))
  if (Object.keys(options).some(key => !allowed.includes(key))) return null
  const valid = (await import('#doc/datasets/post-req/index.js')).returnValid({ body: options }).body as TypeChangeOptions
  if (valid.schema) checkSchemaKeys(valid.schema, [])
  return valid
}

/**
 * Change the type of a dataset in place. Towards file or REST, the document goes back to `created`, as
 * a new dataset of that type would, and the workers run the usual pipeline from there (from a file, the
 * initializer copies the dataset's own lines into the REST collection, then drops the file). Towards
 * metadata only, the data is removed here. The caller checks permissions and preconditions; for 'file'
 * the uploaded file is already in the dataset's loading directory.
 */
export const changeDatasetType = async (ctx: { sessionState: SessionStateAuthenticated }, datasetFull: any, target: DatasetType, options: TypeChangeOptions, datasetFile: any | undefined, attachmentsFile: any | undefined, who?: integrityOps.WhoHint) => {
  const { sessionState } = ctx
  const from = datasetTypeOf(datasetContext(datasetFull))
  const date = moment().toISOString()
  const $set: any = {
    updatedBy: { id: sessionState.user.id },
    updatedAt: date
  }
  const $unset: any = {}
  if (target === 'metaOnly') {
    $set.isMetaOnly = true
    $set.schema = []
    for (const key of dataFields) $unset[key] = ''
  } else {
    $set.status = 'created'
    $unset.isMetaOnly = ''
  }
  if (options.attachmentsAsImage) $set.attachmentsAsImage = true
  if (target === 'file') {
    Object.assign($set, fileLoadFields(datasetFile, attachmentsFile, $set.updatedBy, date))
    if (options.analysis) $set.analysis = options.analysis
  } else if (target === 'rest') {
    $set.isRest = true
    $set.rest = restWithDefaults(options.rest)
    if (options.schema) $set.schema = options.schema
    if (from === 'file') {
      $set.initFrom = { dataset: datasetFull.id, parts: ['schema', 'data'], role: 'admin', ...(datasetFull.owner.department ? { department: datasetFull.owner.department } : {}) }
    }
  }
  const converted: any = { ...datasetFull, ...$set }
  for (const key of Object.keys($unset)) delete converted[key]
  $set.permissions = permissionsForDatasetContext(datasetFull.permissions ?? [], datasetContext(converted))
  converted.permissions = $set.permissions

  const update: any = mergeIndexUpdate({ $set, $unset }, await indexAndCompletenessPatch(converted))
  if (datasetFull.integrity?.active) integrityOps.stampHistorize(update, { operation: 'changeType', origin: 'user', ...(who ? { who } : {}) })
  const patchedDataset: any = await mongo.db.collection('datasets')
    .findOneAndUpdate({ id: datasetFull.id }, update, { returnDocument: 'after' })

  if (target === 'metaOnly') {
    if (from === 'rest') await restDatasetsUtils.deleteDataset(datasetFull)
    await deleteIndex(datasetFull)
    for (const d of [loadingDir(datasetFull), dataFilesDir(datasetFull), attachmentsDir(datasetFull)]) {
      await filesStorage.removeDir(d)
    }
    await updateStorage(patchedDataset)
  }

  log.info(`changed dataset type ${datasetFull.slug} (${datasetFull.id}), ${from} -> ${target}`, { code: 'df.datasets.changeType', ...resourceLogFields('datasets', datasetFull) })
  return { dataset: patchedDataset, from }
}

export const applyPatch = async (dataset: any, patch: any, removedRestProps?: any[], attemptMappingUpdate?: boolean, who?: integrityOps.WhoHint) => {
  if (patch.extensions) debugMasterData(`PATCH dataset ${dataset.id} (${dataset.slug}) extensions`, dataset.extensions, patch.extensions)
  if (patch.masterData) debugMasterData(`PATCH dataset ${dataset.id} (${dataset.slug}) masterData`, dataset.masterData, patch.masterData)

  const db = mongo.db

  if (isRestDataset(dataset) && 'constraints' in patch) {
    // a newly-added dateCoherence constraint must never be applied against violating
    // data (same guarantee as the unique partial index): scan the live rows once,
    // BEFORE configureConstraintIndexes so a rejection leaves the index set untouched.
    // This also runs BEFORE the removed-extension $unset below: a combined PATCH that both
    // removes an extension and adds a violating dateCoherence constraint must reject with
    // the dataset (and its extension columns) left untouched, not wipe the columns first.
    const newDateCoherence = (patch.constraints ?? []).some((c: any) => c.type === 'dateCoherence')
    const oldDateCoherence = (dataset.constraints ?? []).some((c: any) => c.type === 'dateCoherence')
    if (newDateCoherence && !oldDateCoherence) {
      const props = dateCoherenceProps((patch.schema ?? dataset.schema) ?? [])
      if (props) {
        const { startProp, endProp } = props
        const c = restDatasetsUtils.collection(dataset)
        let n = 0
        const cursor = c.find({ _deleted: false, [startProp.key]: { $exists: true }, [endProp.key]: { $exists: true } })
          .project({ [startProp.key]: 1, [endProp.key]: 1 })
        for await (const line of cursor) {
          if (++n % 100 === 0) await new Promise(resolve => setImmediate(resolve))
          const coherenceError = dateCoherenceViolation(line[startProp.key], line[endProp.key], startProp, endProp, config.defaultTimeZone)
          if (coherenceError) {
            throw i18nHttpError(400, 'errors.datasets.dateCoherenceExistingLines', { detail: coherenceError })
          }
        }
      }
    }
    await restDatasetsUtils.configureConstraintIndexes({ ...dataset, ...patch })
  }

  if (patch.extensions && dataset.isRest && dataset.extensions) {
    // TODO: check extension type (remoteService or exprEval)
    const removedExtensions = dataset.extensions.filter((e: any) => {
      if (e.type === 'remoteService') return !patch.extensions.find((pe: any) => pe.type === 'remoteService' && e.remoteService === pe.remoteService && e.action === pe.action)
      if (e.type === 'exprEval') return !patch.extensions.find((pe: any) => pe.type === 'exprEval' && e.property?.key === pe.property?.key)
      return false
    })
    if (removedExtensions.length) {
      debugMasterData(`PATCH on dataset removed some extensions ${dataset.id} (${dataset.slug})`, removedExtensions)
      const unset: Record<string, ''> = {}
      for (const e of removedExtensions) {
        if (e.type === 'remoteService') unset[getExtensionKey(e)] = ''
        if (e.type === 'exprEval') unset[e.property?.key] = ''
      }
      await restDatasetsUtils.collection(dataset).updateMany({},
        { $unset: unset }
      )
    }
  }

  if (removedRestProps && removedRestProps.length) {
    // some property was removed in rest dataset, trigger full re-indexing
    const unset = removedRestProps.reduce<Record<string, ''>>((a, df) => { a[df.key] = ''; return a }, {})
    // a removed non-underscore property changes every line's covered body: on an enrolled
    // dataset this legitimate rewrite must re-anchor the lines or the next check would read
    // them all as out-of-band edits. Hint FIRST (the historizeLines worker discovers stamped
    // lines through the dataset-level hint), then the stamp merged into the same line write.
    const coveredRemoved = removedRestProps.some((df) => !df.key.startsWith('_'))
    if (dataset.integrity?.active && coveredRemoved) {
      await db.collection('datasets').updateOne({ id: dataset.id }, { $set: { _needsHistorizingLines: true } })
      const context = patch._needsHistorizing?.context ?? { operation: 'update', origin: 'user', ...(who ? { who } : {}) }
      await restDatasetsUtils.collection(dataset).updateMany({},
        { $unset: unset, $set: { _needsHistorizing: { context } } })
    } else {
      await restDatasetsUtils.collection(dataset).updateMany({}, { $unset: unset })
    }
  }

  if (attemptMappingUpdate) {
    try {
      // this method will routinely throw errors
      // we just try in case elasticsearch considers the new mapping compatible
      // so that we might optimize and reindex only when necessary
      // must be emitted from the REAL dataset with only its schema replaced: a synthetic
      // `{ id, schema }` loses `draftReason` (aliasName would target the published index),
      // `_indexShape` and the fields extendedSchema derives calculated columns from.
      // `dataset` is still pre-patch here, so it doubles as the old-side definition.
      await updateDatasetMapping({ ...dataset, schema: patch.schema }, dataset)
      patch.status = 'indexed'
    } catch (err) {
      // generated ES mappings are not compatible, trigger full re-indexing
    }
  }

  // no need to update individual extensions, dataset will be reindexed entirely
  if (patch.status && patch.status !== 'indexed' && patch.status !== 'finalized' && patch.extensions) {
    for (const e of patch.extensions) {
      delete e.needsUpdate
    }
  }

  if (patch.status && patch.status !== 'error') {
    patch.errorStatus = null
    patch.errorRetry = null
  }

  // Recompute _modified whenever any of the three source dates is in the patch
  if ('modified' in patch || 'dataUpdatedAt' in patch || 'updatedAt' in patch) {
    patch._modified = computeModified({ ...dataset, ...patch })
  }

  // _terms/_pos/_len derive from every configured indexed field — far more than the schema that
  // _searchText derives from. Derive the trigger from the definition itself: a hardcoded list here
  // would silently go stale the next time a field is added to the definition. Skipped for drafts —
  // the fields describe the published dataset. Kept out of `patch`: the write routes report
  // Object.keys(patch) to the user as the fields they modified.
  const INDEXED_TOP_LEVEL = new Set(
    Object.keys(datasetsTextSearch.definition.fields).map(path => path.split('.')[0])
  )
  // the completeness score is recomputed with the index, so its metadata trigger it too
  const touchesIndexedContent = Object.keys(patch).some(key => INDEXED_TOP_LEVEL.has(key)) ||
    [...scoredFields, 'customMetadata'].some(key => key in patch) ||
    !!patch.schema || !!patch.permissions
  const searchIndexUpdate = touchesIndexedContent && !dataset.draftReason && !patch.draftReason
    ? await indexAndCompletenessPatch({ ...dataset, ...patch })
    : undefined

  Object.assign(dataset, patch)

  // if (!dataset.draftReason) await datasetUtils.updateStorage(dataset)

  // integrity outbox (spec §4): a patch touching covered metadata fields must be anchored.
  // Draft-prefixed patches land under the excluded `draft` subtree and are not anchored — they
  // only carry the attribution forward to the anchor written when the draft is validated (below).
  // Plain-$set of the sub-doc can overwrite a concurrently written stamp between our read and
  // this write — accepted narrow window, both stamps only meant "re-anchor" (fail-loud recovery).
  // A REST dataset mid its extend/index/finalize partial-update pipeline (_partialRestStatus,
  // already merged into `dataset` above, still truthy after this patch) settles covered fields
  // (e.g. `schema`, recomputed at every index-lines pass) more than once before the pipeline
  // concludes — auto-stamping here on every interim touch would momentarily make the resource
  // match both the dataset-level historize task and whichever pipeline task (finalize/
  // indexLines/extend) is about to run next. finalize.ts always stamps explicitly (and clears
  // _partialRestStatus in that same write) once the pipeline settles, so defer to it rather than
  // anchoring every interim covered-key touch along the way.
  if (dataset.integrity?.active && !patch._needsHistorizing && !dataset._partialRestStatus) {
    // preserve a stamp already pending on the doc rather than overwriting its context: a stamp
    // only means "re-anchor", and the pending context is the more specific one — e.g. the
    // pipeline-routed restore rides its 'restore' context through a full REST reindex, whose
    // index-lines pass re-patches `schema` (covered) and would otherwise downgrade it to this
    // generic update/user context before finalize gets to preserve it
    const context = { operation: 'update', origin: 'user', ...(who ? { who } : {}) }
    if (dataset.draftReason) {
      // A draft write is never anchored itself (the stamp lands under the excluded `draft`
      // subtree, which the relay's task filter — a top-level `_needsHistorizing` — never matches).
      // But the anchor written when the draft is validated describes exactly these bytes, and its
      // attribution has to come from somewhere: finalize preserves `_needsHistorizing` across the
      // draft merge, so stamping here is what carries the uploader through to that anchor. Without
      // it, finalize falls back to its anonymous `origin: 'worker'` context and every file update
      // on an enrolled dataset reads as an internal write, attributed to nobody.
      // Gated on `who`: only the route layer passes it (workers never do), so this stamps a user's
      // draft write and stays out of the way of the pipeline's own interim draft patches.
      // `patch.draftReason` means THIS write is the one opening the draft (a file upload): a stamp
      // pending on the published doc belongs to an earlier, unrelated write that the relay will
      // anchor on its own — never borrow its attribution for these new bytes.
      if (who) patch._needsHistorizing = (patch.draftReason ? undefined : (dataset as any)._needsHistorizing) ?? { context }
    } else if (integrityOps.coveredPatchKeys(patch).length) {
      patch._needsHistorizing = (dataset as any)._needsHistorizing ?? { context }
    }
  }

  // if the dataset is in draft mode all patched values are stored in the draft state
  if (dataset.draftReason) {
    const draftPatch: Record<string, any> = {}
    for (const key of Object.keys(patch)) {
      draftPatch['draft.' + key] = patch[key]
    }
    patch = draftPatch
  }

  const mongoPatch: { $set?: Record<string, any>, $unset?: Record<string, any> } = {}
  for (const key of Object.keys(patch)) {
    if (patch[key] === null) {
      mongoPatch.$unset = mongoPatch.$unset || {}
      mongoPatch.$unset[key] = true
    } else {
      mongoPatch.$set = mongoPatch.$set || {}
      mongoPatch.$set[key] = patch[key]
    }
  }
  if (searchIndexUpdate) {
    mergeIndexUpdate(mongoPatch, searchIndexUpdate)
    assignIndexFields(dataset, searchIndexUpdate)
  }
  await db.collection('datasets').updateOne({ id: dataset.id }, mongoPatch)

  if (!dataset.draftReason && !patch.status && patch.schema) {
    // if the schema changed without triggering a worker we might need to actualize virtual datasets schemas too
    // a shelved parent is left alone: no patch, hence no catalog update, for a deleted dataset
    for await (const virtualDataset of db.collection('datasets').find({ 'virtual.children': dataset.id, ...notShelved })) {
      try {
        const virtualPatch = await virtualDatasetsUtils.prepareVirtualDatasetPatch(virtualDataset as unknown as VirtualDataset)
        if ('attachmentsAsImage' in virtualPatch || !equal(virtualPatch.schema, virtualDataset.schema)) {
          await applyPatch(virtualDataset, { ...virtualPatch, updatedAt: patch.updatedAt })
        }
      } catch (err) {
        // the parent virtual dataset may have become invalid (a conflict introduced by this very
        // patch, another child deleted or not shared anymore...): don't fail this dataset's own
        // patch for it, the parent will surface the error at its next finalization or query
        log.error('failed to synchronize the schema of a virtual dataset', { code: 'virtual-schema-sync', err })
      }
    }
  }
}

// synchronize the list of application references stored in dataset.extras.applications
// used for quick access to capture, and default sorting in dataset pages
export const syncApplications = async (datasetId: string) => {
  const dataset = await mongo.datasets.findOne({ id: datasetId }, { projection: { owner: 1, extras: 1 } })
  if (!dataset) return
  const applications = await mongo.applications
    .find({
      'owner.type': dataset.owner.type,
      'owner.id': dataset.owner.id,
      ...notShelved,
      // deprecated href based relation
      // 'configuration.datasets.href': config.publicUrl + '/api/v1/datasets/' + datasetId
      'configuration.datasets.id': datasetId
    })
    .project({ id: 1, slug: 1, updatedAt: 1, _id: 0 })
    .toArray()
  // extras is genuinely untyped extension content ({ [k]: unknown }); the applications ref list shape
  const applicationsExtras = ((dataset.extras?.applications as { id: string }[] | undefined) || [])
    .map(appExtra => applications.find(app => app.id === appExtra.id))
    .filter((appExtra): appExtra is typeof applications[number] => !!appExtra)
  for (const app of applications) {
    if (!applicationsExtras.find(appExtra => appExtra.id === app.id)) {
      applicationsExtras.push(app)
    }
  }
  await mongo.datasets
    .updateOne({ id: datasetId }, { $set: { 'extras.applications': applicationsExtras } })
}

export const validateDraft = async (dataset: any, datasetFull: any, patch: any) => {
  Object.assign(datasetFull.draft, patch)
  const datasetDraft = datasetUtils.mergeDraft({ ...datasetFull })

  const draftPatch = { ...datasetFull.draft }
  if (datasetFull.draft.dataUpdatedAt) {
    draftPatch.dataUpdatedAt = draftPatch.updatedAt
    draftPatch.dataUpdatedBy = draftPatch.updatedBy ?? draftPatch.dataUpdatedBy
  }
  delete draftPatch.status
  delete draftPatch.finalizedAt
  delete draftPatch.draftReason
  delete draftPatch.bbox
  delete draftPatch.storage
  delete draftPatch.validateDraft
  Object.assign(patch, draftPatch)
  patch.draft = null
  const patchedDataset = { ...datasetFull, ...patch }

  if (datasetFull.file) {
    webhooks.trigger('datasets', patchedDataset, { type: 'data-updated' }, null)
    await sendResourceEvent('datasets', patchedDataset, 'data-fair-worker', 'data-updated', { i18nKey: 'data-updated-file' })
    await propagateDataUpdatedToVirtualParents(patchedDataset, 'data-fair-worker', { i18nKey: 'data-updated-file' })

    // reuse the canonical compatibility check (strips innocuous props like description/title/enum)
    // so this path matches the router PATCH behaviour.
    if (!datasetUtils.schemasFullyCompatible(datasetFull.schema, patchedDataset.schema, true)) {
      await sendResourceEvent('datasets', patchedDataset, 'data-fair-worker', 'structure-updated', { extra: { patch: 'schema' } })
    }

    const breakingChanges = getSchemaBreakingChanges(datasetFull.schema, patchedDataset.schema, false, false)
    if (breakingChanges.length) {
      const breakingChangesDesc = i18n.getLocales().reduce<Record<string, Record<string, string>>>((a, locale) => {
        let msg = i18n.__({ phrase: 'hasBreakingChanges', locale }, { title: patchedDataset.title })
        for (const breakingChange of breakingChanges) {
          msg += '\n' + i18n.__({ phrase: 'breakingChanges.' + breakingChange.type, locale }, { key: breakingChange.key })
        }
        a[locale] = { breakingChanges: msg }
        return a
      }, {})
      const i18nKey = breakingChanges.length === 1 ? 'breaking-change' : 'breaking-changes'
      webhooks.trigger('datasets', patchedDataset, {
        type: 'breaking-change',
        body: breakingChangesDesc
      })
      await sendResourceEvent('datasets', patchedDataset, 'data-fair-worker', 'breaking-change', { i18nKey, localizedParams: breakingChangesDesc as Record<Locale, Record<string, string>> })
    }
  }

  if (await filesStorage.pathExists(attachmentsDir(datasetDraft))) {
    await filesStorage.removeDir(attachmentsDir(patchedDataset))
    await filesStorage.moveDir(attachmentsDir(datasetDraft), attachmentsDir(patchedDataset))
  }

  if (await filesStorage.pathExists(metadataAttachmentsDir(datasetDraft))) {
    await filesStorage.removeDir(metadataAttachmentsDir(patchedDataset))
    await filesStorage.moveDir(metadataAttachmentsDir(datasetDraft), metadataAttachmentsDir(patchedDataset))
  }

  // replace originalFile
  const draftOriginalFilePath = originalFilePath(datasetDraft)
  const newOriginalFilePath = originalFilePath(patchedDataset)
  const oldOriginalFilePath = datasetFull.originalFile && originalFilePath(datasetFull)
  if (patchedDataset.originalFile && patchedDataset.originalFile.name !== patchedDataset.file?.name) {
    await filesStorage.moveFile(draftOriginalFilePath, newOriginalFilePath)
  }
  if (oldOriginalFilePath && datasetFull.originalFile.name !== datasetFull.file?.name && newOriginalFilePath !== oldOriginalFilePath) {
    await filesStorage.removeFile(oldOriginalFilePath)
  }

  // replace extended file
  const draftFullFilePath = fullFilePath(datasetDraft)
  const newFullFilePath = fullFilePath(patchedDataset)
  const oldFullFilePath = datasetFull.file && fullFilePath(datasetFull)
  const hasFullFile = await filesStorage.fileExists(draftFullFilePath)
  if (hasFullFile) {
    await filesStorage.moveFile(draftFullFilePath, newFullFilePath)
  }
  if (oldFullFilePath && (!hasFullFile || newFullFilePath !== oldFullFilePath)) {
    await filesStorage.removeFile(oldFullFilePath)
  }

  // replace file
  const draftFilePath = filePath(datasetDraft)
  const newFilePath = filePath(patchedDataset)
  const oldFilePath = datasetFull.file && filePath(datasetFull)
  await filesStorage.moveFile(draftFilePath, newFilePath)
  if (oldFilePath && newFilePath !== oldFilePath) {
    await filesStorage.removeFile(oldFilePath)
  }

  // a previous contribution to this dataset may have left a cancelled-draft
  // diagnostic; now that a contribution succeeded it is stale, remove it
  const staleCancelledDiagnostic = cancelledDraftDiagnosticFilePath(patchedDataset)
  if (await filesStorage.fileExists(staleCancelledDiagnostic)) {
    await filesStorage.removeFile(staleCancelledDiagnostic)
    // the now-removed file was referenced by a past draft-cancelled event; clear
    // its hasDiagnosticFile flag so the UI stops offering a download that 404s
    await mongo.db.collection('journals').updateOne(
      { type: 'dataset', id: patchedDataset.id, 'owner.type': patchedDataset.owner.type, 'owner.id': patchedDataset.owner.id },
      { $unset: { 'events.$[stale].hasDiagnosticFile': '' } },
      { arrayFilters: [{ 'stale.type': 'draft-cancelled', 'stale.hasDiagnosticFile': true }] }
    )
  }

  await validateDraftAlias(dataset)
  await filesStorage.removeDir(dir(datasetDraft))
}

export const cancelDraft = async (dataset: any) => {
  await filesStorage.removeDir(dir(dataset))
  await deleteIndex(dataset)
}

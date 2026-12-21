import config from '#config'
import mongo from '#mongo'
import filesStorage from '#files-storage'
import crypto from 'node:crypto'
import fs from 'fs-extra'
import path from 'path'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { ajv, errorsText, localize } from '@data-fair/data-fair-shared/ajv.js'
import { nanoid } from 'nanoid'
import pump from '../../misc/utils/pipe.ts'
import multer from 'multer'
import mime from 'mime-types'
import { Readable, Transform, Writable } from 'stream'
import moment from 'moment'
import crc from 'crc'
import stableStringify from 'fast-json-stable-stringify'
import memoize from 'memoizee'
import LinkHeader from 'http-link-header'
import unzipper from 'unzipper'
import resolvePath from 'resolve-path'
import dayjs from 'dayjs'
import duration from 'dayjs/plugin/duration.js'
import * as storageUtils from './storage.ts'
import * as extensionsUtils from './extensions.ts'
import { extensionOwnedKeys } from '../../integrity/lines-operations.ts'
import * as findUtils from '../../misc/utils/find.ts'
import * as fieldsSniffer from './fields-sniffer.ts'
import { transformFileStreams, formatLine } from './data-streams.ts'
import { writeWithIndiceRetry } from './indice-retry.ts'
import { attachmentPath, dataDir, isSafeLineAttachmentId, lsAttachments, tmpDir } from './files.ts'
import { stripTransientLineFlags } from './line-flags.ts'
import { timestamp3Indice, timestamp4Indice, indiceTickSize, reserveIndices, indiceRetryDelay } from './line-indice.ts'
import { blockingValidationErrors } from '../operations.ts'
import { jsonSchema } from './data-schema.ts'
import { aliasName } from '../es/commons.ts'
import { CONSTRAINT_INDEX_PREFIX, unicityViolationMessage, dateCoherenceProps, dateCoherenceViolation } from './constraints.ts'
import indexStream from '../es/index-stream.ts'
import { initDatasetIndex, switchAlias } from '../es/manage-indices.ts'
import { NEW_INDEX_SHAPE } from '../es/operations.ts'
import { tabularTypes } from './types.ts'
import log from '@data-fair/lib-node/log.js'
import { resourceLogFields } from '../../misc/utils/log-fields.ts'
import type { DatasetLineAction, DatasetLine, RestDataset, DatasetInternal, DatasetLineRevision, RestActionsSummary, HistorizeContextHint, WhoHint } from '#types'
import { whoFromReq } from '../../integrity/who.ts'
import type { NextFunction, Response, RequestHandler } from 'express'
import { reqSession, reqSessionAuthenticated, reqUserAuthenticated, type Account, type SessionStateAuthenticated } from '@data-fair/lib-express'
import type { ValidateFunction } from 'ajv'
import type { RequestWithRestDataset, UniqueConstraint } from '#types/dataset/index.ts'
import type { AnyBulkWriteOperation, Collection, Filter, UpdateFilter } from 'mongodb'
import iterHits from '../es/iter-hits.ts'
import { pipeline } from 'node:stream/promises'
import { isInFilesStorage } from '../../files-storage/utils.ts'
import { computeModified } from './compute-modified.ts'
import { defineReqContext, reqRestDataset, reqLinesOwnerOptional, reqResource, reqResourceType, reqBypassPermissions } from '../../misc/utils/req-context.ts'
import { can } from '../../misc/utils/permissions.ts'
import * as journals from '../../misc/utils/journals.ts'
import { reqPublicBaseUrl } from '../../misc/utils/public-base-url.ts'
import { i18nHttpError } from '../../misc/utils/i18n-errors.ts'

type Operation = {
  _id: string,
  _action: string,
  body: any,
  fullBody: any,
  filter: { _id: string },
  _status?: number,
  _error?: string,
  _warning?: string
}

dayjs.extend(duration)

// module-local request context: set by the fixFormBody middleware, read by the
// createOrUpdateLine/patchLine handlers when they assemble the manageAttachment context.
// No legacyProp: nothing outside this module touches it.
const restFixedFormBody = defineReqContext<boolean>('restFixedFormBody')
const setReqFixedFormBody = restFixedFormBody.set
const reqFixedFormBodyOptional = restFixedFormBody.getOptional

// one spreadsheet conversion at a time in the API process: each one holds a thread of the libuv pool shared with fs, zlib and crypto
let sheetToCsvQueue: Promise<unknown> = Promise.resolve()

const actions = ['create', 'update', 'createOrUpdate', 'patch', 'delete']

function cleanLine (line: DatasetLine) {
  stripTransientLineFlags(line)
  delete line._deleted
  delete line._action
  delete line._error
  delete line._hash
  return line
}

const destination: multer.DiskStorageOptions['destination'] = async (req, file, cb) => {
  try {
    await fs.ensureDir(tmpDir)
    cb(null, tmpDir)
  } catch (err) {
    cb(err as Error, '')
  }
}

const filename: multer.DiskStorageOptions['filename'] = async (req, file, cb) => {
  try {
    const uid = nanoid()
    // creating empty file before streaming seems to fix some weird bugs with NFS
    await fs.ensureFile(path.join(tmpDir, uid))
    cb(null, uid)
  } catch (err) {
    cb(err as Error, '')
  }
}

const padISize = (config.mongo.maxBulkOps - 1).toString().length
// cf https://github.com/puckey/pad-number/blob/master/index.js
const padI = (i: number, padSize = padISize) => {
  const str = i.toString()
  return new Array((padSize - str.length) + 1).join('0') + str
}

const md5File = async (filePath: string) => {
  const hash = crypto.createHash('md5')
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

export const uploadAttachment = multer({
  defParamCharset: 'utf8',
  storage: multer.diskStorage({ destination, filename })
}).single('attachment')

export const fixFormBody: RequestHandler = (req, res, next) => {
  if (req.body?._body) {
    req.body = JSON.parse(req.body._body)
    setReqFixedFormBody(req, true)
  }
  next()
}

// a unique name, never the client's file name: these directories are shared by every request, so
// two uploads of "attachments.zip" overwrote each other (possibly across datasets and owners), and
// the worker extracted whichever came last. The client's name stays in file.originalname.
const tmpUploadName = (originalname: string) => {
  const ext = path.extname(originalname ?? '')
  return nanoid() + (/^\.[a-z0-9]{1,10}$/i.test(ext) ? ext : '')
}

// store tmp files but in the shared files storage, not tmp directory because they will be accessed by workers later on
const tmpSharedStorage = {
  async _handleFile (req: any, file: any, cb: (err?: any, file?: any) => void) {
    try {
      // attachments are stored in the shared files storage as they will be extracted from
      if (file.fieldname === 'attachments') {
        const destination = path.join(dataDir, 'shared-tmp')
        const filename = tmpUploadName(file.originalname)
        const finalPath = path.join(destination, filename)
        await filesStorage.writeStream(file.stream, finalPath)
        const stats = await filesStorage.fileStats(finalPath)
        cb(null, { destination, filename, path: finalPath, size: stats.size })
      } else {
        const destination = tmpDir
        const filename = tmpUploadName(file.originalname)
        const finalPath = path.join(destination, filename)
        await pipeline(file.stream, fs.createWriteStream(finalPath))
        const stats = await fs.stat(finalPath)
        cb(null, { destination, filename, path: finalPath, size: stats.size })
      }
    } catch (err) {
      cb(err)
    }
  },

  async _removeFile  (req: any, file: any, cb: (err?: any) => void) {
    try {
      const path = file.path
      delete file.destination
      delete file.filename
      delete file.path
      if (isInFilesStorage(path)) await filesStorage.removeFile(path)
      else await fs.remove(path)
      cb()
    } catch (err) {
      cb(err)
    }
  }
}

export const uploadBulk = multer({
  defParamCharset: 'utf8',
  storage: tmpSharedStorage
}).fields([{ name: 'attachments', maxCount: 1 }, { name: 'actions', maxCount: 1 }])

export const collectionName = (dataset: RestDataset) => 'dataset-data-' + dataset.id
export const collection = (dataset: RestDataset) => mongo.db.collection<DatasetLine>(collectionName(dataset))

export const revisionsCollectionName = (dataset: RestDataset) => 'dataset-revisions-' + dataset.id
export const revisionsCollection = (dataset: RestDataset) => mongo.db.collection<DatasetLineRevision>(revisionsCollectionName(dataset))

export const initDataset = async (dataset: RestDataset) => {
  // just in case of badly cleaned data from previous dataset with same id
  try {
    await deleteDataset(dataset)
  } catch (err) {
    // nothing
  }
  const c = collection(dataset)
  await Promise.all([
    c.createIndex({ _needsIndexing: 1 }, { sparse: true }),
    c.createIndex({ _needsExtending: 1 }, { sparse: true }),
    c.createIndex({ _needsHistorizing: 1 }, { sparse: true }),
    c.createIndex({ _i: -1 }, { unique: true })
  ])
  await configureConstraintIndexes(dataset)
}

// index names are derived from the constraint's content (declared property order), not its
// position in the array, so that removing/reordering a constraint never makes a survivor's
// name collide with a stale index of a different keySpec (MongoDB IndexKeySpecsConflict, code 86)
const constraintIndexName = (constraint: any) =>
  `${CONSTRAINT_INDEX_PREFIX}${crc.crc32(JSON.stringify(constraint.properties)).toString(16)}`

export const configureConstraintIndexes = async (dataset: RestDataset) => {
  const c = collection(dataset)
  const constraints = (dataset.constraints ?? []).filter((ct): ct is UniqueConstraint => ct.type === 'unique')
  const wantedNames = new Set(constraints.map((ct: any) => constraintIndexName(ct)))

  // create the wanted indexes first (idempotent: createIndex is a no-op if identical).
  // Doing this before dropping stale indexes means that if a createIndex throws 11000
  // (existing data violates a new/changed constraint) and the PATCH aborts, no surviving
  // constraint's index has been dropped yet — it stays enforced.
  for (const constraint of constraints) {
    const keySpec: Record<string, 1> = {}
    const partial: Record<string, any> = { _deleted: false }
    for (const key of constraint.properties) {
      keySpec[key] = 1
      partial[key] = { $exists: true }
    }
    try {
      await c.createIndex(keySpec, {
        unique: true,
        name: constraintIndexName(constraint),
        partialFilterExpression: partial
      })
    } catch (err: any) {
      if (err.code === 11000) {
        throw i18nHttpError(400, 'errors.constraints.uniqueExistingViolation', { columns: constraint.properties.join(', ') })
      }
      throw err
    }
  }

  // drop constraint indexes that no longer correspond to a current constraint
  let existing: any[] = []
  try { existing = await c.indexes() } catch { existing = [] }
  for (const idx of existing) {
    if (idx.name?.startsWith(CONSTRAINT_INDEX_PREFIX) && !wantedNames.has(idx.name)) {
      await c.dropIndex(idx.name).catch((err: any) => {
        if (err.codeName !== 'IndexNotFound' && err.code !== 27) log.warn('failed to drop stale constraint index', { code: 'rest-drop-constraint-index', indexName: idx.name, err })
      })
    }
  }
}

export const configureHistory = async (dataset: RestDataset) => {
  const db = mongo.db
  const revisionsCollectionExists = (await db.listCollections({ name: revisionsCollectionName(dataset) }).toArray()).length === 1
  if (!dataset.rest.history) {
    if (revisionsCollectionExists) {
      await revisionsCollection(dataset).drop()
      await storageUtils.updateStorage(dataset)
    }
  } else {
    const rc = revisionsCollection(dataset)
    if (!revisionsCollectionExists) {
      // create revisions collection and fill it with initial state
      await rc.createIndex({ _lineId: 1, _i: -1 })
      let revisionsBulkOp = rc.initializeUnorderedBulkOp()
      for await (const line of collection(dataset).find<DatasetLine>({})) {
        const revision: DatasetLineRevision = { ...line, _action: 'create', _lineId: line._id }
        stripTransientLineFlags(revision)
        delete revision._id
        if (!revision._deleted) delete revision._deleted
        revisionsBulkOp.insert(revision)
        if (revisionsBulkOp.length >= config.mongo.maxBulkOps) {
          await revisionsBulkOp.execute()
          revisionsBulkOp = rc.initializeUnorderedBulkOp()
        }
      }
      if (revisionsBulkOp.length) await revisionsBulkOp.execute()
      await storageUtils.updateStorage(dataset)
    }

    // manage history TTL
    if (dataset.rest.historyTTL && dataset.rest.historyTTL.active && dataset.rest.historyTTL.delay && dataset.rest.historyTTL.delay.value) {
      const expireAfterSeconds = dayjs.duration(dataset.rest.historyTTL.delay.value, dataset.rest.historyTTL.delay.unit || 'days').asSeconds()
      await rc.createIndex({ _updatedAt: 1 }, { expireAfterSeconds, name: 'history-ttl' })
    } else {
      try {
        await rc.dropIndex('history-ttl')
      } catch (err: any) {
        if (err.codeName !== 'IndexNotFound') throw err
      }
    }
  }
}

export const deleteDataset = async (dataset: RestDataset) => {
  await collection(dataset).drop()
  const revisionsCollectionExists = (await mongo.db.listCollections({ name: revisionsCollectionName(dataset) }).toArray()).length === 1
  if (revisionsCollectionExists) revisionsCollection(dataset).drop()
}

const getLineId = (line: DatasetLine, dataset: RestDataset, raw?: boolean) => {
  if (dataset.primaryKey && dataset.primaryKey.length) {
    if (raw) line = formatLine({ ...line }, dataset.schema)
    const primaryKey = dataset.primaryKey.map(p => line[p] + '')
    if (dataset.rest?.primaryKeyMode === 'sha256') {
      return crypto.createHash('sha256').update(JSON.stringify(primaryKey)).digest('hex')
    } else {
      // base64 by default for retro-compatibility
      return Buffer.from(JSON.stringify(primaryKey).slice(2, -2)).toString('hex')
    }
  }
}

const linesOwnerCols = (linesOwner: Account) => {
  const cols: { _owner: string, _ownerName?: string } = { _owner: linesOwner.type + ':' + linesOwner.id }
  if (linesOwner.department) cols._owner += ':' + linesOwner.department
  if (linesOwner.name) {
    cols._ownerName = linesOwner.name
    if (linesOwner.departmentName) cols._ownerName += ` (${linesOwner.departmentName})`
  }
  return cols
}
const linesOwnerFilter = (linesOwner: Account) => {
  if (!linesOwner) return {}
  const cols = linesOwnerCols(linesOwner)
  return { _owner: cols._owner }
}

const getLineHash = (line: DatasetLine) => {
  return crc.crc32(stableStringify(line)).toString(16)
}

const getLineIndice = (dataset: RestDataset, updatedAt: Date, i: number, datasetCreatedAt: number, chunkRand: string) => {
  if (!updatedAt) throw new Error('getLineIndice requires _updatedAt')
  // timestamp4 indices come from the reservations of line-indice.ts
  if (dataset.rest.indiceMode === 'timestamp4') throw new Error('getLineIndice does not number timestamp4 datasets')
  // timestamp2 produced too large number and there was some precision loss
  if (dataset.rest.indiceMode === 'timestamp3') {
    return timestamp3Indice(updatedAt.getTime() - datasetCreatedAt, i + Number(chunkRand), Math.max(padISize, chunkRand.length) + 1)
  } else if (dataset.rest.indiceMode === 'timestamp2') {
    // we added a random component in case of parallel operations
    let nbStr = (updatedAt.getTime() - datasetCreatedAt) + chunkRand + padI(i)
    let nb = Number(nbStr)
    if (nbStr !== nb.toString()) {
      // loss of precision on too big numbers, use random number to create unique value
      nbStr = (updatedAt.getTime() - datasetCreatedAt) + Math.random().toString().slice(2, 7) + padI(i)
      nb = Number(nbStr)
    }
    return nb
  } else {
    return Number((updatedAt.getTime() - datasetCreatedAt) + padI(i))
  }
}

const getLineFromOperation = (operation: Operation, ogBody?: any): DatasetLine => {
  const line: any = { ...operation }
  delete line.body
  delete line.fullBody
  delete line.filter
  Object.assign(line, operation.fullBody)

  // restore multi-valued data that was sent as a string
  if (ogBody) {
    for (const key of Object.keys(ogBody)) {
      if (Array.isArray(line[key]) && typeof ogBody[key] === 'string') {
        line[key] = ogBody[key]
      }
    }
  }
  return line
}

const checkMissingIdsRevisions = async (tmpDataset: RestDataset, dataset: RestDataset, existingIds: string[], sessionState: SessionStateAuthenticated) => {
  const missingIds = new Set(existingIds)
  for await (const stillExistingDoc of collection(tmpDataset).find({ _id: { $in: existingIds } })) {
    missingIds.delete(stillExistingDoc._id)
  }
  if (missingIds.size) {
    const updatedAt = new Date()
    const datasetCreatedAt = new Date(dataset.createdAt).getTime()
    let i = 0
    const revisionsBulkOp = revisionsCollection(dataset).initializeUnorderedBulkOp()
    const chunkRand = Math.random().toString().slice(2, 7)

    for await (const missingDoc of collection(dataset).find({ _id: { $in: [...missingIds] } }).project(getPrimaryKeyProjection(dataset))) {
      i++
      if (missingDoc._deleted) continue
      const revision: DatasetLineRevision = {
        _action: 'delete',
        _updatedAt: updatedAt,
        ...missingDoc,
        _i: dataset.rest.indiceMode === 'timestamp4'
          ? reserveIndices(dataset.id, updatedAt.getTime() - datasetCreatedAt, 1)
          : getLineIndice(dataset, updatedAt, i, datasetCreatedAt, chunkRand),
        _deleted: true,
        _hash: null,
        _lineId: missingDoc._id
      }
      delete revision._id
      if (sessionState.user && dataset.rest.storeUpdatedBy) {
        revision._updatedBy = sessionState.user.id
        revision._updatedByName = sessionState.user.name
      }
      stripTransientLineFlags(revision)
      revisionsBulkOp.insert(revision)
    }
    await revisionsBulkOp.execute()
  }
}

const createTmpMissingRevisions = async (tmpDataset: RestDataset, dataset: RestDataset, sessionState: SessionStateAuthenticated) => {
  let existingIds: string[] = []

  for await (const existingDoc of collection(dataset).find({}).project({ _id: 1 })) {
    existingIds.push(existingDoc._id)
    if (existingIds.length === 1000) {
      await checkMissingIdsRevisions(tmpDataset, dataset, existingIds, sessionState)
      existingIds = []
    }
  }
  if (existingIds.length) await checkMissingIdsRevisions(tmpDataset, dataset, existingIds, sessionState)
}

const getPrimaryKeyProjection = (dataset: RestDataset) => {
  const primaryKeyProjection: Record<string, 1> = { _id: 1, _hash: 1, _deleted: 1 }
  if (dataset.primaryKey && dataset.primaryKey.length) {
    for (const key of dataset.primaryKey) primaryKeyProjection[key] = 1
  }
  return primaryKeyProjection
}

/**
 * The fields of a line the server computes, never taken from a request body: line bookkeeping, the
 * updater, calculated and extension columns, extension results. _id and the ownership columns keep
 * their meaning in a body, and a super-admin may still set _updatedAt (rewriting history).
 */
const computedLineKeys = (dataset: RestDataset, adminMode: boolean): Set<string> => {
  const kept = new Set(['_id', '_owner', '_ownerName', '_updatedAt'])
  const keys = new Set(['_i', '_rand', '_updatedBy', '_updatedByName'])
  if (!adminMode) keys.add('_updatedAt')
  for (const prop of dataset.schema ?? []) {
    if ((prop['x-calculated'] || prop['x-extension']) && !kept.has(prop.key)) keys.add(prop.key)
  }
  for (const key of extensionOwnedKeys(dataset.extensions)) keys.add(key)
  for (const extension of dataset.extensions ?? []) {
    if (extension.type === 'remoteService') keys.add(extensionsUtils.getExtensionKey(extension))
  }
  return keys
}

export const applyTransactions = async (dataset: RestDataset, sessionState: SessionStateAuthenticated | undefined, transacs: DatasetLineAction[], validate?: ValidateFunction, linesOwner?: Account, tmpDataset?: RestDataset, historizeContext?: HistorizeContextHint, who?: WhoHint) => {
  const datasetCreatedAt = new Date(dataset.createdAt).getTime()
  const updatedAt = new Date()
  const c = collection(tmpDataset || dataset)
  const rc = revisionsCollection(dataset)
  const history = dataset.rest && dataset.rest.history
  const patchProjection: Record<string, 1> = { _id: 1, _hash: 1, _deleted: 1 }
  for (const prop of dataset.schema) {
    if (!prop['x-calculated'] && !prop['x-extension']) {
      patchProjection[prop.key] = 1
    }
  }
  // the ownership columns are x-calculated, so the loop above skipped them, but a patch must carry them
  // over: lines are written with replaceOne(fullBody), and getLineId reads them when the owner is part
  // of the primary key
  if (dataset.rest?.lineOwnership) {
    patchProjection._owner = 1
    patchProjection._ownerName = 1
  }
  const primaryKeyProjection = getPrimaryKeyProjection(dataset)

  // integrity (target 3): hint-first ordering — mark the dataset as having pending line
  // stamps BEFORE any line stamp is written, so a crash between the two leaves a harmless
  // empty hint (relay clears it), never orphaned stamps. Skipped for tmp-collection writes
  // (drop mode), which are refused on enrolled datasets anyway.
  const historizeLines = !!dataset.integrity?.active && !tmpDataset
  if (historizeLines && transacs.length) {
    await mongo.datasets.updateOne({ id: dataset.id }, { $set: { _needsHistorizingLines: true } })
  }

  // prepare future results that will be completed by the following loops
  const operations = []
  let i = 0
  const patchPreviousFilters = []
  const deletePreviousFilters = []
  // lines replaced from a route that carries no linesOwner (the /lines family): their ownership must be
  // read back from the previous line, see the restoration pass below
  const ownerPreviousFilters = []
  const restoreOwnership = !!dataset.rest?.lineOwnership && !linesOwner
  const chunkRand = Math.random().toString().slice(2, 7)
  // timestamp4: one range of indices per call, reserved from the guard of this process
  const timestamp4 = dataset.rest.indiceMode === 'timestamp4'
  const timestamp4Start = timestamp4 ? reserveIndices(dataset.id, updatedAt.getTime() - datasetCreatedAt, transacs.length) : 0
  // a line given its own _updatedAt (super-admins rewriting history) is numbered at that date, outside the guard
  const timestamp4SuppliedIndice = (operation: Operation, rank: number) =>
    timestamp4Indice(operation.fullBody._updatedAt.getTime() - datasetCreatedAt, rank)
  // a request write (the only kind validated) ignores the fields the server computes: a line read and
  // sent back, as a form loaded with it does, carries them
  const adminMode = !!sessionState?.user?.adminMode
  const ignoredKeys = validate ? computedLineKeys(dataset, adminMode) : undefined
  // a superadmin may set _updatedAt, but the stored date sent back (a line read and written by a
  // form) is not a rewrite of history: the line is stamped with the time of the write
  const storedUpdatedAts = new Map<string, number>()
  if (validate && adminMode) {
    const ids = transacs.filter(t => t._updatedAt && t._id).map(t => t._id as string)
    if (ids.length) {
      for await (const line of c.find({ _id: { $in: ids } }).project({ _updatedAt: 1 })) {
        if (line._updatedAt) storedUpdatedAts.set(line._id as string, new Date(line._updatedAt).getTime())
      }
    }
  }
  for (const transac of transacs) {
    const { _action, ...body } = transac
    if (ignoredKeys) for (const key of ignoredKeys) delete body[key]
    if (body._updatedAt && storedUpdatedAts.get(body._id as string) === new Date(body._updatedAt).getTime()) delete body._updatedAt
    if (_action && !actions.includes(_action)) throw httpError(400, `action "${_action}" is unknown, use one of ${JSON.stringify(actions)}`)
    if (linesOwner) Object.assign(body, linesOwnerCols(linesOwner))
    if (!body._id) throw httpError(400, '"_id" attribute is required')

    const filter = { _id: body._id }
    if (linesOwner) Object.assign(filter, linesOwnerFilter(linesOwner))

    const operation: Operation = {
      _id: body._id,
      _action: _action ?? 'createOrUpdate',
      body,
      fullBody: { ...body },
      filter
    }
    operations.push(operation)

    if (dataset.extensions && dataset.extensions.find(e => e.active)) {
      operation.fullBody._needsExtending = true
    } else {
      operation.fullBody._needsIndexing = true
    }
    operation.fullBody._updatedAt = body._updatedAt ? new Date(body._updatedAt) : updatedAt
    if (timestamp4) {
      operation.fullBody._i = body._updatedAt ? timestamp4SuppliedIndice(operation, i % indiceTickSize) : timestamp4Start + i
    } else {
      operation.fullBody._i = getLineIndice(dataset, operation.fullBody._updatedAt, i, datasetCreatedAt, chunkRand)
    }
    if (historizeLines) {
      const context = historizeContext ?? {
        operation: _action === 'delete' ? 'delete' : _action === 'create' ? 'create' : 'update',
        origin: sessionState?.user?.adminMode ? 'superadmin' : sessionState ? 'user' : 'worker',
        ...(who ? { who } : {})
      }
      // stamp the date HERE, not in the relay: a retried anchor must reproduce a byte-identical
      // body or its same-key re-PUT reads as a rewrite to the trail check (see HistorizeContextHint)
      operation.fullBody._needsHistorizing = { context: { ...context, date: context.date ?? updatedAt.toISOString() } }
    }
    i++
    // lots of objects to process, so we yield to the event loop every 100 lines
    if (i % 100 === 0) await new Promise(resolve => setImmediate(resolve))

    if (dataset.rest.storeUpdatedBy && sessionState) {
      operation.fullBody._updatedBy = sessionState.user.id
      operation.fullBody._updatedByName = sessionState.user.name
    }

    if (_action === 'delete') {
      operation.fullBody._deleted = true
      operation.fullBody._hash = null
      deletePreviousFilters.push(operation.filter)
    } else {
      operation.fullBody._deleted = false
      if (_action === 'patch') {
        patchPreviousFilters.push(operation.filter)
      } else if (restoreOwnership && _action !== 'create' && (body._owner === undefined || (body._owner !== null && body._ownerName === undefined))) {
        ownerPreviousFilters.push(operation.filter)
      }
      // _owner: null removes the owner (patch drops null keys itself once merged with the previous line)
      if (_action !== 'patch' && body._owner === null) {
        delete body._owner
        delete body._ownerName
        delete operation.fullBody._owner
        delete operation.fullBody._ownerName
      }
    }
  }

  // index for the result-completion loops below (operations.find was an O(N) scan per mongo result,
  // O(N²) per chunk); chunks are deduplicated upstream but keep the FIRST occurrence per _id to match
  // operations.find semantics exactly
  const operationsById = new Map<string, Operation>()
  for (const op of operations) {
    if (!operationsById.has(op._id)) operationsById.set(op._id, op)
  }

  // fill data with previous bodies for patch operations
  if (patchPreviousFilters.length) {
    const missingPatchPrevious = new Set(patchPreviousFilters.map(f => f._id))
    let pp = 0
    for await (const patchPrevious of c.find({ $or: patchPreviousFilters }).project(patchProjection)) {
      // per-result separator pass + body spreads + getLineHash add up, so yield like the build loop above
      if (++pp % 100 === 0) await new Promise(resolve => setImmediate(resolve))
      const { _id, _hash, _deleted, ...previousBody } = patchPrevious
      // manage the case of older data that was stored when we didn't apply the separator before storing lines
      for (const f of dataset.schema) {
        if (f.separator && typeof previousBody[f.key] === 'string') {
          const value = fieldsSniffer.format(previousBody[f.key], f)
          if (value === null) delete previousBody[f.key]
          else previousBody[f.key] = value
        }
      }

      if (!_deleted) {
        missingPatchPrevious.delete(_id)
        const operation = operationsById.get(_id)
        if (operation) {
          // a new owner sent without its name must not inherit the previous owner's name
          if (operation.body._owner !== undefined && operation.body._ownerName === undefined && operation.body._owner !== previousBody._owner) {
            delete previousBody._ownerName
          }
          operation.body = { ...previousBody, ...operation.body }
          Object.assign(operation.fullBody, operation.body)
          for (const key in operation.body) {
            if (operation.body[key] === null) {
              delete operation.body[key]
              delete operation.fullBody[key]
            }
          }
          operation.fullBody._hash = getLineHash(operation.body)
          if (operation.fullBody._hash === _hash) {
            operation._status = 304
          }
        }
      }
    }
    for (const _id of missingPatchPrevious) {
      const operation = operationsById.get(_id)
      if (operation) {
        operation._status = 404
        operation._error = 'ligne non trouvée'
      }
    }
  }

  // check delete operations and complete their primary key info
  if (deletePreviousFilters.length) {
    const missingDeletePrevious = new Set(deletePreviousFilters.map(f => f._id))
    let dp = 0
    for await (const deletePrevious of c.find({ $or: deletePreviousFilters }).project(primaryKeyProjection)) {
      if (++dp % 100 === 0) await new Promise(resolve => setImmediate(resolve))
      const { _id, _hash, _deleted, ...previousBody } = deletePrevious
      if (!_deleted) {
        missingDeletePrevious.delete(_id)
        const operation = operationsById.get(_id)
        if (operation) {
          Object.assign(operation.fullBody, previousBody)
        }
      }
    }
    for (const _id of missingDeletePrevious) {
      const operation = operationsById.get(_id)
      if (operation) {
        operation._status = 404
        operation._error = 'ligne non trouvée'
      }
    }
  }

  // restore the ownership of the lines being replaced. _owner/_ownerName are x-calculated, so a client
  // never sends them back, and update/createOrUpdate persist the line with replaceOne(fullBody): without
  // this pass the owner would be silently dropped. It also feeds getLineId below when the owner is part
  // of the primary key. A caller that does send _owner is re-assigning the line and keeps precedence
  // (except under an application key bypass, where createOrUpdateLine drops it).
  if (ownerPreviousFilters.length) {
    let op = 0
    for await (const ownerPrevious of c.find({ $or: ownerPreviousFilters }).project({ _id: 1, _deleted: 1, _owner: 1, _ownerName: 1 })) {
      if (++op % 100 === 0) await new Promise(resolve => setImmediate(resolve))
      if (ownerPrevious._deleted || ownerPrevious._owner === undefined) continue
      const operation = operationsById.get(ownerPrevious._id)
      if (!operation) continue
      if (operation.body._owner !== undefined) {
        // owner re-sent unchanged without its name (the name is not editable): keep the stored name
        if (operation.body._owner === ownerPrevious._owner && ownerPrevious._ownerName !== undefined) {
          operation.body._ownerName = ownerPrevious._ownerName
          operation.fullBody._ownerName = ownerPrevious._ownerName
        }
        continue
      }
      operation.body._owner = ownerPrevious._owner
      operation.fullBody._owner = ownerPrevious._owner
      if (ownerPrevious._ownerName !== undefined) {
        operation.body._ownerName = ownerPrevious._ownerName
        operation.fullBody._ownerName = ownerPrevious._ownerName
      }
    }
  }

  // now that operations were completed perform validation and calculate hash for all operations
  const dateCoherence = (dataset.constraints ?? []).some((c: any) => c.type === 'dateCoherence')
    ? dateCoherenceProps(dataset.schema ?? [])
    : null
  const createUpdatePreviousFilters = []
  let v = 0
  for (const operation of operations) {
    if (operation._action === 'delete') continue
    if (operation._status) continue
    if (validate) {
      v++
      // validation can be CPU intensive, so we yield to the event loop every 100 lines
      if (v % 100 === 0) await new Promise(resolve => setImmediate(resolve))
    }
    const primaryKeyId = getLineId(operation.body, dataset)
    if (primaryKeyId && operation._id !== primaryKeyId) {
      operation._status = 400
      operation._error = 'identifiant de ligne incompatible avec la clé primaire'
      continue
    } if (validate) {
      if (!validate(operation.body)) {
        // localize in place via the shared Proxy localizer (preserves user-provided
        // errorMessage text), then build a value-aware message so the rejected value
        // is visible even to a caller that only logs the returned validation errors.
        localize.fr(validate.errors)
        const message = errorsText(validate.errors, '', operation.body)
        const blockingErrors = dataset.nonBlockingValidation ? blockingValidationErrors(validate.errors) : []
        if (dataset.nonBlockingValidation && !blockingErrors.length) {
          operation._warning = message
          // the index mapping is strict: a property outside the schema would get the whole line
          // rejected by elasticsearch, drop it (the warning above names it) and keep the line
          let additional = validate.errors?.filter(e => e.keyword === 'additionalProperties') ?? []
          while (additional.length) {
            for (const e of additional) {
              delete operation.body[e.params.additionalProperty]
              delete operation.fullBody[e.params.additionalProperty]
            }
            if (validate(operation.body)) break
            additional = validate.errors?.filter(e => e.keyword === 'additionalProperties') ?? []
          }
        } else {
          // with nonBlockingValidation, only the errors that make the line unstorable are reported
          operation._error = blockingErrors.length ? errorsText(blockingErrors, '', operation.body) : message
          operation._status = 400
          continue
        }
      }
    }

    // dateCoherence constraint: row-local check on the merged row — fullBody covers
    // patch actions whose previous body was merged above
    if (dateCoherence) {
      const coherenceError = dateCoherenceViolation(
        operation.fullBody[dateCoherence.startProp.key],
        operation.fullBody[dateCoherence.endProp.key],
        dateCoherence.startProp,
        dateCoherence.endProp,
        config.defaultTimeZone
      )
      if (coherenceError) {
        if (dataset.nonBlockingValidation) {
          operation._warning = operation._warning ? `${operation._warning}\n${coherenceError}` : coherenceError
        } else {
          operation._error = coherenceError
          operation._status = 400
          continue
        }
      }
    }

    if (operation._action !== 'patch') {
      operation.fullBody._hash = getLineHash(operation.body)
      if (operation._action === 'create' || operation._action === 'update') {
        createUpdatePreviousFilters.push(operation.filter)
      }
    }
  }

  // mandatory-extension pass: run any extension flagged `mandatory && active` in-memory
  // before MongoDB write so a failure aborts the line cleanly with no partial state.
  // Non-mandatory extensions stay async (handled by the indexer worker via _needsExtending).
  const mandatoryExtensions = (dataset.extensions ?? []).filter((e: any) => e.active && e.mandatory)
  if (mandatoryExtensions.length) {
    const candidates = operations.filter(op => op._action !== 'delete' && (!op._status || op._status < 300))
    if (candidates.length) {
      const lines = candidates.map(op => ({ ...op.fullBody }))
      await extensionsUtils.extendBatchSync(dataset, mandatoryExtensions, lines, {
        onLineError: (i, err) => {
          if (!err.mandatory) return
          const operation = candidates[i]
          operation._status = 400
          operation._error = `enrichissement obligatoire en échec (${err.propertyKey}) : ${err.message}`
        }
      })
      // copy enriched fields back into fullBody for the lines that survived
      for (let i = 0; i < candidates.length; i++) {
        const operation = candidates[i]
        if (operation._error) continue
        Object.assign(operation.fullBody, lines[i])
      }
    }
  }

  // check existence and hash for operations (create and update)
  // createOrUpdate operation use upsert with hash filter and so don't need this check
  // operations that already failed (e.g. a mandatory extension rejection above) are left
  // untouched here — overwriting their _status would let the failing line be persisted.
  if (createUpdatePreviousFilters.length) {
    const missingCheckPrevious = new Set(createUpdatePreviousFilters.map(f => f._id))
    let cp = 0
    for await (const checkPrevious of c.find({ $or: createUpdatePreviousFilters }).project({ _id: 1, _hash: 1, _deleted: 1 })) {
      if (++cp % 100 === 0) await new Promise(resolve => setImmediate(resolve))
      const { _id, _hash, _deleted } = checkPrevious
      if (!_deleted) {
        missingCheckPrevious.delete(_id)
        const operation = operationsById.get(_id)
        if (operation && !operation._error) {
          if (operation._action === 'create') {
            operation._status = 409
            operation._error = 'cet identifiant de ligne est déjà utilisé'
          } else {
            if (operation.fullBody._hash === _hash) {
              operation._status = 304
            } else {
              operation._status = 200
            }
          }
        }
      }
    }
    for (const _id of missingCheckPrevious) {
      const operation = operationsById.get(_id)
      if (operation && !operation._error) {
        if (operation._action === 'create') {
          operation._status = 201
        } else {
          operation._status = 404
          operation._error = 'ligne non trouvée'
        }
      }
    }
  }

  // actually perform the operations and flag errors
  let bulkOpResult: { insertedCount: number, upsertedCount: number, modifiedCount: number } | undefined
  const conflictedUpserts: Operation[] = []
  const writeOperations = async (attemptOperations: Operation[]) => {
    const bulkOp = c.initializeUnorderedBulkOp()
    for (const operation of attemptOperations) {
      if (operation._action === 'delete' || operation._action === 'update' || operation._action === 'patch') {
        bulkOp.find(operation.filter).replaceOne(operation.fullBody)
      } else if (operation._action === 'create') {
        bulkOp.insert(operation.fullBody)
      } else { // 'createOrUpdate'
        const conflictFilter = { ...operation.filter, _hash: { $ne: operation.fullBody._hash } }
        bulkOp.find(conflictFilter).upsert().replaceOne(operation.fullBody)
      }
    }
    const indiceConflicts: Operation[] = []
    let result
    try {
      result = await bulkOp.execute()
    } catch (err: any) {
      if (!err.writeErrors) throw err
      result = err.result
      for (const writeError of err.writeErrors) {
        const operation = attemptOperations[writeError.err.index]
        if (writeError.err.code === 11000) {
          if (writeError.err.errmsg?.includes(CONSTRAINT_INDEX_PREFIX)) {
            operation._status = 409
            // the errmsg names the violated index (constraint_unique_<hash>), map it back to
            // the constraint so the message can name the columns
            const failedConstraint = (dataset.constraints ?? []).find((ct): ct is UniqueConstraint => ct.type === 'unique' && writeError.err.errmsg.includes(constraintIndexName(ct)))
            operation._error = failedConstraint
              ? unicityViolationMessage(failedConstraint.properties, dataset.schema)
              : "valeur en double sur une contrainte d'unicité"
          } else if (writeError.err.errmsg?.includes('_i_')) {
            indiceConflicts.push(operation)
          } else {
            if (operation._action === 'create') {
              operation._status = 409
              operation._error = 'cet identifiant de ligne est déjà utilisé'
            }
            if (operation._action === 'createOrUpdate') {
            // this conflict means that the hash was unchanged
              operation._status = 304
              conflictedUpserts.push(operation)
            }
          }
        } else {
          operation._status = 500
          operation._error = writeError.err.errmsg
        }
      }
    }
    if (result) {
      bulkOpResult ??= { insertedCount: 0, upsertedCount: 0, modifiedCount: 0 }
      bulkOpResult.insertedCount += result.insertedCount
      bulkOpResult.upsertedCount += result.upsertedCount
      bulkOpResult.modifiedCount += result.modifiedCount
    }
    return indiceConflicts
  }
  const renumber = async (refused: Operation[]) => {
    if (timestamp4) {
      // another process issued the same indices: after a random wait, the lines at server time get a new
      // reservation at the current time (not at updatedAt, still in the tick of the other process)
      await new Promise(resolve => setTimeout(resolve, indiceRetryDelay()))
      const atServerTime = refused.filter(operation => !operation.body._updatedAt)
      const start = reserveIndices(dataset.id, Date.now() - datasetCreatedAt, atServerTime.length)
      atServerTime.forEach((operation, j) => { operation.fullBody._i = start + j })
      // the tick of a line given its own date does not move with the wait: only its rank can change
      for (const operation of refused) {
        if (operation.body._updatedAt) operation.fullBody._i = timestamp4SuppliedIndice(operation, Math.floor(Math.random() * indiceTickSize))
      }
      return
    }
    // two batches written in the same 10ms bucket with close random components get overlapping _i ranges
    const retryRand = Math.random().toString().slice(2, 7)
    refused.forEach((operation, j) => {
      operation.fullBody._i = getLineIndice(dataset, operation.fullBody._updatedAt, j, datasetCreatedAt, retryRand)
    })
  }
  const bulkOpMatchingOperations = operations.filter(operation => !(operation._status && operation._status >= 300))
  const indiceFailures = await writeWithIndiceRetry(bulkOpMatchingOperations, writeOperations, renumber)
  if (indiceFailures.length) {
    log.error('unexpected mongo write error on a rest dataset', { code: 'rest-write-error', nbLines: indiceFailures.length })
    for (const operation of indiceFailures) {
      operation._status = 500
      operation._error = 'erreur dans la gestion des conflits de données insérées'
    }
  }

  // with an owner filter the conflict can also mean that the _id belongs to another user's line
  if (linesOwner && conflictedUpserts.length) {
    const owned = new Set<string>()
    for await (const line of c.find({ _id: { $in: conflictedUpserts.map(op => op._id) }, ...linesOwnerFilter(linesOwner) }).project({ _id: 1 })) {
      owned.add(line._id)
    }
    for (const operation of conflictedUpserts) {
      if (!owned.has(operation._id)) {
        operation._status = 403
        operation._error = 'cet identifiant de ligne est utilisé par une ligne d\'un autre utilisateur'
      }
    }
  }

  // insert revisions for lines that were actually modified
  if (history) {
    let hasRevisionsBulkOp = false
    const revisionsBulkOp = rc.initializeUnorderedBulkOp()
    let h = 0
    for (const operation of operations) {
      if (operation._status && operation._status >= 300) continue
      h++
      // lots of objects to process, so we yield to the event loop every 100 lines
      if (h % 100 === 0) await new Promise(resolve => setImmediate(resolve))
      const revision = getLineFromOperation(operation) as unknown as DatasetLineRevision
      delete revision._id
      revision._lineId = operation._id
      stripTransientLineFlags(revision)
      revisionsBulkOp.insert(revision)
      hasRevisionsBulkOp = true
    }
    if (hasRevisionsBulkOp) {
      await revisionsBulkOp.execute()
    }
  } else {
    for (const operation of operations) {
      if (operation._action === 'delete' && !operation._error && (!operation._status || operation._status < 300) && isSafeLineAttachmentId(operation._id)) {
        const dir = attachmentPath(dataset, operation._id)
        await filesStorage.removeDir(dir)
      }
    }
  }

  if (bulkOpMatchingOperations.length && sessionState) {
    await mongo.datasets.updateOne(
      { id: dataset.id },
      {
        $set: {
          dataUpdatedAt: updatedAt.toISOString(),
          dataUpdatedBy: { id: sessionState.user.id },
          _modified: computeModified({ ...dataset, dataUpdatedAt: updatedAt.toISOString() })
        }
      })
  }

  return { operations, bulkOpResult }
}

const applyReqTransactions = async (req: RequestWithRestDataset, transacs: DatasetLineAction[], validate: ValidateFunction, tmpDataset?: RestDataset) => {
  return applyTransactions(reqRestDataset(req), reqSessionAuthenticated(req), transacs, validate, reqLinesOwnerOptional(req), tmpDataset, undefined, whoFromReq(req))
}

// _ids tracks operation ids so that small bulks can be indexed in the same HTTP request (commitLines).
// When the bulk overflows maxBulkLines we drop the set entirely to signal the worker path must be used.
type Summary = RestActionsSummary & { _ids?: Set<string> }

const initSummary = (): Summary => ({ nbOk: 0, nbNotModified: 0, nbErrors: 0, nbWarnings: 0, nbCreated: 0, nbModified: 0, nbDeleted: 0, errors: [], warnings: [], _ids: new Set() })

type TransactionStreamOptions = {
  dataset: RestDataset,
  sessionState?: SessionStateAuthenticated,
  linesOwner?: Account,
  validate?: ValidateFunction,
  tmpDataset?: RestDataset,
  summary: Summary,
  who?: WhoHint
}

class TransactionStream extends Writable {
  options: TransactionStreamOptions
  i: number
  transactions: DatasetLineAction[]
  transactionIds: Set<string>
  // set when the client went away: the stream stops between two batches, never during one, so a batch
  // in flight is not racing with the cleanup of a drop's tmp collection
  aborted = false
  constructor (options: TransactionStreamOptions) {
    super({ objectMode: true })
    this.options = options
    this.i = 0
    this.transactions = []
    this.transactionIds = new Set()
  }

  async applyTransactions () {
    const { operations, bulkOpResult } = await applyTransactions(this.options.dataset, this.options.sessionState, this.transactions, this.options.validate, this.options.linesOwner, this.options.tmpDataset, undefined, this.options.who)

    if (this.options.summary._ids) {
      if (operations.length + this.options.summary._ids.size < config.elasticsearch.maxBulkLines) {
        for (const op of operations) this.options.summary._ids.add(op._id)
      } else {
        this.options.summary._ids = undefined
      }
    }

    this.transactions = []
    this.transactionIds.clear()
    if (bulkOpResult) {
      this.options.summary.nbCreated += bulkOpResult.upsertedCount
      this.options.summary.nbCreated += bulkOpResult.insertedCount
      this.options.summary.nbModified += bulkOpResult.modifiedCount
    }

    for (const operation of operations) {
      if (operation._error || operation._status === 500) {
        this.options.summary.nbErrors += 1
        if (this.options.summary.errors.length < 50) {
          this.options.summary.errors.push({ line: this.i, error: operation._error ?? '', status: operation._status ?? 500 })
        }
      } else {
        if (operation._warning) {
          this.options.summary.nbWarnings += 1
          if (this.options.summary.warnings.length < 50) {
            this.options.summary.warnings.push({ line: this.i, warning: operation._warning })
          }
        }
        this.options.summary.nbOk += 1
        if (operation._status === 304) {
          this.options.summary.nbNotModified += 1
        }
        if (operation._action === 'delete') {
          this.options.summary.nbDeleted += 1
          this.options.summary.nbModified -= 1
        }
      }
      this.i += 1
    }
    this.emit('batch')
  }

  async writePromise (chunk: DatasetLineAction) {
    if (this.aborted) throw httpError(499, 'client closed the request')
    chunk._action = chunk._action || 'createOrUpdate'
    delete chunk._i
    // the owner has to be applied before the id is derived from the primary key, which may include it
    // (applyTransactions injects it too, but only after this stream has assigned chunk._id)
    if (this.options.linesOwner) Object.assign(chunk, linesOwnerCols(this.options.linesOwner))
    if (['create', 'createOrUpdate'].includes(chunk._action) && !chunk._id) {
      chunk._id = getLineId(chunk, this.options.dataset) || nanoid()
    } else if (!chunk._id) { // delete by primary key
      const lineId = getLineId(chunk, this.options.dataset)
      if (!lineId) throw httpError(400, 'failed to determine required _id from primary key')
      chunk._id = lineId
    }

    // prevent working twice on a line in the same bulk, this way sequentiality doesn't matter and we can use mongodb unordered bulk
    if (chunk._id && this.transactionIds.has(chunk._id)) {
      await this.applyTransactions()
      // weirdly the separation of transactions is not always sufficient to ensure that the operations
      // are performed in the same order (some test regularly breaks)
      // TODO: the mechanism is _i time-bucket separation between batches (10ms buckets in
      // timestamp3 mode + random per-batch component); replacing the sleep with monotonic
      // batch timestamps requires validating against the rest test suite
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    this.transactions.push(chunk)
    if (chunk._id) this.transactionIds.add(chunk._id)

    // WARNING: changing this number has impact on the _i generation logic
    if (this.transactions.length > config.mongo.maxBulkOps) await this.applyTransactions()
  }

  _write (chunk: DatasetLineAction, encoding: string, cb: (err?: any) => void) {
    // use then syntax cf https://github.com/nodejs/node/issues/39535
    this.writePromise(chunk).then(() => cb(), cb)
  }

  _final (cb: (err?: any) => void) {
    if (this.aborted) return cb(httpError(499, 'client closed the request'))
    // use then syntax cf https://github.com/nodejs/node/issues/39535
    this.applyTransactions().then(() => cb(), cb)
  }
}

// memoized: ajv.compile is codegen (ms-scale, main-thread) and was run per write request;
// worse, each call leaked an entry in ajv's internal strong-ref schema cache.
// keyed on dataset.updatedAt: any schema change bumps it
const compileSchema = memoize((dataset: RestDataset, adminMode: boolean) => {
  const schema = jsonSchema(dataset.schema.filter(p => !p['x-calculated'] && !p['x-extension']))
  schema.additionalProperties = false
  schema.properties._id = { type: 'string' }
  // _owner/_ownerName are x-calculated but still travel in the validated body: they are injected there
  // by linesOwnerCols on the own/ routes, restored from the previous line elsewhere, and read by
  // getLineId when the owner is part of the primary key
  if (dataset.rest?.lineOwnership) {
    schema.properties._owner = { type: 'string' }
    schema.properties._ownerName = { type: 'string' }
  }
  // super-admins can set _updatedAt and so rewrite history
  if (adminMode) schema.properties._updatedAt = { type: 'string', format: 'date-time' }
  return ajv.compile(schema)
}, {
  profileName: 'compileRestSchema',
  primitive: true,
  max: 1000,
  maxAge: 1000 * 60, // 1min
  normalizer: ([dataset, adminMode]: [RestDataset, boolean]) => `${dataset.id}:${dataset.updatedAt}:${adminMode}`
})

async function checkMatchingAttachment (body: Record<string, any>, lineId: string, dir: string, pathField: { key: string }) {
  if (pathField && body[pathField.key] && body[pathField.key].startsWith(lineId + '/')) {
    const fileName = body[pathField.key].replace(lineId + '/', '')
    try {
      const files = await filesStorage.lsr(dir)
      if (files.some(f => f === fileName)) return true
    } catch (err) {
      // missing directory, nothing to do
    }
  }
  return false
}

// express-free attachment handling. The caller assembles the context from req and
// gets back any rawBody / uploadedAttachmentPath it needs to keep for the rest of
// the request (originally req._rawBody / req._uploadedAttachmentPath).
type ManageAttachmentContext = {
  dataset: RestDataset,
  body: Record<string, any>,
  file?: ReqFile,
  isMultipart: boolean,
  fixedFormBody: boolean,
  lineId?: string | string[]
}

// Files of a line's previous attachment that must go once the write is known to have succeeded.
// Removing them before the transaction ran let any caller able to post a line wipe another line's
// attachment by sending its _id: the write itself was then refused (ownership, validation) or
// ended as a silent 304, but the files were already gone.
type StaleAttachments = { dir: string, keep?: string }

async function manageAttachment (ctx: ManageAttachmentContext, keepExisting: boolean): Promise<{ rawBody?: Record<string, any>, uploadedAttachmentPath?: string, staleAttachments?: StaleAttachments }> {
  let rawBody: Record<string, any> | undefined
  if (ctx.isMultipart && !ctx.fixedFormBody) {
    rawBody = { ...ctx.body }
    // When taken from form-data everything is string.. convert to actual types
    for (const f of ctx.dataset.schema) {
      if (!f['x-calculated']) {
        if (ctx.body[f.key] !== undefined) {
          const value = fieldsSniffer.format(ctx.body[f.key], f)
          if (value === null) delete ctx.body[f.key]
          else ctx.body[f.key] = value
        }
      }
    }
  }
  const lineId = ctx.lineId || ctx.body._id

  const pathField = ctx.dataset.schema.find(f => f['x-refersTo'] === 'http://schema.org/DigitalDocument')
  if (!ctx.file && (keepExisting || !pathField)) return { rawBody }
  if (!isSafeLineAttachmentId(lineId)) {
    // such a line cannot have an attachment folder of its own, there is nothing to clean up
    if (ctx.file) throw i18nHttpError(400, 'errors.rest.invalidAttachmentLineId')
    return { rawBody }
  }
  const dir = attachmentPath(ctx.dataset, lineId)

  let uploadedAttachmentPath: string | undefined
  let staleAttachments: StaleAttachments | undefined
  if (ctx.file) {
    // An attachment was uploaded
    if (!pathField) {
      throw i18nHttpError(400, 'errors.rest.noAttachmentField')
    }
    const fileMd5 = await md5File(ctx.file.path)
    const relativePath = path.join(lineId, fileMd5, ctx.file.originalname)
    const targetPath = attachmentPath(ctx.dataset, relativePath)
    // same line, same content, same name: the file is already there and may be referenced
    const alreadyStored = await filesStorage.fileExists(targetPath)
    await filesStorage.moveFromFs(ctx.file.path, targetPath)
    if (!ctx.dataset.rest?.history) staleAttachments = { dir, keep: path.join(fileMd5, ctx.file.originalname) }
    ctx.body[pathField.key] = relativePath
    // remember the new attachment path so the caller can roll it back if the
    // transaction is rejected (mandatory-extension fail, AJV fail, conflict…)
    if (!alreadyStored) uploadedAttachmentPath = targetPath
  } else if (pathField && !await checkMatchingAttachment(ctx.body, lineId, dir, pathField)) {
    staleAttachments = { dir }
  }
  return { rawBody, uploadedAttachmentPath, staleAttachments }
}

const removeStaleAttachments = async (stale?: StaleAttachments) => {
  if (!stale) return
  if (!stale.keep) return await filesStorage.removeDir(stale.dir)
  for (const file of await filesStorage.lsr(stale.dir)) {
    if (file !== stale.keep) await filesStorage.removeFile(resolvePath(stale.dir, file))
  }
}

// Remove an attachment that was just uploaded by manageAttachment when the
// surrounding transaction is rejected — otherwise the file lingers on disk
// without any database row referencing it.
const rollbackUploadedAttachment = async (uploadedAttachmentPath?: string) => {
  const p = uploadedAttachmentPath
  if (!p) return
  try {
    if (await filesStorage.fileExists(p)) await filesStorage.removeFile(p)
  } catch (err) {
    log.warn('failed to rollback uploaded attachment', { code: 'rest-attachment-rollback', path: p, err })
  }
}

// bulk operations are processed by the workers, but single line changes are processed in real time
// this allows for read-after-write when editing the dataset
async function commitLines (dataset: RestDataset, lineIds: string[]) {
  if (dataset.extensions && dataset.extensions.find(e => e.active)) {
    await extensionsUtils.extend(dataset, dataset.extensions, 'lineIds', true, lineIds)
  }
  const attachments = !!dataset.schema.find(f => f['x-refersTo'] === 'http://schema.org/DigitalDocument')
  const indexName = aliasName(dataset)
  // the dataset comes from mongo with its internal flags, RestDataset just does not type them
  const stream = indexStream({ indexName, dataset, attachments, refresh: config.elasticsearch.singleLineOpRefresh, stampBytes: !!(dataset as DatasetInternal)._esLineBytes })
  await pump(
    ...await readStreams(dataset, { _id: { $in: lineIds } }),
    stream,
    markIndexedStream(dataset)
  )
  if (stream.nbRejectedItems) {
    // the line is stored in mongo but elasticsearch rejected it (e.g. a field the index does not
    // map): it kept its _needsIndexing flag so the next worker pass over the dataset retries it.
    // Report it (journal + owner notification, like the worker does) and do not answer 200 to a
    // client expecting read-after-write.
    const message = `indexing rejected by elasticsearch for ${stream.nbRejectedItems} line(s): ${stream.firstRejectionReason}`
    await journals.log('datasets', dataset, { type: 'error', data: message } as any)
    log.error(message, { code: 'rest-line-index-rejected', ...resourceLogFields('datasets', dataset) })
    throw i18nHttpError(500, 'errors.rest.indexRejected', { count: stream.nbRejectedItems, reason: String(stream.firstRejectionReason) })
  }

  await mongo.datasets.updateOne({ id: dataset.id, _partialRestStatus: { $exists: false } }, {
    $set: {
      _partialRestStatus: 'indexed',
      count: await count(dataset)
    }
  })

  // `/lines` revalidates against `finalizedAt` (cacheHeaders.resourceBased) and only `finalize`
  // writes that field, so a freshly edited line is briefly behind a 304. That window is DELIBERATE
  // and already covered on both sides: the write above sets `_partialRestStatus: 'indexed'`, which
  // is exactly what the finalize task selects on (workers/tasks.ts) — it bumps `finalizedAt` within
  // seconds — and a client that just wrote asks for its own data by a different cache key
  // (`?indexedAt=`, set from this response in ui table/use-dataset-edition.ts, sent by
  // composables/dataset/lines.ts instead of `?finalizedAt=`). Do NOT bump on that healthy path:
  // it would only duplicate the pipeline's own bump and churn the public validator for nothing.
  //
  // The uncovered case is a dataset that accepts line writes but that the finalize task cannot
  // select at all. readWritableDataset admits 'finalized' | 'indexed' | 'error'; finalize selects
  // `{status:'indexed'}` and `{isRest, status:'finalized', _partialRestStatus:'indexed'}` — so
  // 'error' is the hole, and there `finalizedAt` NEVER moves again: the edit stays invisible behind
  // a 304 until someone reindexes by hand, and a reloaded page has no `?indexedAt=` to escape with.
  //
  // Written as the current second TRUNCATED, via $max. Never a future value, unlike the slug bump
  // in utils/patch.ts which rounds UP to the next whole second: that one can afford to (a slug patch
  // does not wake finalize), whereas a value rounded past `now` here would be rewound by a later
  // finalize's plain-`now` $set — and a client still holding the future value sends it back as
  // `?finalizedAt=`, tripping the hard 400 in cacheHeaders.resourceBased. $max keeps it monotonic
  // against concurrent writers; values are always toISOString() strings, which compare
  // lexicographically == chronologically. `finalizedAt` is in EXCLUDED_TOP_LEVEL, so this is not a
  // covered change: no integrity stamp, no false breach. Only for an already finalized dataset —
  // the field's presence doubles as a "has been finalized" flag (datasets/service.ts).
  const finalizeWillRun = dataset.status === 'finalized' || dataset.status === 'indexed'
  if (dataset.finalizedAt && !finalizeWillRun) {
    await mongo.datasets.updateOne({ id: dataset.id },
      { $max: { finalizedAt: new Date(Math.floor(Date.now() / 1000) * 1000).toISOString() } })
  }
}

export const readLine = async (req: RequestWithRestDataset, res: Response, next: NextFunction) => {
  const dataset = reqRestDataset(req)
  const c = collection(dataset)
  const filter: Filter<DatasetLine> = { _id: req.params.lineId }
  const linesOwner = reqLinesOwnerOptional(req)
  if (linesOwner) Object.assign(filter, linesOwnerFilter(linesOwner))
  const line = await c.findOne(filter)
  if (!line) return res.status(404).send(req.__('errors.rest.unknownLine'))
  if (line._deleted) return res.status(404).send(req.__('errors.rest.unknownLine'))
  cleanLine(line)
  const updatedAt = line._updatedAt && (new Date(line._updatedAt)).toUTCString()
  if (updatedAt) {
    const ifModifiedSince = req.get('If-Modified-Since')
    if (ifModifiedSince && updatedAt === ifModifiedSince) return res.status(304).send()
    res.setHeader('Last-Modified', updatedAt)
  }
  res.send(line)
}

export const deleteLine = async (req: RequestWithRestDataset & { params: { lineId: string } }, res: Response, next: NextFunction) => {
  const dataset = reqRestDataset(req)
  const [operation] = (await applyReqTransactions(req, [{ _action: 'delete', _id: req.params.lineId }], compileSchema(dataset, !!reqUserAuthenticated(req).adminMode))).operations
  if (operation._error) return res.status(operation._status ?? 200).send(operation._error)
  await commitLines(dataset, [req.params.lineId])

  log.info(`deleted line ${operation._id} from dataset ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.rest.deleteLine', ...resourceLogFields('datasets', dataset) })

  // TODO: delete the attachment if it is the primary key ?
  res.status(204).send()
  storageUtils.updateStorage(dataset).catch((err) => log.error('failed to update storage after deleteLine', { code: 'rest-update-storage', err }))
}

// the write routes are gated by their default operation (createLine or postLine / updateLine and
// Own variants). postLine grants every _action through POST, like bulkLines does in bulk. Under
// createLine alone a body _action requesting different semantics must also hold the matching
// permission — checked here rather than in a middleware because for multipart requests the body
// is not parsed yet when the permissions middleware runs.
const alternateActionOperations: Record<string, { operationId: string, ownOperationId: string }> = {
  update: { operationId: 'updateLine', ownOperationId: 'updateOwnLine' },
  patch: { operationId: 'patchLine', ownOperationId: 'patchOwnLine' },
  delete: { operationId: 'deleteLine', ownOperationId: 'deleteOwnLine' }
}
const alternateActionOperationId = (req: RequestWithRestDataset, _action: string) => {
  const actionOperation = alternateActionOperations[_action]
  return reqLinesOwnerOptional(req) ? actionOperation.ownOperationId : actionOperation.operationId
}
const canOperation = (req: RequestWithRestDataset, operationId: string) =>
  can(reqResourceType(req), reqResource(req), operationId, reqSession(req), reqBypassPermissions(req))
const canAnyPostAction = (req: RequestWithRestDataset) =>
  !req.params.lineId && canOperation(req, reqLinesOwnerOptional(req) ? 'postOwnLine' : 'postLine')
const canAlternateAction = (req: RequestWithRestDataset, _action: string) =>
  canAnyPostAction(req) || canOperation(req, alternateActionOperationId(req, _action))
const checkAlternateActionPermission = (req: RequestWithRestDataset, _action: string) => {
  if (req.params.lineId) return // PUT: replace-shaped actions are covered by the route's updateLine gate
  if (!alternateActionOperations[_action]) return // create / createOrUpdate are covered by the route's createLine / postLine gate
  if (!canAlternateAction(req, _action)) {
    throw i18nHttpError(403, 'errors.permissions.missingNamedOperation', { operation: alternateActionOperationId(req, _action) })
  }
}

export const createOrUpdateLine = async (req: RequestWithRestDataset, res: Response, next: NextFunction) => {
  const dataset = reqRestDataset(req)
  const linesOwner = reqLinesOwnerOptional(req)
  if (linesOwner) {
    Object.assign(req.body, linesOwnerCols(linesOwner))
  } else if (reqBypassPermissions(req)) {
    // a caller under an application key bypass (share link, crowd-sourcing) acts for no account of the
    // dataset: a body _owner would let it post a line in someone else's name. This is the only line write
    // route outside own/ that accepts the bypass.
    delete req.body._owner
    delete req.body._ownerName
  }

  let _action: string = req.body._action ?? 'createOrUpdate'
  // this duplicates a check inside applyTransactions, but it is load-bearing here: without it an
  // unknown action would run manageAttachment below, then applyTransactions would throw (not set
  // operation._error), skipping rollbackUploadedAttachment and orphaning a stored attachment.
  if (!actions.includes(_action)) throw httpError(400, `action "${_action}" is unknown, use one of ${JSON.stringify(actions)}`)
  // PUT .../lines/:lineId means "replace the line at this id", patch/delete only make sense through POST .../lines
  if (req.params.lineId && (_action === 'patch' || _action === 'delete')) {
    throw i18nHttpError(400, 'errors.rest.unsupportedAction', { action: _action })
  }
  checkAlternateActionPermission(req, _action)
  // createOrUpdate replaces an existing line, which the createLine gate does not cover: without the
  // update permission it would let a caller overwrite any line whose _id or primary key it knows (an
  // anonymous form under an application key, for instance). Such a caller only creates, and gets a
  // 409 on an existing line, the same answer as an explicit _action create.
  if (_action === 'createOrUpdate' && !req.params.lineId && !canAlternateAction(req, 'update')) _action = 'create'

  const definedId = req.params.lineId || req.body._id || getLineId(req.body, dataset, true)
  if (!definedId && _action !== 'create' && _action !== 'createOrUpdate') {
    throw httpError(400, 'failed to determine required _id from primary key')
  }
  req.body._id = definedId || nanoid()

  let rawBody: Record<string, any> | undefined
  let uploadedAttachmentPath: string | undefined
  let staleAttachments: StaleAttachments | undefined
  if (_action !== 'delete') {
    // patch keeps the existing attachment unless a new one is uploaded (parity with patchLine)
    ({ rawBody, uploadedAttachmentPath, staleAttachments } = await manageAttachment({ dataset, body: req.body, file: req.file, isMultipart: !!req.is('multipart/form-data'), fixedFormBody: !!reqFixedFormBodyOptional(req), lineId: req.params.lineId }, _action === 'patch'))
  }

  const fullLine = { ...req.body, _action }
  formatLine(fullLine, dataset.schema)

  const [operation] = (await applyReqTransactions(req, [fullLine], compileSchema(dataset, !!reqUserAuthenticated(req).adminMode))).operations
  if (operation._error) {
    await rollbackUploadedAttachment(uploadedAttachmentPath)
    return res.status(operation._status ?? 200).send(operation._error)
  }
  // 304: the line hash, which includes the attachment path, did not change
  if (operation._status !== 304) await removeStaleAttachments(staleAttachments)
  await commitLines(dataset, [fullLine._id])

  if (_action === 'delete') {
    log.info(`deleted line ${operation._id} from dataset ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.rest.deleteLine', ...resourceLogFields('datasets', dataset) })
    res.status(204).send()
  } else {
    if (_action === 'patch') {
      log.info(`patched line ${operation._id} from dataset ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.rest.patchLine', ...resourceLogFields('datasets', dataset) })
    } else {
      log.info(`updated or created line ${operation._id} from dataset ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.rest.createOrUpdateLine', ...resourceLogFields('datasets', dataset) })
    }
    const line = getLineFromOperation(operation, rawBody ?? req.body)
    res.status(operation._status || (definedId ? 200 : 201)).send(cleanLine(line))
  }
  storageUtils.updateStorage(dataset).catch((err) => log.error('failed to update storage after createOrUpdateLine', { code: 'rest-update-storage', err }))
}

export const patchLine = async (req: RequestWithRestDataset, res: Response, next: NextFunction) => {
  const dataset = reqRestDataset(req)
  if (req.body._action != null && req.body._action !== 'patch') {
    throw i18nHttpError(400, 'errors.rest.unsupportedAction', { action: String(req.body._action) })
  }
  const { rawBody, uploadedAttachmentPath, staleAttachments } = await manageAttachment({ dataset, body: req.body, file: req.file, isMultipart: !!req.is('multipart/form-data'), fixedFormBody: !!reqFixedFormBodyOptional(req), lineId: req.params.lineId }, true)
  const fullLine = { _action: 'patch', _id: req.params.lineId, ...req.body }
  formatLine(fullLine, dataset.schema)

  const [operation] = (await applyReqTransactions(req, [fullLine], compileSchema(dataset, !!reqUserAuthenticated(req).adminMode))).operations
  if (operation._error) {
    await rollbackUploadedAttachment(uploadedAttachmentPath)
    return res.status(operation._status ?? 200).send(operation._error)
  }
  if (operation._status !== 304) await removeStaleAttachments(staleAttachments)
  await commitLines(dataset, [fullLine._id])

  log.info(`patched line ${operation._id} from dataset ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.rest.patchLine', ...resourceLogFields('datasets', dataset) })

  const line = getLineFromOperation(operation, rawBody ?? req.body)
  res.status(200).send(cleanLine(line))
  storageUtils.updateStorage(dataset).catch((err) => log.error('failed to update storage after patchLine', { code: 'rest-update-storage', err }))
}

export const deleteAllLines = async (req: RequestWithRestDataset, res: Response, next: NextFunction) => {
  const dataset = reqRestDataset(req)
  // integrity (target 3): dropping the collection would silently destroy the lines the locked
  // anchors still vouch for — deletions must go through the transaction path (tombstones)
  if (dataset.integrity?.active) throw i18nHttpError(400, 'errors.rest.deleteAllIntegrity')
  await initDataset(dataset)
  const indexName = await initDatasetIndex(dataset)
  await switchAlias(dataset, indexName)

  log.info(`deleted all lines from dataset ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.rest.deleteAllLines', ...resourceLogFields('datasets', dataset) })

  // initDatasetIndex above replaced the index -> re-stamp, else a legacy stamp survives over a
  // new-shape index
  // the fresh empty index is trivially fully stamped with _bytes (same reasoning as routes/write.ts)
  await mongo.datasets.updateOne({ id: dataset.id }, { $set: { _partialRestStatus: 'updated', _indexShape: NEW_INDEX_SHAPE, _esLineBytes: true } })

  res.status(204).send()
  storageUtils.updateStorage(dataset).catch((err) => log.error('failed to update storage after deleteAllLines', { code: 'rest-update-storage', err }))
}

type ReqFile = { filename: string, originalname: string, mimetype: string, path: string }

export const bulkLines = async (req: RequestWithRestDataset & { files?: { attachments?: ReqFile[], actions?: ReqFile[] } }, res: Response, next: NextFunction) => {
  const dataset = reqRestDataset(req)
  // the attachments archive is consumed later by the worker, but only once it was recorded on the dataset
  const attachmentsFile = req.files?.attachments?.[0]
  let attachmentsRecorded = false
  try {
    const validate = compileSchema(dataset, !!reqUserAuthenticated(req).adminMode)
    const drop = req.query.drop === 'true'
    // integrity (target 3): the drop tmp-collection swap would silently destroy the lines the
    // locked anchors still vouch for — bulk deletions must go through the transaction path
    if (drop && dataset.integrity?.active) throw i18nHttpError(400, 'errors.rest.dropIntegrity')
    // drop swaps the whole collection for one holding only this request's lines: on the own-lines
    // routes that would delete every other user's lines
    if (drop && reqLinesOwnerOptional(req)) throw i18nHttpError(400, 'errors.rest.dropOwnLines')

    // no buffering of this response in the reverse proxy
    res.setHeader('X-Accel-Buffering', 'no')

    // If attachments are sent, add them to the existing ones
    // an archive is extracted into the whole dataset's attachments folder and every line referencing
    // one of its file names is reindexed, whoever owns it: a contributor limited to their own lines
    // would overwrite other users' files. Their attachments go through the single-line routes.
    if (attachmentsFile && reqLinesOwnerOptional(req)) {
      throw i18nHttpError(400, 'errors.rest.attachmentsOwnLines')
    }
    if (attachmentsFile) {
      await mongo.datasets.updateOne({ id: dataset.id }, { $push: { _newRestAttachments: (drop ? 'drop:' : '') + attachmentsFile.filename } })
      attachmentsRecorded = true
    }

    // The list of actions/operations/transactions is either in a "actions" file
    // or directly in the body.
    // The input stream is built lazily, right when it is handed to pump(): pump
    // attaches its 'error' handler synchronously, so a failure to open/read it
    // (e.g. the temp file vanished because of a concurrent request) rejects the
    // pipeline instead of crashing the process with an unhandled 'error' event.
    let getInputStream: () => Readable
    // size of what getInputStream() reads, for the progress written in the response (see below)
    let inputSize: number | undefined
    let mimeType, skipDecoding
    const transactionSchema = [...dataset.schema, { key: '_id', type: 'string' }, { key: '_action', type: 'string' }]
    let fileProps = {
      fieldsDelimiter: req.query.sep || ',',
      escape: '"',
      quote: '"',
      newline: '\n'
    }
    if (req.files && req.files.actions && req.files.actions.length) {
      mimeType = mime.lookup(req.files.actions[0].originalname) || 'application/x-ndjson'

      if (req.files.actions[0].mimetype === 'application/zip') {
        // handle .zip archive
        const directory = await unzipper.Open.file(req.files.actions[0].path)
        if (directory.files.length !== 1) return res.status(400).type('text/plain').send('only accept zip archive with a single file inside')
        mimeType = mime.lookup(directory.files[0].path)
        inputSize = directory.files[0].uncompressedSize
        getInputStream = () => directory.files[0].stream()
      } else if (tabularTypes.has(req.files.actions[0].mimetype)) {
        const actionFile = req.files.actions[0]
        const destination = actionFile.path + '.csv'
        const { sheetToCsv } = await import('../../../../xlsx-reader/index.js')
        const conversion = sheetToCsvQueue.then(() => sheetToCsv(actionFile.path, destination))
        sheetToCsvQueue = conversion.catch(() => {})
        await conversion
        req.files.actions.push({
          originalname: actionFile.originalname + '.csv',
          filename: actionFile.filename + '.csv',
          mimetype: 'text/csv',
          path: destination
        })
        getInputStream = () => fs.createReadStream(destination)
        inputSize = (await fs.stat(destination)).size
        mimeType = 'text/csv'
        fileProps = { fieldsDelimiter: ',', escape: '"', quote: '"', newline: '\n' }
      } else {
        const actionsPath = req.files.actions[0].path
        getInputStream = () => fs.createReadStream(actionsPath)
        // a .gz file is counted compressed, on both sides of the ratio
        inputSize = (await fs.stat(actionsPath)).size
        // handle .csv.gz file or other .gz files
        if (req.files.actions[0].originalname.endsWith('.gz')) {
          mimeType = mime.lookup(req.files.actions[0].originalname.slice(0, -3))
          if (mimeType) mimeType += '+gzip'
        }
      }
    } else {
      getInputStream = () => req
      skipDecoding = true
      const contentType = req.get('Content-Type')
      mimeType = (contentType && contentType.split(';')[0]) || 'application/json'
    }

    if (!mimeType) return res.status(400).type('text/plain').send('unknown file extension')

    let tmpDataset: RestDataset | undefined
    if (drop) {
      tmpDataset = { ...dataset, id: dataset.id + '-' + nanoid() + '-tmp-bulk' }
      await initDataset(tmpDataset)
    }

    // these formats are read strictly as is
    const raw = mimeType === 'application/x-ndjson' || mimeType === 'application/json'
    const contentLength = Number(req.get('content-length'))
    if (skipDecoding && !isNaN(contentLength)) inputSize = contentLength

    // mandatory extensions force in-memory processing — reject upfront when the
    // request would have been queued for async indexing (see commitLines below).
    const hasMandatoryExtension = !!(dataset.extensions ?? []).find((e: any) => e.active && e.mandatory)
    const willGoAsync = req.query.async === 'true' || (!isNaN(contentLength) && contentLength > config.elasticsearch.maxBulkChars)
    if (hasMandatoryExtension && willGoAsync) {
      return res.status(400).type('text/plain').send(req.__('errors.rest.mandatoryExtensionInMemory', { max: String(config.elasticsearch.maxBulkChars) }))
    }

    const parseStreams = transformFileStreams(mimeType, transactionSchema, null, fileProps, raw, true, null, skipDecoding, dataset, true, false)

    const summary = initSummary()
    const transactionStream = new TransactionStream({ dataset, sessionState: reqSessionAuthenticated(req), linesOwner: reqLinesOwnerOptional(req), validate, summary, tmpDataset, who: whoFromReq(req) })

    // we try both to have a HTTP failure if the transactions are clearly badly formatted
    // and also to start writing in the HTTP response as soon as possible to limit the timeout risks.
    // The response body is the JSON summary preceded by whitespace (still valid JSON, so API clients
    // are unaffected): a space keeps the connection alive, and each "\n" before the summary is one
    // thousandth of the input read, so the UI can show the progress of the processing (1000 = the
    // input was entirely read, the operation is being finalized).
    let firstBatch = true
    let bytesRead = 0
    let progressWritten = 0
    const writeProgress = (permille: number) => {
      if (firstBatch || res.destroyed) return
      permille = Math.min(1000, permille)
      let chunk = ' '
      if (permille > progressWritten) {
        chunk = '\n'.repeat(permille - progressWritten) + chunk
        progressWritten = permille
      }
      res.write(chunk)
    }
    const readPermille = () => inputSize ? Math.min(999, Math.floor(bytesRead * 1000 / inputSize)) : 0
    transactionStream.on('batch', () => {
      if (firstBatch) {
        res.writeHead(!summary.nbOk && summary.nbErrors ? 400 : 200, { 'Content-Type': 'application/json' })
        firstBatch = false
      }
      writeProgress(readPermille())
    })
    // a batch can be long (and so can the finalization of a drop): keep writing
    const keepAliveInterval = setInterval(() => writeProgress(progressWritten), 10000)

    // the client went away (cancel button, closed tab…): stop at the end of the current batch instead
    // of processing a file nobody waits for (and swapping the whole collection in drop mode)
    const onClose = () => {
      if (!res.writableFinished) transactionStream.aborted = true
    }
    res.on('close', onClose)

    const counter = new Transform({
      transform (chunk, encoding, cb) {
        bytesRead += chunk.length
        cb(null, chunk)
      }
    })

    try {
      await pump(
        getInputStream(),
        counter,
        ...parseStreams,
        transactionStream
      )
      writeProgress(1000)
      if (drop && tmpDataset) {
        if (summary.nbErrors) {
          summary.cancelled = true
          await collection(tmpDataset).drop()
        } else {
          await createTmpMissingRevisions(tmpDataset, dataset, reqSessionAuthenticated(req))
          await collection(dataset).drop()
          await collection(tmpDataset).rename(collectionName(dataset))
          summary.dropped = true
          await mongo.datasets.updateOne({ id: dataset.id }, { $set: { status: 'analyzed' } })
        }
      } else {
        if (!attachmentsFile && req.query.async !== 'true' && summary._ids && !isNaN(contentLength) && contentLength <= config.elasticsearch.maxBulkChars) {
          await commitLines(dataset, [...summary._ids])
          summary.indexedAt = new Date().toISOString()
        } else {
          await mongo.datasets.updateOne({ id: dataset.id }, { $set: { _partialRestStatus: 'updated' } })
        }
      }
    } catch (err: any) {
      let status = err.status ?? err.statusCode ?? 500
      let message = err.message
      // a low-level read error on the uploaded payload (for instance the temp
      // file removed by a concurrent request) is a transient client-side
      // problem: surface it as a 400 rather than logging an internal error
      if (status === 500 && typeof err.code === 'string' && ['ENOENT', 'EACCES', 'EISDIR', 'EBADF', 'EPERM'].includes(err.code)) {
        status = 400
        message = req.__('errors.rest.transactionsUnreadable')
      }
      if (status === 500) log.error('bulk lines operation failed', { code: 'bulk-lines', err })
      if (firstBatch) {
        res.writeHead(status, { 'Content-Type': 'application/json' })
      }
      summary.nbErrors += 1
      summary.errors.push({ line: -1, error: message, status })

      if (drop) {
        summary.cancelled = true
        if (tmpDataset) await collection(tmpDataset).drop()
      } else if (summary.nbOk) {
        // the batches applied before the failure are in mongo, flagged _needsIndexing: let the worker index them
        await mongo.datasets.updateOne({ id: dataset.id }, { $set: { _partialRestStatus: 'updated' } })
      }
    } finally {
      clearInterval(keepAliveInterval)
      res.off('close', onClose)
    }
    for (const warning of parseStreams.map(p => p.__warning)) {
      if (warning) {
        summary.nbWarnings += 1
        summary.warnings.push({ line: -1, warning })
      }
    }

    const result: any = { ...summary }
    delete result._ids

    const { nbOk, nbNotModified, nbErrors, nbWarnings, nbCreated, nbModified, nbDeleted, cancelled } = result
    log.info(`applied operations in bulk to dataset ${dataset.slug} (${dataset.id})`, { code: 'df.datasets.rest.bulkLines', ...resourceLogFields('datasets', dataset), nbOk, nbNotModified, nbErrors, nbWarnings, nbCreated, nbModified, nbDeleted, cancelled })

    res.write(JSON.stringify(result, null, 2))
    res.end()

    storageUtils.updateStorage(dataset).catch((err) => log.error('failed to update storage after bulkLines', { code: 'rest-update-storage', err }))
  } finally {
    // best-effort cleanup: never let a temp-file removal error (e.g. the file
    // already gone) mask the response or escape as an unhandled rejection
    for (const file of req.files?.actions || []) {
      await fs.remove(file.path).catch((err) => log.warn('failed to clean up bulk actions temp file', { code: 'rest-bulk-cleanup', path: file.path, err }))
    }
    if (attachmentsFile && !attachmentsRecorded) {
      await filesStorage.removeFile(attachmentsFile.path).catch((err) => log.warn('failed to clean up bulk attachments temp file', { code: 'rest-bulk-cleanup', path: attachmentsFile.path, err }))
    }
  }
}

export const syncAttachmentsLines = async (req: RequestWithRestDataset, res: Response, next: NextFunction) => {
  const dataset = reqRestDataset(req)
  const validate = compileSchema(dataset, !!reqUserAuthenticated(req).adminMode)

  const pathField = dataset.schema.find(f => f['x-refersTo'] === 'http://schema.org/DigitalDocument')
  if (!pathField) {
    throw i18nHttpError(400, 'errors.rest.syncNoAttachment')
  }
  if (!dataset.primaryKey || dataset.primaryKey.length !== 1 || dataset.primaryKey[0] !== pathField.key) {
    throw i18nHttpError(400, 'errors.rest.syncAttachmentNotPrimaryKey')
  }

  const files = await lsAttachments(dataset)
  const toDelete = await collection(dataset)
    .find({ [pathField.key]: { $nin: files } })
    .limit(10000).project({ [pathField.key]: 1 }).toArray()

  const filesStream = new Readable({ objectMode: true })
  for (const file of files) {
    filesStream.push({ [pathField.key]: file })
  }
  for (const doc of toDelete) {
    filesStream.push({ ...doc, _action: 'delete' })
  }
  filesStream.push(null)

  const summary = initSummary()
  const transactionStream = new TransactionStream({ dataset, sessionState: reqSessionAuthenticated(req), linesOwner: reqLinesOwnerOptional(req), validate, summary, who: whoFromReq(req) })
  await pump(filesStream, transactionStream)

  await mongo.datasets.updateOne({ id: dataset.id }, { $set: { _partialRestStatus: 'updated' } })
  await storageUtils.updateStorage(dataset)

  res.send(summary)
}

export const readRevisions = async (req: RequestWithRestDataset, res: Response, next: NextFunction) => {
  const dataset = reqRestDataset(req)
  if (!dataset.rest.history) {
    return res.status(400).type('text/plain').send(req.__('errors.rest.historyDisabled'))
  }
  const rc = revisionsCollection(dataset)
  const filter: Filter<DatasetLineRevision> = req.params.lineId ? { _lineId: req.params.lineId } : {}
  const linesOwner = reqLinesOwnerOptional(req)
  if (linesOwner) Object.assign(filter, linesOwnerFilter(linesOwner))
  const countFilter = { ...filter }
  if (req.query.before && typeof req.query.before === 'string') filter._i = { $lt: parseInt(req.query.before) }

  const [, size] = findUtils.pagination(req.query)
  const [total, results] = await Promise.all([
    rc.countDocuments(countFilter),
    rc.find(filter).sort({ _i: -1 }).limit(size).project({}).toArray()
  ])
  for (const r of results) {
    r._id = r._lineId
    delete r._lineId
  }

  const response: { total: number, results: Partial<DatasetLineRevision>[], next?: string } = { total, results }

  if (size && results.length === size) {
    const nextLinkURL = new URL(`${reqPublicBaseUrl(req)}${req.originalUrl}`)
    for (const key of Object.keys(req.query)) {
      if (key !== 'page') nextLinkURL.searchParams.set(key, req.query[key])
    }
    nextLinkURL.searchParams.set('before', results[results.length - 1]._i)
    const link = new LinkHeader()
    link.set({ rel: 'next', uri: nextLinkURL.href })
    res.set('Link', link.toString())
    response.next = nextLinkURL.href
  }

  res.send(response)
}

export const readStreams = async (dataset: RestDataset, filter = {}, progress?: { inc: (i: number) => void }) => {
  const c = collection(dataset)
  let inc: number
  if (progress) {
    const count = await c.countDocuments(filter)
    inc = 100 / count
  }
  return [
    c.find(filter).batchSize(100).stream(),
    new Transform({
      objectMode: true,
      transform (chunk, encoding, cb) {
        if (progress) progress.inc(inc)
        // now _i should always be defined, but keep the OR for retro-compatibility
        chunk._i = chunk._i || chunk._updatedAt.getTime()
        cb(null, chunk)
      }
    })
  ]
}

export const writeExtendedStreams = (dataset: RestDataset, extensions: RestDataset['extensions']) => {
  // INVARIANT (integrity): the columns written back here are exactly the ones the integrity
  // module excludes from the covered line body — the extender writes OUTSIDE the transaction
  // pipeline (unstamped), so any column it wrote that the relay/checker still covered would
  // false-breach every organic write-then-extend flow. extensionOwnedKeys IS that exclusion
  // set: one shared source of truth instead of two mirrored implementations, so the write-back
  // and the coverage exclusion can never drift apart.
  const ownedKeys = extensionOwnedKeys(extensions)
  const patchedKeys = [...ownedKeys]
  // a pass over some of the active extensions only (an extension whose definition changed) must
  // not clear _needsExtending: a line written by a bulk and not extended yet would keep only
  // that extension's columns, the others staying empty for good (its hash is unchanged, so
  // resending it does not help). The flag stays, and the next pass applies all the extensions.
  const appliesAllExtensions = [...extensionOwnedKeys(dataset.extensions?.filter(e => e.active))].every(key => ownedKeys.has(key))
  const c = collection(dataset)
  // batched write-back: one bulkWrite per batch instead of one updateOne round-trip per line
  let bulkOps: AnyBulkWriteOperation<DatasetLine>[] = []
  const flush = async () => {
    if (!bulkOps.length) return
    const ops = bulkOps
    bulkOps = []
    await c.bulkWrite(ops, { ordered: false })
  }
  return [new Writable({
    objectMode: true,
    async write (item, encoding, cb) {
      try {
        const $set: Record<string, any> = { _needsIndexing: true }
        const $unset: Record<string, 1> = appliesAllExtensions ? { _needsExtending: 1 } : {}
        for (const key of patchedKeys) {
          // the mongo client drops undefined values (ignoreUndefined), so a missing value must be
          // an explicit $unset, or the column would keep its previous value
          if (item[key] !== undefined) $set[key] = item[key]
          else $unset[key] = 1
        }
        const patch: UpdateFilter<DatasetLine> = { $set }
        // older MongoDB versions reject an empty operator
        if (Object.keys($unset).length) patch.$unset = $unset
        // only write back onto the version of the line that was extended: a line rewritten
        // meanwhile (a bulk recreating a line the TTL just deleted, for instance) keeps its
        // _needsExtending flag and is extended again, instead of receiving values computed
        // from its previous content
        const filter: Filter<DatasetLine> = { _id: item._id, _hash: item._hash ?? null }
        if (item._updatedAt) filter._updatedAt = item._updatedAt
        bulkOps.push({ updateOne: { filter, update: patch } })
        if (bulkOps.length >= config.mongo.maxBulkOps) await flush()
        cb()
      } catch (err: any) {
        cb(err)
      }
    },
    async final (cb) {
      try {
        await flush()
        cb()
      } catch (err: any) {
        cb(err)
      }
    }
  })]
}

class MarkIndexedStream extends Writable {
  c: Collection<DatasetLine>
  buffer: DatasetLine[] = []

  constructor (dataset: RestDataset) {
    super({ objectMode: true })
    this.c = collection(dataset)
  }

  // batched read-back: one $in query per batch instead of one findOne per line
  async flush () {
    if (!this.buffer.length) return
    const chunks = this.buffer
    this.buffer = []
    const updatedAts = new Map<string, number>()
    const cursor = this.c.find({ _id: { $in: chunks.map(c => c._id) } }, { projection: { _updatedAt: 1 } })
    for await (const line of cursor) {
      if (line._updatedAt) updatedAts.set(line._id, line._updatedAt.getTime())
    }
    let i = 0
    const bulkOp = this.c.initializeUnorderedBulkOp()
    for (const chunk of chunks) {
      // if the line was updated in the interval since reading for indexing
      // do not mark it as properly indexed
      if (chunk._updatedAt && updatedAts.get(chunk._id) === chunk._updatedAt.getTime()) {
        i += 1
        if (chunk._deleted) {
          // integrity (target 3): a tombstone awaiting historization must survive until its
          // deletion revision ships — the lines relay purges it once both flags are gone
          bulkOp.find({ _id: chunk._id, _needsHistorizing: { $exists: false } }).deleteOne()
          bulkOp.find({ _id: chunk._id, _needsHistorizing: { $exists: true } }).updateOne({ $unset: { _needsIndexing: '' } })
        } else {
          bulkOp.find({ _id: chunk._id }).updateOne({ $unset: { _needsIndexing: '' } })
        }
      }
    }
    if (i) await bulkOp.execute()
  }

  async _write (chunk: DatasetLine, encoding: BufferEncoding, cb: (error?: Error) => void) {
    try {
      this.buffer.push(chunk)
      if (this.buffer.length >= config.mongo.maxBulkOps) await this.flush()
      cb()
    } catch (err: any) {
      cb(err)
    }
  }

  async _final (cb: (err?: Error) => void) {
    try {
      await this.flush()
      cb()
    } catch (err: any) {
      cb(err)
    }
  }
}

export const markIndexedStream = (dataset: RestDataset) => {
  return new MarkIndexedStream(dataset)
}

export const count = (dataset: RestDataset, filter?: Filter<DatasetLine>) => {
  const c = collection(dataset)
  if (filter) return c.countDocuments(filter)
  else return c.estimatedDocumentCount()
}

export const applyTTL = async (dataset: RestDataset) => {
  const ttl = dataset.rest.ttl
  if (!ttl) return
  // the property is interpolated in a query string: it must be a column of the dataset
  if (!dataset.schema?.some(p => p.key === ttl.prop)) return
  // delay.unit is often absent (the UI only sends delay.value and schema defaults are not
  // injected at validation), and moment interprets an undefined unit as milliseconds
  const qs = `${ttl.prop}:[* TO ${moment().subtract(ttl.delay.value, ttl.delay.unit || 'days').toISOString()}]`

  const summary = initSummary()
  // @ts-ignore
  const iter = iterHits(dataset, { size: 1000, qs })
  await pump(
    // tight hwm: see comment at api-compat/ods/index.ts — keep ~1-2 batches in flight rather than
    // the default 16 to bound per-stream retained memory.
    Readable.from(iter, { highWaterMark: 2 }),
    // @ts-ignore
    new Transform({
      objectMode: true,
      writableHighWaterMark: 2,
      transform (hits, encoding, callback) {
        for (const hit of hits) {
          this.push({ _action: 'delete', _id: hit._id })
        }
        callback(null)
      }
    }),
    new TransactionStream({ dataset, summary })
  )
  const patch: UpdateFilter<RestDataset> = { 'rest.ttl.checkedAt': new Date().toISOString() }
  if (summary.nbOk) patch._partialRestStatus = 'updated'

  await mongo.datasets
    .updateOne({ id: dataset.id }, { $set: patch })
}

import path from 'node:path'
import type { DatasetTask } from './types.ts'
import { Piscina } from 'piscina'
import config from '#config'
import { basicTypes, csvTypes } from '../datasets/utils/types.ts'
import moment from 'moment'
import { piscinaGauge } from '../misc/utils/metrics.ts'
import { type ResourceType } from '#types'
import { type AccountKeys } from '@data-fair/lib-express'
import testEvents from '../misc/utils/test-events.ts'
import { capturedNotifications as _testNotifBuffer } from '../misc/utils/test-notif-buffer.ts'
import eventsQueue from '@data-fair/lib-node/events-queue.js'
import log from '@data-fair/lib-node/log.js'

const createWorkers = () => {
  const workers = {
    // IO based worker for all small-ish tasks that we don't want to be blocked by longer tasks
    shortProcessor: new Piscina({
      filename: path.resolve(import.meta.dirname, './short-processor/index.ts'),
      minThreads: 0,
      idleTimeout: 60 * 1000,
      maxThreads: 1,
      concurrentTasksPerWorker: config.worker.baseConcurrency * 4,
      closeTimeout: config.worker.closeTimeout,
      resourceLimits: {
        maxOldGenerationSizeMb: 512
      }
    }),
    // mostly IO bound worker for anything that is mostly about moving files, downloading files, etc
    filesManager: new Piscina({
      filename: path.resolve(import.meta.dirname, './files-manager/index.ts'),
      minThreads: 0,
      idleTimeout: 60 * 1000,
      maxThreads: 1,
      concurrentTasksPerWorker: config.worker.baseConcurrency * 2,
      closeTimeout: config.worker.closeTimeout,
      resourceLimits: {
        maxOldGenerationSizeMb: 512
      }
    }),
    // files analysis and normalization can be quite memory and cpu hungry, better to use thread segregation and a small concurrency
    filesProcessor: new Piscina({
      filename: path.resolve(import.meta.dirname, './files-processor/index.ts'),
      minThreads: 0,
      idleTimeout: 60 * 1000,
      maxThreads: config.worker.baseConcurrency,
      concurrentTasksPerWorker: 1,
      closeTimeout: config.worker.closeTimeout,
      resourceLimits: {
        maxOldGenerationSizeMb: 1024
      }
    }),
    // a worker that works on large batches of data, mostly IO and sometimes CPU intensive but streamed so memory should be ok
    batchProcessor: new Piscina({
      filename: path.resolve(import.meta.dirname, './batch-processor/index.ts'),
      minThreads: 0,
      idleTimeout: 60 * 1000,
      maxThreads: 1,
      concurrentTasksPerWorker: config.worker.baseConcurrency * 2,
      closeTimeout: config.worker.closeTimeout,
      resourceLimits: {
        maxOldGenerationSizeMb: 512
      }
    })
  }

  for (const [name, worker] of Object.entries(workers)) {
    // a pool emits 'error' when a thread dies with no task in flight (e.g. OOM); without a listener it crashes the process
    worker.on('error', (err) => log.error(`${name} worker error`, { code: 'piscina-worker-error', worker: name, err }))
    worker.on('message', (message) => {
      if (!(message as any)?.topic?.key) return
      if (process.env.NODE_ENV === 'development') {
        _testNotifBuffer.push(message)
        testEvents.emit('notification', message)
      }
      // workers forward events here; their own queue can't drain (Piscina suspends them)
      if (config.privateEventsUrl) eventsQueue.pushEvent(message)
    })
  }

  return workers
}

export const workers = createWorkers()
piscinaGauge(workers)

log.info(`Workers are configured with a base concurrency of ${config.worker.baseConcurrency}. You should allocate about ${2 * config.worker.baseConcurrency}GB of memory.`)

type PendingTask = {
  type: ResourceType,
  slug: string,
  id: string,
  owner: AccountKeys,
  startedAt: string
}

export const pendingTasks = {
  shortProcessor: {} as Record<string, PendingTask>,
  filesManager: {} as Record<string, PendingTask>,
  filesProcessor: {} as Record<string, PendingTask>,
  batchProcessor: {} as Record<string, PendingTask>
}

const isNormalizedMongoFilter = (draft = false, not = false) => {
  const prefix = draft ? 'draft.' : ''
  const conditions: any[] = [
    { [prefix + 'status']: 'stored', [prefix + 'originalFile.mimetype']: { $in: basicTypes } },
    { [prefix + 'status']: 'normalized' }
  ]
  if (draft) {
    conditions.push({ 'draft.status': 'stored', 'draft.originalFile': { $exists: false }, 'originalFile.mimetype': { $in: basicTypes } })
  }
  return { [not ? '$nor' : '$or']: conditions }
}

const isValidatedMongoFilter = (prefix = '') => ({
  $or: [
    { [prefix + 'file']: { $exists: 1 }, [prefix + 'status']: 'validated' },
    { isRest: true, status: 'analyzed' }
  ]
})
const activeExtensionMongoFilter = (draft = false, not = false) => {
  const prefix = draft ? 'draft.' : ''
  const conditions: any[] = [{ [prefix + 'extensions.active']: true }]
  if (draft) {
    conditions.push({ 'extensions.active': true, 'draft.extensions': { $exists: false } })
  }
  return { [not ? '$nor' : '$or']: conditions }
}

const noActiveDraftFilter = { 'draft.status': { $in: [null, 'finalized', 'error'] } }

const datasetTasks: DatasetTask[] = [{
  name: 'initialize',
  eventsPrefix: 'initialize',
  worker: 'filesManager',
  mongoFilter: () => ({ $or: [{ status: 'created', ...noActiveDraftFilter }, { 'draft.status': 'created' }] })
}, {
  name: 'storeFile',
  eventsPrefix: 'store',
  worker: 'filesManager',
  mongoFilter: () => ({ $or: [{ status: 'loaded', ...noActiveDraftFilter }, { 'draft.status': 'loaded' }] })
}, {
  name: 'normalizeFile',
  eventsPrefix: 'normalize',
  worker: 'filesProcessor',
  mongoFilter: () => ({
    $or: [
      { $and: [{ status: 'stored', ...noActiveDraftFilter }, isNormalizedMongoFilter(false, true)] },
      { $and: [{ 'draft.status': 'stored' }, isNormalizedMongoFilter(true, true)] },
    ]
  })
}, {
  name: 'analyzeCsv',
  eventsPrefix: 'analyze',
  worker: 'filesProcessor',
  mongoFilter: () => ({
    $or: [
      { $and: [isNormalizedMongoFilter(), noActiveDraftFilter, { 'file.mimetype': { $in: csvTypes } }] },
      {
        $and: [isNormalizedMongoFilter(true), {
          $or: [
            { 'draft.file.mimetype': { $in: csvTypes } },
            { 'draft.file': { $exists: false }, 'file.mimetype': { $in: csvTypes } }
          ]
        }]
      }
    ]
  })
}, {
  name: 'analyzeGeojson',
  eventsPrefix: 'analyze',
  worker: 'filesProcessor',
  mongoFilter: () => ({
    $or: [
      { $and: [isNormalizedMongoFilter(), noActiveDraftFilter, { 'file.mimetype': 'application/geo+json' }] },
      {
        $and: [isNormalizedMongoFilter(true), {
          $or: [
            { 'draft.file.mimetype': 'application/geo+json' },
            { 'draft.file': { $exists: false }, 'file.mimetype': 'application/geo+json' }
          ]
        }]
      }
    ]
  })
}, {
  name: 'validateFile',
  eventsPrefix: 'validate',
  worker: 'batchProcessor',
  mongoFilter: () => ({
    $or: [
      { file: { $exists: true }, status: { $in: ['analyzed', 'validation-updated'] }, ...noActiveDraftFilter },
      // also pick up file datasets in 'validated' status with active extensions
      // (set by preparePatch when the user patches extensions on a finalized dataset)
      { $and: [{ file: { $exists: true }, status: 'validated', ...noActiveDraftFilter }, activeExtensionMongoFilter()] },
      { 'draft.file': { $exists: true }, 'draft.status': { $in: ['analyzed', 'validation-updated'] } },
      { $and: [{ 'draft.file': { $exists: true }, 'draft.status': 'validated' }, activeExtensionMongoFilter(true)] }
    ]
  })
}, {
  name: 'extend',
  eventsPrefix: 'extend',
  worker: 'batchProcessor',
  mongoFilter: () => ({
    $or: [
      // initial extension run for a newly created REST dataset with active extensions
      { isRest: true, status: 'analyzed', 'extensions.active': true, ...noActiveDraftFilter },
      // incremental extension run after _bulk_lines sets _partialRestStatus: 'updated'
      { isRest: true, status: 'finalized', 'extensions.active': true, _partialRestStatus: 'updated' },
      // extension re-run when an extension is marked needsUpdate
      { isRest: true, status: 'finalized', extensions: { $elemMatch: { active: true, needsUpdate: true } }, _partialRestStatus: null }
    ]
  })
}, {
  name: 'indexLines',
  eventsPrefix: 'index',
  worker: 'batchProcessor',
  mongoFilter: () => ({
    $or: [
      { $and: [isValidatedMongoFilter(), noActiveDraftFilter, activeExtensionMongoFilter(false, true)] },
      { $and: [isValidatedMongoFilter('draft.'), activeExtensionMongoFilter(true, true)] },
      { status: 'extended', ...noActiveDraftFilter },
      { 'draft.status': 'extended' },
      { isRest: true, status: 'finalized', _partialRestStatus: 'extended' },
      { isRest: true, status: 'finalized', _partialRestStatus: 'updated', extensions: { $not: { $elemMatch: { active: true } } } }
    ]
  })
}, {
  name: 'finalize',
  eventsPrefix: 'finalize',
  worker: 'shortProcessor',
  mongoFilter: () => ({
    $or: [
      { status: 'indexed', ...noActiveDraftFilter },
      { 'draft.status': 'indexed' },
      { isRest: true, status: 'finalized', _partialRestStatus: 'indexed' }
    ]
  }),
}, {
  name: 'historize',
  worker: 'shortProcessor',
  // gated to the settled states, like historizeLines below: a covered patch can set the stamp
  // AND pipeline work in the same write (schema/extensions patch, pipeline-routed restore), so
  // an unnarrowed filter would durably match this dataset together with extend/indexLines —
  // the transient statuses (and extend's settled-status needsUpdate trigger) belong to the
  // pipeline, which re-stamps on finalize *preserving* a pre-set context (see
  // short-processor/finalize.ts). Anchoring only at settle also avoids historizing interim
  // covered states mid-pipeline. Same visible deferral as historizeLines: the checker reports
  // 'unknown' while the stamp is pending.
  mongoFilter: () => ({
    _needsHistorizing: { $exists: true },
    status: { $in: ['finalized', 'error'] },
    _partialRestStatus: null,
    extensions: { $not: { $elemMatch: { active: true, needsUpdate: true } } }
  })
}, {
  name: 'historizeLines',
  worker: 'shortProcessor',
  // gated to the settled REST state (status finalized, no pending partial pass) so this stays
  // exclusive of finalize/indexLines/extend, which all own the transient states in between — a
  // hint set while a dataset is still mid its very first pipeline run just waits it out. Also
  // defers to a pending dataset-level _needsHistorizing (the metadata anchor, e.g. re-stamped by
  // every finalize pass on an integrity-active dataset): both hints can legitimately be pending
  // together, so this orders them rather than racing the same document across two tasks at once.
  // narrowed beyond the hint flag to keep dev's exclusive-task-selection assertion quiet
  // (finalize/indexLines/extend run at other statuses; the dataset-level historize outbox
  // must clear first). Deliberate consequence: a dataset stuck in status 'error' accepts
  // line writes but defers draining until it recovers — the checker reports 'unknown'
  // while stamps are pending, so the deferral is visible, not silent
  mongoFilter: () => ({ isRest: true, status: 'finalized', _partialRestStatus: null, _needsHistorizing: { $exists: false }, _needsHistorizingLines: true })
}, {
  name: 'renewApiKey',
  worker: 'shortProcessor',
  mongoFilter: () => ({ 'readApiKey.active': true, 'readApiKey.renewAt': { $lt: new Date().toISOString() } })
}, {
  name: 'manageTTL',
  worker: 'shortProcessor',
  mongoFilter: () => ({
    status: 'finalized',
    count: { $gt: 0 },
    isRest: true,
    'rest.ttl.active': true,
    _partialRestStatus: null,
    $or: [{ 'rest.ttl.checkedAt': { $lt: moment().subtract(1, 'hours').toISOString() } }, { 'rest.ttl.checkedAt': { $exists: false } }]
  })
}, {
  name: 'errorRetry',
  worker: 'shortProcessor',
  mongoFilter: () => ({
    $or: [
      { status: 'error', errorStatus: { $exists: true }, errorRetry: { $lt: new Date().toISOString() }, ...noActiveDraftFilter },
      { 'draft.status': 'error', 'draft.errorStatus': { $exists: true }, 'draft.errorRetry': { $lt: new Date().toISOString() } }
    ]
  })
}, {
  name: 'autoUpdateExtension',
  worker: 'shortProcessor',
  mongoFilter: () => ({ status: 'finalized', isRest: true, 'extensions.nextUpdate': { $lt: new Date().toISOString() } })
}, {
  name: 'computeDatasetSearchIndex',
  worker: 'shortProcessor',
  // Single sparse-indexable predicate on purpose: an $or against a sparse index selects badly.
  // No eventsPrefix — this is bookkeeping, not user-visible activity, so it writes no journal.
  // Because the predicate does not mention `status`, a failure would not stop the resource from
  // matching: the task clears the flag itself even when the recompute fails, and must never let an
  // error reach the generic handler (see drainSearchIndex in short-processor/index.ts).
  mongoFilter: () => ({ _needsSearchIndex: true })
}, {
  name: 'computeGeoDensity',
  worker: 'shortProcessor',
  // backfill of the geographic density (docs/architecture/map-tiles.md, "Density and prepared tiles"):
  // selected on the flag alone like computeDatasetSearchIndex, and one at a time so that the backfill
  // stays one ES aggregation at a time. The task clears the flag even when it fails.
  maxConcurrency: 1,
  mongoFilter: () => ({ _needsGeoDensity: true })
}]

const applicationTasks: DatasetTask[] = [{
  name: 'computeApplicationSearchIndex',
  worker: 'shortProcessor',
  // same rationale as computeDatasetSearchIndex above; kept as a separate named task (rather than
  // one task shared across collections) so it is only ever selected against the applications
  // collection — never routed to a dataset by mistake. The swallow-and-clear contract matters even
  // more here: applicationTasks has no errorRetry, so an application flipped to status 'error' by
  // the generic handler would never be restored.
  mongoFilter: () => ({ _needsSearchIndex: true })
}]

export const tasks = { datasets: datasetTasks, applications: applicationTasks }

// Tasks selected on a bookkeeping flag rather than on the resource's pipeline status. Their
// predicate is orthogonal to every other task's by design: `_needsSearchIndex` is set by bulk
// writers (identity rename, topic rename, ...) on whatever documents they touch, no matter what
// those documents are doing otherwise — so the very same resource legitimately matches one of
// these AND a pipeline task (or errorRetry) at once. The per-resource lock still serialises them,
// so this is an overlap in selection only. Narrowing the predicate to restore exclusivity would
// mean never recomputing the index of a dataset parked in 'error' or mid-pipeline, which is worse
// than the overlap; instead the dev-only exclusive-selection assertion in ./index.ts ignores them.
export const nonExclusiveTaskNames = new Set(['computeDatasetSearchIndex', 'computeApplicationSearchIndex', 'computeGeoDensity'])

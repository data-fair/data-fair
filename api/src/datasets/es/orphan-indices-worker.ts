// Hourly sweep of the Elasticsearch indices left behind by datasets: an index referenced by no
// alias (a delete that failed in clearAliases, e.g. during a snapshot, or an indexing that died
// before its switchAlias) or belonging to a deleted dataset. A failed delete is retried next run.
import cron, { type ScheduledTask } from 'node-cron'
import Debug from 'debug'
import locks from '@data-fair/lib-node/locks.js'
import log from '@data-fair/lib-node/log.js'
import config from '#config'
import mongo from '#mongo'
import es from '#es'
import { parseIndexName } from './index-name.ts'
import { selectOrphanIndices, deletedDatasetsGuard, ORPHAN_INDEX_GRACE_MS, type OrphanIndexCandidate, type OrphanIndex } from './operations.ts'

const debug = Debug('orphan-indices')

let stopped = false
let taskPromise: Promise<void> | undefined
let scheduledTask: ScheduledTask | undefined

/**
 * One sweep. `datasetId` restricts it to the indices of a dataset (test-env only: a sweep with
 * a short grace period must not touch the indices of other tests).
 */
export const runOnce = async (opts: { graceMs?: number, datasetId?: string } = {}): Promise<OrphanIndex[]> => {
  const pattern = opts.datasetId ? `${config.indicesPrefix}-${opts.datasetId}-*` : `${config.indicesPrefix}-*`
  const catRows = await es.client.cat.indices({ index: pattern, format: 'json', h: 'index,creation.date' })
  if (!catRows.length) return []
  // every index matching the pattern, with its aliases (empty object when none)
  const aliasesByIndex = await es.client.indices.getAlias({ index: pattern })
  const candidates: OrphanIndexCandidate[] = catRows
    // an index missing from the aliases response (closed, created or deleted in between) is left alone
    .filter(row => row.index && aliasesByIndex[row.index])
    .map(row => ({
      index: row.index as string,
      createdAt: Number(row['creation.date']),
      aliases: Object.keys(aliasesByIndex[row.index as string]?.aliases ?? {})
    }))
    // the pattern of a dataset also matches the indices of a dataset whose id starts with `${datasetId}-`
    .filter(c => !opts.datasetId || parseIndexName(c.index, config.indicesPrefix) === opts.datasetId)

  const datasetIds = [...new Set(candidates.map(c => parseIndexName(c.index, config.indicesPrefix)).filter((id): id is string => !!id))]
  const existingDatasetIds = new Set<string>()
  // no notShelved here: a dataset in the bin keeps its index until purged (docs/architecture/bin.md)
  for await (const d of mongo.datasets.find({ id: { $in: datasetIds } }, { projection: { id: 1 } })) existingDatasetIds.add(d.id)
  const lockedDatasetIds = new Set<string>()
  const lockIds = datasetIds.map(id => `datasets:${id}`)
  for await (const l of mongo.db.collection<{ _id: string }>('locks').find({ _id: { $in: lockIds } }, { projection: { _id: 1 } })) {
    lockedDatasetIds.add(l._id.slice('datasets:'.length))
  }

  const selected = selectOrphanIndices(candidates, config.indicesPrefix, existingDatasetIds, lockedDatasetIds, Date.now(), opts.graceMs ?? ORPHAN_INDEX_GRACE_MS)
  const nbDatasetIndices = candidates.filter(c => parseIndexName(c.index, config.indicesPrefix)).length
  const { refused, nbDeleted, orphans } = deletedDatasetsGuard(selected, nbDatasetIndices)
  if (refused) {
    log.error(`refused to delete ${nbDeleted} of ${nbDatasetIndices} elasticsearch indices whose dataset is missing from the database, check the database connection`, { code: 'es-orphan-indices-refused', nbDeleted, nbDatasetIndices })
  }
  const deleted: OrphanIndex[] = []
  for (const orphan of orphans) {
    try {
      await es.client.indices.delete({ index: orphan.index })
      deleted.push(orphan)
      log.info(`deleted orphan elasticsearch index ${orphan.index} (${orphan.reason})`, { code: 'es-orphan-index-deleted', datasetId: orphan.datasetId, reason: orphan.reason })
    } catch (err) {
      // e.g. the index is part of a running snapshot: retried next run
      log.warn('failed to delete an orphan elasticsearch index', { code: 'es-orphan-index-delete', index: orphan.index, err })
    }
  }
  return deleted
}

export const task = async () => {
  if (stopped) return
  try {
    debug('run orphan indices sweep')
    const ack = await locks.acquire('orphan-indices-task')
    if (!ack) {
      debug('another pod holds the orphan-indices lock, skipping this run')
      return
    }
    try {
      await runOnce()
    } finally {
      await locks.release('orphan-indices-task')
    }
  } catch (err) {
    log.error('orphan indices sweep failed', { code: 'es-orphan-indices-cron', err })
  }
}

export const start = () => {
  scheduledTask = cron.schedule(config.orphanIndicesCron, () => {
    if (taskPromise) return
    taskPromise = task()
    taskPromise.finally(() => { taskPromise = undefined })
  })
}

export const stop = async () => {
  stopped = true
  scheduledTask?.stop()
  if (taskPromise) await taskPromise
}

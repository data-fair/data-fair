import type { ResourceType } from '#types'
import { workers, tasks, pendingTasks, nonExclusiveTaskNames } from './tasks.ts'
import type { Task, WorkerId } from './types.ts'
import mergeDraft from '../datasets/utils/merge-draft.ts'
import locks from '@data-fair/lib-node/locks.js'
import mongo from '#mongo'
import config from '#config'
import debugLib from 'debug'
import EventEmitter from 'node:events'
import eventPromise from '@data-fair/lib-utils/event-promise.js'
import * as journals from '../misc/utils/journals.ts'
import * as ping from './ping.ts'
import taskProgress from '../datasets/utils/task-progress.ts'
import { Histogram, Gauge } from 'prom-client'
import log, { withLogContext, getLogContext } from '@data-fair/lib-node/log.js'
import { resourceLogFields } from '../misc/utils/log-fields.ts'
import { computeExcludedOwners } from './concurrency.ts'
import { binAllowedTasks, notShelved } from '../bin/operations.ts'

const debug = debugLib('workers')

export { workers } from './tasks.ts'

const workersTasksHistogram = new Histogram({
  name: 'df_datasets_workers_tasks',
  help: 'Number and duration in seconds of tasks run by the workers',
  buckets: [0.1, 1, 10, 60, 600],
  labelNames: ['task', 'status']
})

// eslint-disable-next-line no-new
new Gauge({
  name: 'df_datasets_workers_concurrency',
  help: 'Utilization of datasets worker threads',
  labelNames: ['worker', 'status'],
  async collect () {
    for (const key of Object.keys(workers) as WorkerId[]) {
      const concurrency = workers[key].options.maxThreads * workers[key].options.concurrentTasksPerWorker
      this.set({ worker: key, status: 'max' }, concurrency)
      this.set({ worker: key, status: 'pending' }, pendingTasks[key] ? Object.keys(pendingTasks[key]).length : 0)
    }
  }
})

export const events = new EventEmitter()

export const hook = async (key: string) => {
  const { type, id } = await eventPromise<{ type: string, id: string }>(events, key, { timeout: 10000 })
  const newResource = await mongo.db.collection(type).findOne({ id })
  if (!newResource) throw new Error('resource not found after webhook hook')
  return newResource
}

const getWorkersStatus = () => {
  return (Object.keys(workers) as WorkerId[])
    .map(key => {
      const pending = pendingTasks[key] ?? {}
      const maxConcurrency = workers[key].options.maxThreads * workers[key].options.concurrentTasksPerWorker
      const currentConcurrency = Object.keys(pending).length
      // concurrencyLimitPerAccount is the fraction (0-1) of a worker's slots a single owner may use.
      // At 1 (the default) a single owner can use all the slots, which suits small mono-organization
      // deployments. Lower it (e.g. 0.5) on shared multi-organization deployments. See ./concurrency.ts.
      const excludedOwners = computeExcludedOwners(maxConcurrency, Object.values(pending), config.worker.concurrencyLimitPerAccount)
      if (excludedOwners.length) debug('exclude owners from fair allocation on worker', key, excludedOwners)
      return { key, maxConcurrency, currentConcurrency, excludedOwners }
    })
}

// the tasks of this name in progress (keys of pendingTasks are `${type}/${id}/${name}`)
const pendingCount = (task: Task) => Object.keys(pendingTasks[task.worker] ?? {}).filter(key => key.endsWith('/' + task.name)).length

const getFreeTasks = (type: ResourceType) => {
  const workersStatus = getWorkersStatus()
  return (tasks[type as keyof typeof tasks] ?? [])
    .filter(task => workersStatus.some(w => w.key === task.worker && w.currentConcurrency < w.maxConcurrency))
    .filter(task => !task.maxConcurrency || pendingCount(task) < task.maxConcurrency)
    .map(task => ({ task, excludedOwners: workersStatus.find(w => w.key === task.worker)!.excludedOwners }))
}

// shelved resources (bin) are inert: only the integrity-drain tasks still select them
const taskFilter = (type: ResourceType, task: { name: string, mongoFilter: () => any }) => {
  const filter = task.mongoFilter()
  return binAllowedTasks[type as keyof typeof binAllowedTasks]?.includes(task.name) ? filter : { $and: [filter, notShelved] }
}

export const queryNextResourceTask = async (_type?: string, _id?: string) => {
  for (const type of ['datasets', 'applications'] as ResourceType[]) {
    if (_type && _type !== type) continue
    const freeTasks = getFreeTasks(type)
    const facets: any = {}
    if (!freeTasks.length) continue
    for (const freeTask of freeTasks) {
      const task = freeTask.task
      let filter = taskFilter(type, task)
      if (freeTask.excludedOwners?.length) {
        const fullFilters = [filter]
        for (const owner of freeTask.excludedOwners) {
          fullFilters.push({
            $or: [
              { 'owner.type': { $ne: owner.type } },
              { 'owner.id': { $ne: owner.id } }
            ]
          })
        }
        filter = { $and: fullFilters }
      }
      // filters.push(filter)
      // projection['_' + task.name] = { $cond: { if: filter, then: true, else: false } }
      const facet = [
        { $match: filter },
        { $project: { id: 1 } },
        { $addFields: { _lockId: { $concat: [type, ':', '$id'] } } },
        { $lookup: { from: 'locks', localField: '_lockId', foreignField: '_id', as: '_locks' } },
        { $match: { _locks: { $size: 0 } } },
        { $limit: 1 }
      ]
      if (_id) facet.unshift({ $match: { id: _id } })
      facets[task.name] = facet
    }
    const results = await mongo.db.collection<any>(type)
      .aggregate([{ $facet: facets }], { readPreference: 'primary' }).toArray().then(agg => agg[0])
    for (const freeTask of freeTasks) {
      const task = freeTask.task
      const resourceRef = results[task.name][0]
      if (resourceRef) {
        const ack = await locks.acquire(`${type}:${resourceRef.id}`, 'worker')
        if (!ack) {
          debug('failed to acquire lock for resource', type, resourceRef.id)
          continue
        }
        // re-fetch the resource to check that it was not mutated while waiting for lock
        const resource = await mongo.db.collection<any>(type).findOne({ $and: [{ id: resourceRef.id }, taskFilter(type, task)] })
        if (!resource) {
          await locks.release(`${type}:${resourceRef.id}`)
          continue
        }

        if (process.env.NODE_ENV === 'development') {
          // nonExclusiveTaskNames are excluded on purpose: they select on a bookkeeping flag that is
          // orthogonal to the pipeline status, so they legitimately match a resource another task
          // also matches (see the comment next to their definition in ./tasks.ts)
          const resourceMatchedTasks = freeTasks.map(t => t.task.name)
            .filter(t => !nonExclusiveTaskNames.has(t) && results[t]?.some((r: any) => r.id === resource.id))
          if (resourceMatchedTasks.length > 1) events.emit('error', new Error('task selecion was not exclusive ' + JSON.stringify(resourceMatchedTasks)))
        }

        delete resource._locks
        delete resource._lockId
        // if there is something to be done in the draft mode of the dataset, it is prioritary
        // a failed draft is only processed by the retry of the draft itself: errorRetry also matches the
        // published dataset whose own retry is due (noActiveDraftFilter lets a failed draft through), and
        // retrying the draft in its place re-ran the draft without ever consuming that retry, endlessly
        const draftRetryDue = task.name === 'errorRetry' && !!resource.draft?.errorRetry && resource.draft.errorRetry < new Date().toISOString()
        if (type === 'datasets' && resource.draft && resource.draft.status !== 'finalized' && (resource.draft.status !== 'error' || draftRetryDue)) {
          if (resource.draft.draftReason) {
            mergeDraft(resource)
          } else {
            log.error('dataset has a draft object, but no draftReason', { code: 'incomplete-draft', ...resourceLogFields('datasets', resource) })
          }
        }
        return { type, resource, task }
      }
    }
  }
}

export const processResourceTask = (type: ResourceType, resource: any, task: Task) => withLogContext({ ...resourceLogFields(type, resource), task: task.name }, async () => {
  const id = resource.id
  const taskFullKey = `${type}/${resource.id}/${task.name}`
  pendingTasks[task.worker][taskFullKey] = { type, id: resource.id, slug: resource.slug, owner: resource.owner, startedAt: new Date().toISOString() }

  const endTask = workersTasksHistogram.startTimer({ task: task.name })
  let progress: ReturnType<typeof taskProgress> | null = null
  if (task.eventsPrefix) {
    const noStoreEvent = type === 'datasets'
    await journals.log(type, resource, { type: task.eventsPrefix + '-start' } as any, noStoreEvent)
    progress = taskProgress(resource.id, task.eventsPrefix)
    await progress.start()
  }
  try {
    debug(`run task ${task.name} - ${type} / ${resource.slug} (${resource.id})${resource.draftReason ? ' - draft' : ''}`)
    await workers[task.worker].run({ resource, logContext: getLogContext() }, { name: task.name })
    endTask({ status: 'ok' })
    debug(`finished task ${task.name} - ${type} / ${resource.slug} (${resource.id})${resource.draftReason ? ' - draft' : ''}`)

    let finalTask = false
    if (task.eventsPrefix) {
      const newResource = await mongo.db.collection(type).findOne({ id: resource.id })
      if (newResource) {
        const noStoreEvent = type === 'datasets' && (task.eventsPrefix !== 'finalize' || !!resource._partialRestStatus)
        if (resource.draftReason) {
          await journals.log(type, mergeDraft({ ...newResource }), { type: task.eventsPrefix + '-end' } as any, noStoreEvent)
        } else {
          await journals.log(type, newResource as any, { type: task.eventsPrefix + '-end' } as any, noStoreEvent)
        }
        // special case of a draft auto-cancelled during the task: 'validate' (process-file
        // validation/extension errors) and 'index' (unicity gate) can both end with the draft
        // cancelled and the dataset reverted to its published (final) state
        finalTask = task.eventsPrefix === 'finalize' ||
          ((task.eventsPrefix === 'validate' || task.eventsPrefix === 'index') && resource.draftReason && !newResource.draft && newResource.status)
      }
      await progress?.end(false, finalTask)
    }
    events.emit(task.name + '/' + id, { type, id })
  } catch (err: any) {
    let errorMessage = (typeof err === 'string' ? err : (err.message as string)) || 'unknown error'

    if (stopped) {
      log.info('task failed while service was shutting down', { taskName: task.name, errorMessage })
      endTask({ status: 'interrupted' })
      return
    }

    endTask({ status: 'error' })

    // bad input failures are not internal errors
    const badInput = errorMessage.startsWith('[noretry] ') || errorMessage.startsWith('[validation-error] ') || err?.noRetry === true

    // some error are caused by bad input, we should not retry these
    // they are signalled either by a [noretry] message prefix or a noRetry property on the error
    let retry = !errorMessage.startsWith('[noretry] ') && err?.noRetry !== true
    if (!retry) {
      debug('error message started by [noretry]')
      errorMessage = errorMessage.replace('[noretry] ', '')
    }
    // [validation-error] is a [noretry] variant signalling that a validation-error
    // journal entry was already written; skip the duplicate error/error-retry log.
    const isValidationError = errorMessage.startsWith('[validation-error] ')
    if (isValidationError) {
      debug('error message started by [validation-error]')
      errorMessage = errorMessage.replace('[validation-error] ', '')
      retry = false
    }
    if (retry) {
      // if this is the second time we get this error, do not retry anymore
      const hasErrorRetry = await journals.hasErrorRetry(resource, type)
      debug('does the journal have a recent error-retry event', hasErrorRetry)
      if (hasErrorRetry) {
        debug('last log in journal was already a retry')
        retry = false
      }
    }

    // one error line per incident: a failure that will be retried is only a warning,
    // the final failure of an internal error is an error
    if (badInput || retry) {
      log.warn('worker task failed', { code: 'worker-task-failed', taskName: task.name, retry, err })
    } else {
      log.error('worker task failed', { code: 'worker-task-failed', taskName: task.name, retry, err })
    }

    await progress?.end(true)

    let propertyPrefix = ''
    if (resource.draftReason) {
      // we check both that the dataset was processed in draft mode and that its draft was not validated
      // this is for the spacial case of finalize that validated the draft then failed with another error
      const newResource = await mongo.db.collection(type).findOne({ id: resource.id })
      if (newResource?.draft?.status) {
        propertyPrefix = 'draft.'
      }
    }
    const patch: any = {
      $set: {
        [propertyPrefix + 'status']: 'error',
        [propertyPrefix + 'errorStatus']: resource.status
      }
    }
    if (retry) {
      await journals.log(type, resource, { type: 'error-retry', data: errorMessage } as any)
      patch.$set[propertyPrefix + 'errorRetry'] = new Date((new Date()).getTime() + config.worker.errorRetryDelay).toISOString()
    } else {
      if (!isValidationError) {
        await journals.log(type, resource, { type: 'error', data: errorMessage } as any)
      }
      patch.$unset = { [propertyPrefix + 'errorRetry']: 1 }
    }

    await mongo.db.collection(type).updateOne({ id: resource.id }, patch)

    // emitting 'error' without a listener throws: the rejection was logged a second time at error
    // level ('worker-task') for every failure, including the retried and bad input ones
    if (events.listenerCount('error')) events.emit('error', err)
  } finally {
    // the task stays pending until its lock is released, even if the release fails: an idle worker
    // (test-env pending-tasks) then means that the resource can be locked again by a request
    await locks.release(`${type}:${id}`).finally(() => { delete pendingTasks[task.worker][taskFullKey] })
  }
})

let stopped = false

export const init = async () => {
  await ping.init()
}

export const loop = async () => {
  debug('start workers loop')
  let resolveWaitInterval: (() => void) | undefined

  if (debug.enabled) {
    const { inspect } = await import('node:util')
    setInterval(() => {
      debug('pending tasks', inspect(pendingTasks, { depth: 3 }))
      debug('workers status', inspect(getWorkersStatus(), { depth: 3 }))
    }, 30000)
  }

  ping.listen(async (type, id) => {
    if (stopped) return
    const resourceTask = await queryNextResourceTask(type, id)
    if (resourceTask) {
      debug('fetch resourceTask from ping', type, id, resourceTask.task.name)
      processResourceTask(resourceTask.type, resourceTask.resource, resourceTask.task).catch(err => {
        log.error('worker task failed', { code: 'worker-task', err })
      }).then(() => {
        // at the end of task ignore the wait interval and loop immediately
        if (resolveWaitInterval) resolveWaitInterval()
      })
    }
  }).catch(err => log.error('worker ping listener failed', { code: 'worker-ping-listen', err }))

  while (true) {
    if (stopped) break
    try {
      let resourceTask = await queryNextResourceTask()
      while (resourceTask) {
        debug('work on resource', resourceTask.type, resourceTask.resource.id, resourceTask.task.name)
        if (stopped) break
        processResourceTask(resourceTask.type, resourceTask.resource, resourceTask.task).catch(err => {
          log.error('worker task failed', { code: 'worker-task', err })
        }).then(() => {
          // at the end of task ignore the wait interval and loop immediately
          if (resolveWaitInterval) resolveWaitInterval()
        })
        if (stopped) break
        resourceTask = await queryNextResourceTask()
      }
    } catch (err) {
      // a transient mongo/lock error while querying the next task must not kill the loop (and the process)
      log.error('worker loop failed', { code: 'worker-loop', err })
    }
    if (stopped) break
    debug('wait for ' + config.worker.interval)
    await new Promise<void>(resolve => {
      resolveWaitInterval = resolve
      setTimeout(resolve, config.worker.interval)
    })
  }
  debug('finished workers loop')
}

export const stop = async () => {
  debug('stop workers loop')
  stopped = true
  await ping.stop()
  for (const worker of Object.values(workers)) {
    await worker.close()
  }
  debug('closed all workers')
}

import { type AxiosInstance, type AxiosRequestConfig } from 'axios'
import FormData from 'form-data'
import fs from 'fs-extra'
import path from 'node:path'
import { DataFairWsClient } from '@data-fair/lib-node/ws-client.js'
import { apiUrl, anonymousAx, wsUrl, mockUrl, waitForWorkerIdle } from './axios.ts'

const log = { info: async () => {}, error: console.error, debug: () => {} }

let _sharedWs: DataFairWsClient | null = null

const getSharedWs = (): DataFairWsClient => {
  if (!_sharedWs) {
    _sharedWs = new DataFairWsClient({ url: wsUrl, log })
  }
  return _sharedWs
}

export const closeSharedWs = () => {
  if (_sharedWs) {
    _sharedWs.close()
    _sharedWs = null
  }
}

/**
 * Wait for finalize-end on a dataset, then return the updated dataset.
 * Throws if an error event is received before finalize-end.
 */
export const waitForFinalize = async (
  ax: AxiosInstance,
  datasetId: string,
  timeout = 15000
): Promise<any> => {
  const wsWait = getSharedWs().waitForJournal(datasetId, 'finalize-end', timeout)
  // The journal is not replayed: when finalize-end fired between the mutation and this
  // subscription, the websocket wait would burn the whole timeout. So also accept a dataset that
  // is finalized (draft included) with an idle worker for longer than the worker's polling interval.
  const race = { settled: false }
  const stableWait = (async () => {
    let stable = 0
    while (!race.settled) {
      await new Promise(resolve => setTimeout(resolve, 200))
      const [dataset, tasks] = await Promise.all([
        ax.get(`/api/v1/datasets/${datasetId}`, { params: { draft: true } }).then(r => r.data, () => null),
        anonymousAx.get(`${apiUrl}/api/v1/test-env/pending-tasks`).then(r => r.data)
      ])
      const idle = Object.values(tasks).every((pending: any) => Object.keys(pending).length === 0)
      stable = dataset?.status === 'finalized' && idle ? stable + 1 : 0
      if (stable >= 3) return
    }
  })()
  try {
    await Promise.race([wsWait, stableWait])
  } catch (err: any) {
    // ignore some non-blocking errors
    // TODO: these should have a different type, like "warning"
    if (err.message.includes('the file contains one or more empty columns') || err.message.includes('% of the lines') || err.message.includes('no column could be automatically matched')) {
      return await waitForFinalize(ax, datasetId)
    } else {
      throw err
    }
  } finally {
    race.settled = true
    // the losing websocket wait still times out later: keep that from surfacing as an unhandled rejection
    wsWait.catch(() => {})
  }
  return (await ax.get(`/api/v1/datasets/${datasetId}`)).data
}

/**
 * Perform an action and wait for the dataset to be re-finalized.
 * Pre-subscribes to journal before action to avoid missing fast events.
 */
export const doAndWaitForFinalize = async (
  ax: AxiosInstance,
  datasetId: string,
  action: () => Promise<any>,
  timeout = 15000
): Promise<any> => {
  /* const sub = await subscribeJournal(datasetId)
  await action()
  await sub.waitFor('finalize-end', timeout)
  sub.close()
  return (await ax.get(`/api/v1/datasets/${datasetId}`)).data
  */
  const [data] = await Promise.all([
    waitForFinalize(ax, datasetId, timeout),
    action()
  ])
  return data
}

/**
 * Wait for a specific journal event type on a dataset.
 * For cases where you need to wait for something other than finalize-end.
 * Note: for 'error' events, use waitForDatasetError() instead since
 * waitForJournal throws on error events.
 */
export const waitForJournalEvent = async (
  datasetId: string,
  eventType: string,
  timeout = 15000
): Promise<any> => {
  return getSharedWs().waitForJournal(datasetId, eventType, timeout)
}

/**
 * Wait for a dataset to enter error status.
 * Uses shared WS client to listen for error journal events.
 */
export const waitForDatasetError = async (
  ax: AxiosInstance,
  datasetId: string,
  opts?: { timeout?: number, draft?: boolean }
): Promise<any> => {
  const timeout = opts?.timeout ?? 15000
  const params = opts?.draft ? { draft: true } : undefined
  const ws = getSharedWs()
  // Match either an 'error' event (infrastructure / unexpected failure) or a
  // terminal 'validation-error' (carries hasDiagnosticFile). Non-terminal
  // validation-errors (e.g. breaking-changes detection on a draft) do NOT
  // make the dataset enter the error state, so we ignore them here.
  try {
    await ws.waitFor(
      `datasets/${datasetId}/journal`,
      (e: any) => e.type === 'error' || (e.type === 'validation-error' && e.hasDiagnosticFile),
      timeout
    )
  } catch (err: any) {
    // a bare "Timeout of 15000ms exceeded" says nothing about which half failed: the worker never
    // errored, or it errored before this wait had subscribed (waitFor only subscribes when called,
    // and the journal is not replayed). report what the dataset actually did.
    try {
      const dataset = (await ax.get(`/api/v1/datasets/${datasetId}`, { params })).data
      const journal = (await ax.get(`/api/v1/datasets/${datasetId}/journal`, { params })).data
      const events = Array.isArray(journal) ? journal.slice(0, 5).map((e: any) => e.type) : journal
      err.message += ` — dataset status "${dataset.status}", last journal events ${JSON.stringify(events)}`
    } catch (diagErr: any) {
      err.message += ` — could not read dataset state for diagnostic: ${diagErr.message}`
    }
    throw err
  }
  // The journal event precedes the worker's own status update. Wait for the worker to go idle
  // instead of polling for 'error': some flows (a file re-upload failing every line) revert to the
  // previous version and never reach it, which used to burn the whole timeout.
  await waitForWorkerIdle(timeout)
  return (await ax.get(`/api/v1/datasets/${datasetId}`, { params })).data
}

/**
 * Upload a dataset file and wait for finalize.
 * Replaces the old `sendDataset()` from test-it/utils.
 */
export const sendDataset = async (
  fileName: string,
  ax: AxiosInstance,
  opts?: AxiosRequestConfig,
  body?: any
): Promise<any> => {
  const datasetFd = fs.readFileSync(path.resolve('./tests/resources/', fileName))
  const form = new FormData()
  form.append('file', datasetFd, fileName)
  if (body) form.append('body', JSON.stringify(body))
  const length = form.getLengthSync()
  const headers = { 'Content-Length': length, ...form.getHeaders() }
  const res = await ax.post('/api/v1/datasets', form, { ...opts, headers })
  const timeout = length > 20000 ? 30000 : 15000
  return waitForFinalize(ax, res.data.id, timeout)
}

/**
 * Register a dynamic route on the mock server.
 * The route will override any static route with the same path.
 */
export const setupMockRoute = async (config: {
  path: string
  status?: number
  body?: any
  bodyBase64?: string
  contentType?: string
  delay?: number
  ndjsonEcho?: { fields: Record<string, any>, indexFields?: string[] }
  once?: boolean
}) => {
  await anonymousAx.post(`${mockUrl}/_test/routes`, config)
}

/**
 * Clear all dynamic mock routes and received requests.
 */
export const clearMockRoutes = async () => {
  await anonymousAx.delete(`${mockUrl}/_test/routes`)
}

/**
 * Get all requests received by dynamic mock routes.
 */
export const getMockReceivedRequests = async (): Promise<Array<{ path: string, method: string, body: any }>> => {
  const res = await anonymousAx.get(`${mockUrl}/_test/received`)
  return res.data
}

/**
 * Call a function in a worker thread via test-env API.
 * Used for things like setting environment variables in worker threads.
 */
export const callWorkerFunction = async (
  worker: string,
  functionName: string,
  params: any = {}
) => {
  await anonymousAx.post(`${apiUrl}/api/v1/test-env/worker-call`, { worker, functionName, params })
}

/**
 * Get the raw MongoDB document for a dataset (including draft field).
 * Use when you need access to draft.schema, draft.status, etc.
 * The standard API always strips the draft field from responses.
 */
export const getRawDataset = async (datasetId: string): Promise<any> => {
  const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/raw-dataset/${datasetId}`)
  return res.data
}

/**
 * Get the raw MongoDB document for an application.
 */
export const getRawApplication = async (applicationId: string): Promise<any> => {
  const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/raw-application/${applicationId}`)
  return res.data
}

/**
 * Clear rate limiting without full data cleanup.
 */
export const clearRateLimiting = async () => {
  await anonymousAx.delete(`${apiUrl}/api/v1/test-env/rate-limiting`)
}

/**
 * Clear memoized publication site settings cache.
 */
export const clearPublicationSitesCache = async () => {
  await anonymousAx.delete(`${apiUrl}/api/v1/test-env/publication-sites-cache`)
}

/**
 * Clear memoized dataset cache.
 * Use after modifying dataset permissions or other fields that may be stale in the 30s memoize cache.
 */
export const clearDatasetCache = async () => {
  await anonymousAx.delete(`${apiUrl}/api/v1/test-env/dataset-cache`)
}

/**
 * Check if a file exists via test-env API.
 */
export const fileExists = async (filePath: string): Promise<boolean> => {
  const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/file-exists`, { params: { path: filePath } })
  return res.data.exists
}

/**
 * Count documents in a REST dataset's MongoDB collection.
 */
export const restCollectionCount = async (datasetId: string, filter: Record<string, any> = {}): Promise<number> => {
  const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/rest-collection-count/${datasetId}`, {
    params: { filter: JSON.stringify(filter) }
  })
  return res.data.count
}

/**
 * Find one document in a REST dataset's MongoDB collection.
 */
export const restCollectionFindOne = async (datasetId: string, filter: Record<string, any> = {}, projection?: Record<string, any>): Promise<any> => {
  const params: any = { filter: JSON.stringify(filter) }
  if (projection) params.projection = JSON.stringify(projection)
  const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/rest-collection-find-one/${datasetId}`, { params })
  return res.data
}

/**
 * Update one document in a REST dataset's MongoDB collection.
 */
export const restCollectionUpdateOne = async (datasetId: string, filter: Record<string, any>, update: Record<string, any>): Promise<void> => {
  await anonymousAx.post(`${apiUrl}/api/v1/test-env/rest-collection-update-one/${datasetId}`, { filter, update })
}

/**
 * Insert documents in a REST dataset's MongoDB collection, bypassing the API.
 */
export const restCollectionInsertMany = async (datasetId: string, docs: Record<string, any>[]): Promise<void> => {
  await anonymousAx.post(`${apiUrl}/api/v1/test-env/rest-collection-insert-many/${datasetId}`, { docs })
}

/**
 * Count ES indices matching a dataset prefix.
 */
export const datasetEsIndicesCount = async (datasetId: string): Promise<number> => {
  const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/dataset-es-indices-count/${datasetId}`)
  return res.data.count
}

/**
 * Get ES alias name for a dataset.
 */
export const datasetEsAliasName = async (datasetId: string): Promise<string> => {
  const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/dataset-es-alias-name/${datasetId}`)
  return res.data.aliasName
}

/**
 * Get the live ES mapping properties of a dataset's PUBLISHED index (the draft index is never
 * reachable through this route — which is exactly what makes it useful to assert that a draft
 * operation did not touch the published index).
 */
export const datasetEsMappingProperties = async (datasetId: string): Promise<Record<string, any>> => {
  const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/dataset-es-info/${datasetId}`)
  // getMapping is keyed by the concrete index name behind the alias
  return (Object.values(res.data.mapping)[0] as any).mappings.properties
}

/**
 * Directly patch a dataset's mongo document (test-only), e.g. to simulate an out-of-band state.
 */
export const patchRawDataset = async (datasetId: string, patch: Record<string, any>): Promise<void> => {
  await anonymousAx.post(`${apiUrl}/api/v1/test-env/patch-dataset/${datasetId}`, patch)
}

/**
 * Directly patch an application's mongo document (test-only), same shape as patchRawDataset.
 */
export const patchRawApplication = async (applicationId: string, patch: Record<string, any>): Promise<void> => {
  await anonymousAx.post(`${apiUrl}/api/v1/test-env/patch-application/${applicationId}`, patch)
}

/**
 * List attachment files for a dataset.
 */
export const lsAttachments = async (datasetId: string): Promise<string[]> => {
  const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/ls-attachments/${datasetId}`)
  return res.data.files
}

/**
 * Emit a WebSocket event via wsEmitter.
 */
export const wsEmit = async (channel: string, data: any): Promise<void> => {
  await anonymousAx.post(`${apiUrl}/api/v1/test-env/ws-emit`, { channel, data })
}

/**
 * Set an environment variable in the main server process and worker threads.
 * Pass undefined as value to unset.
 */
export const setServerEnv = async (key: string, value?: string) => {
  await Promise.all([
    anonymousAx.post(`${apiUrl}/api/v1/test-env/set-env`, { key, value }),
    callWorkerFunction('batchProcessor', 'setEnv', { key, value }),
    callWorkerFunction('filesProcessor', 'setEnv', { key, value }),
  ])
}

/**
 * Set a config value on the server (for testing).
 */
export const setConfig = async (path: string, value: any): Promise<void> => {
  await anonymousAx.post(`${apiUrl}/api/v1/test-env/set-config`, { path, value })
}

/**
 * Start collecting test events (notifications) on the server side.
 * Returns a collector object with methods to get events and stop collecting.
 */
export const collectNotifications = async () => {
  const res = await anonymousAx.post(`${apiUrl}/api/v1/test-env/events/start`)
  const offset = res.data.offset

  return {
    /** Get all collected notifications since start */
    getAll: async (): Promise<any[]> => {
      const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/events/buffer`, { params: { offset } })
      return res.data
    },
    /** Wait until at least `count` notifications are collected, then return them */
    waitForCount: async (count: number, timeout = 10000): Promise<any[]> => {
      const start = Date.now()
      while (Date.now() - start < timeout) {
        const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/events/buffer`, { params: { offset } })
        if (res.data.length >= count) return res.data
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const res = await anonymousAx.get(`${apiUrl}/api/v1/test-env/events/buffer`, { params: { offset } })
      return res.data
    },
    /** No cleanup needed with offset-based approach */
    close: async () => {}
  }
}

/**
 * Make the next timestamp4 reservation of a dataset start right after the index i.
 */
export const setLastLineIndice = async (datasetId: string, i: number): Promise<void> => {
  await anonymousAx.post(`${apiUrl}/api/v1/test-env/line-indice-last/${datasetId}`, { i })
}

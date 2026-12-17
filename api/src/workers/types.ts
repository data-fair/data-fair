export type WorkerId = 'shortProcessor' | 'batchProcessor' | 'filesManager' | 'filesProcessor'

export type DatasetTask = {
  name: string
  eventsPrefix?: string
  worker: WorkerId
  mongoFilter: () => any
  // at most this many of this task in progress per worker process (a background drain that must stay
  // a trickle); without it only the worker's own concurrency applies
  maxConcurrency?: number
}

export type Task = DatasetTask

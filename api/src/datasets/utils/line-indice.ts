// numbers above 2^53 are rounded to multiples of 2, then 4, then 8: consecutive values would be merged
// with this step they stay exact until the dataset is 22 years old, and fit the padding for bulks up to 25000 lines
const step = 8

// hundredths of a second since the creation of the dataset, followed by the rank of the line
export const timestamp3Indice = (elapsed: number, rank: number, padSize: number) =>
  Number(Math.floor(elapsed / 10) + String(rank * step).padStart(padSize, '0'))

// timestamp4: hundredths of a second since the creation of the dataset times indiceTickSize, plus the rank
// of the line, without random part: the reservations below keep the writes of a process apart, and the
// lines refused on the unique _i index because of another process are written again after a random wait
// the tick size belongs to the mode, never to the config: a smaller one would break the order of stored lines
export const indiceTickSize = 1000

export const timestamp4Indice = (elapsed: number, rank: number) => Math.floor(elapsed / 10) * indiceTickSize + rank

// last _i issued by this process, per dataset
const lastIssued = new Map<string, { i: number, at: number }>()
// an entry left untouched for a minute is behind the clock of its dataset: it no longer changes anything
const staleDelay = 60_000
let sweepAt = 1000

const remember = (datasetId: string, i: number) => {
  const now = Date.now()
  lastIssued.set(datasetId, { i, at: now })
  if (lastIssued.size > sweepAt) {
    for (const [id, entry] of lastIssued) if (entry.at < now - staleDelay) lastIssued.delete(id)
    sweepAt = Math.max(1000, lastIssued.size * 2)
  }
}

// reserve n consecutive indices for a write at server time: the first index of its tick, or after the last
// index issued by this process if it ran ahead (several writes in a tick, or a bulk bigger than a tick)
export const reserveIndices = (datasetId: string, elapsed: number, n: number) => {
  const base = timestamp4Indice(elapsed, 0)
  const last = lastIssued.get(datasetId)?.i
  const start = last !== undefined && last >= base ? last + 1 : base
  remember(datasetId, start + n - 1)
  return start
}

// another process issued the same indices: the refused lines wait a random 10 to 100ms before a new
// reservation, so that the two processes retry in different ticks instead of colliding again
export const indiceRetryDelay = (random = Math.random) => 10 + Math.floor(random() * 91)

// tests only: make the next reservation of a dataset start right after a known index
export const setLastIssued = (datasetId: string, i: number) => remember(datasetId, i)

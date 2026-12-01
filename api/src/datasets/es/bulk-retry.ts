// Elasticsearch answers 429 when it is momentarily overloaded: a circuit breaker tripped on a node
// whose heap is full (often a coordinating node, whatever the size of the batch), or a full write
// queue. Elastic expects bulk clients to pause and resend; failing instead throws away a full
// reindex that may have run for hours. Other errors are not retried here, nor the read-only block of
// an index past the disk flood-stage watermark: also a 429, but it lasts until an operator frees disk.

// about 3 minutes in all, enough for a node to collect its garbage or drain its queue
export const bulkRetryDelays = [1, 2, 4, 8, 16, 32, 60, 60].map(s => s * 1000)

const isBlock = (error: any) => error?.type === 'cluster_block_exception'

export const isOverloadError = (err: any) =>
  (err?.statusCode === 429 || err?.meta?.statusCode === 429) && !isBlock(err?.meta?.body?.error)

const itemResult = (item: any) => item.index ?? item.update ?? item.delete ?? item.create

const isOverloadItem = (item: any) => itemResult(item)?.status === 429 && !isBlock(itemResult(item)?.error)

// the _id of an operation, read from its action line
const operationId = (operation: string) => {
  const end = operation.indexOf('\n')
  const action = JSON.parse(end === -1 ? operation : operation.slice(0, end))
  return (action.index ?? action.update ?? action.delete ?? action.create)?._id
}

// Every operation the indexer sends is idempotent (index with a fixed _id, delete by _id, partial
// doc update without script), so sending one again is safe. Only the order matters: a refused
// operation sent again alone would overwrite a later operation of the batch on the same document.
// The later operations on the same _id are sent again with it, in their order.
const withLaterSameId = (operations: string[], pending: number[], refused: number[]) => {
  const refusedIds = new Map<string, number>()
  for (const i of refused) {
    const id = operationId(operations[i])
    if (id !== undefined && !refusedIds.has(id)) refusedIds.set(id, i)
  }
  const resend = new Set(refused)
  for (const i of pending) {
    if (resend.has(i)) continue
    const first = refusedIds.get(operationId(operations[i]))
    if (first !== undefined && i > first) resend.add(i)
  }
  return [...resend].sort((a, b) => a - b)
}

export type BulkSend = (operations: string[]) => Promise<{ errors?: boolean, items: any[] }>

/**
 * Sends a bulk request, resending what elasticsearch refused for overload after a pause: the whole
 * request when it answered 429, else only the operations it answered 429 for.
 * `operations` holds one ndjson string per operation (its action line, then its source line if any).
 * The returned items are in the order of `operations`; an operation still refused after the last
 * pause keeps its 429 item, a refused request throws its last error.
 */
export const bulkWithRetry = async (
  operations: string[],
  send: BulkSend,
  { delays = bulkRetryDelays, onRetry }: { delays?: number[], onRetry?: (reason: string, attempt: number, nbOperations: number) => void } = {}
) => {
  const items: any[] = new Array(operations.length)
  let pending = operations.map((_, i) => i)
  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt < delays.length
    let res
    try {
      res = await send(pending.map(i => operations[i]))
    } catch (err) {
      if (!canRetry || !isOverloadError(err)) throw err
      onRetry?.((err as any)?.message ?? 'overload', attempt, pending.length)
      await new Promise(resolve => setTimeout(resolve, delays[attempt]))
      continue
    }
    const refused: number[] = []
    for (let j = 0; j < pending.length; j++) {
      if (canRetry && isOverloadItem(res.items[j])) refused.push(pending[j])
      else items[pending[j]] = res.items[j]
    }
    if (!refused.length) break
    const reason = itemResult(res.items[pending.indexOf(refused[0])])?.error?.type ?? 'overload'
    onRetry?.(reason, attempt, refused.length)
    await new Promise(resolve => setTimeout(resolve, delays[attempt]))
    pending = withLaterSameId(operations, pending, refused)
  }
  return { errors: items.some(item => !!itemResult(item)?.error), items }
}

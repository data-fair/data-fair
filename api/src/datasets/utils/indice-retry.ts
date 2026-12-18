// write returns the operations refused on the unique _i index: they are given new _i values by renumber
// and written again, the ones still refused after maxRetries are returned
export const writeWithIndiceRetry = async <T>(operations: T[], write: (ops: T[]) => Promise<T[]>, renumber: (ops: T[]) => void, maxRetries = 3): Promise<T[]> => {
  if (!operations.length) return []
  let refused = await write(operations)
  for (let retry = 0; refused.length && retry < maxRetries; retry++) {
    renumber(refused)
    refused = await write(refused)
  }
  return refused
}

// Reader of the `format=compact-json` response of /lines. Works in the browser and in Node (web streams only).
// Layout: line 1 `{…,"columns":[…],"rows":[`, then one JSON array per line (followed by `,` except the
// last), then a last line starting with `]` that closes the rows and carries the keys known at the end.
// A line `{"error":{"status":…,"message":"…"}}` means the server failed mid-stream.

export type CompactJsonColumn = {
  key: string
  type?: string
  format?: string
  title?: string
  'x-originalName'?: string
  'x-refersTo'?: string
  'x-calculated'?: boolean
  separator?: string
}

export type CompactJsonEnvelope = { columns: CompactJsonColumn[], total?: number, next?: string, [key: string]: any }

export class CompactJsonError extends Error {
  status?: number
  truncated: boolean
  constructor (message: string, opts: { status?: number, truncated?: boolean } = {}) {
    super(message)
    this.name = 'CompactJsonError'
    this.status = opts.status
    this.truncated = !!opts.truncated
  }
}

export type CompactJsonHandlers = {
  onHead?: (head: CompactJsonEnvelope) => void
  /** called synchronously for each row, no await between rows */
  onRow: (row: any[]) => void
}

const parseHead = (line: string): CompactJsonEnvelope => {
  const head = JSON.parse(line + ']}')
  delete head.rows
  if (!Array.isArray(head.columns)) throw new CompactJsonError('compact-json: the first line carries no columns')
  if (head.columns.some((c: any) => c && c.dict !== undefined)) throw new CompactJsonError('compact-json: column dictionaries (dict) are not supported')
  return head
}

export const readCompactJson = async (body: ReadableStream<Uint8Array>, handlers: CompactJsonHandlers): Promise<CompactJsonEnvelope> => {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  let head: CompactJsonEnvelope | undefined
  let footer: Record<string, any> | undefined
  let buffer = ''

  // returns true when the last line was met
  const handleLine = (line: string): boolean => {
    if (!head) {
      head = parseHead(line)
      handlers.onHead?.(head)
      return false
    }
    if (line.startsWith('{"error"')) {
      let error: any
      try { error = JSON.parse(line).error } catch (err) {
        // the connection was cut inside the error line itself
        throw new CompactJsonError('compact-json: the server failed while streaming (error line cut)', { truncated: true })
      }
      throw new CompactJsonError(error?.message ?? 'compact-json: the server failed while streaming', { status: error?.status })
    }
    if (line.startsWith(']')) {
      try { footer = JSON.parse('{"rows":[' + line) } catch (err) {
        throw new CompactJsonError('compact-json: the response was cut inside its last line', { truncated: true })
      }
      delete footer!.rows
      return true
    }
    handlers.onRow(JSON.parse(line.endsWith(',') ? line.slice(0, -1) : line))
    return false
  }

  try {
    let done = false
    while (!done) {
      const read = await reader.read()
      if (read.done) break
      buffer += read.value
      let start = 0
      let end: number
      while ((end = buffer.indexOf('\n', start)) !== -1) {
        if (end > start && handleLine(buffer.slice(start, end))) { done = true; break }
        start = end + 1
      }
      buffer = buffer.slice(start)
    }
    // a last line without final newline; any other unterminated text is a cut row
    if (!footer && (buffer.startsWith(']') || buffer.startsWith('{"error"'))) handleLine(buffer)
  } catch (err) {
    reader.cancel().catch(() => {})
    throw err
  }
  if (!head || !footer) throw new CompactJsonError('compact-json: the response ended before its last line', { truncated: true })
  return { ...head, ...footer }
}

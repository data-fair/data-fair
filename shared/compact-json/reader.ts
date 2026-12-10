// Reader of the `format=compact-json` response of /lines. Works in the browser and in Node (web streams only).
// Layout: a header of two lines, `{"columns":` or `{"total":N,"columns":` then `[…],"rows":[`, then one JSON array per line (followed by `,` except the
// last), then a last line starting with `]` that closes the rows and carries the keys known at the end.
// A line `{"error":{"status":…,"message":"…"}}` means the server failed mid-stream.

export type CompactJsonEnvelope = { columns: string[], total?: number, next?: string, [key: string]: any }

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

// the header lines, concatenated up to the one ending with `"rows":[`
const parseHead = (text: string): CompactJsonEnvelope => {
  const head = JSON.parse(text + ']}')
  delete head.rows
  if (!Array.isArray(head.columns)) throw new CompactJsonError('compact-json: the header carries no columns')
  if (head.dicts !== undefined) throw new CompactJsonError('compact-json: column dictionaries (dicts) are not supported')
  if (head.columns.some((c: any) => typeof c !== 'string')) throw new CompactJsonError('compact-json: unsupported columns (only plain keys are supported)')
  return head
}

export const readCompactJson = async (body: ReadableStream<Uint8Array>, handlers: CompactJsonHandlers): Promise<CompactJsonEnvelope> => {
  const reader = body.pipeThrough(new TextDecoderStream() as TransformStream<Uint8Array, string>).getReader()
  let head: CompactJsonEnvelope | undefined
  let footer: Record<string, any> | undefined
  let buffer = ''
  let headText = ''

  // returns true when the last line was met
  const handleLine = (line: string): boolean => {
    if (!head) {
      headText += line
      if (!line.endsWith('"rows":[')) return false
      head = parseHead(headText)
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

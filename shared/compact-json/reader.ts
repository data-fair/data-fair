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

// an envelope without its rows (mutated: `rows` is removed)
const checkHead = (head: any): CompactJsonEnvelope => {
  delete head.rows
  if (!Array.isArray(head.columns)) throw new CompactJsonError('compact-json: the header carries no columns')
  if (head.dicts !== undefined) throw new CompactJsonError('compact-json: column dictionaries (dicts) are not supported')
  if (head.columns.some((c: any) => typeof c !== 'string')) throw new CompactJsonError('compact-json: unsupported columns (only plain keys are supported)')
  return head
}

// the line logic shared by the streaming and the text readers: `push` takes the text read so far and
// returns what is left of it after its complete lines, `end` takes that rest once the body is over
const lineReader = (handlers: CompactJsonHandlers) => {
  let head: CompactJsonEnvelope | undefined
  let footer: Record<string, any> | undefined
  let headText = ''

  // returns true when the last line was met
  const handleLine = (line: string): boolean => {
    if (!head) {
      headText += line
      if (!line.endsWith('"rows":[')) return false
      // the header lines, concatenated up to the one ending with `"rows":[`
      head = checkHead(JSON.parse(headText + ']}'))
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

  return {
    get done () { return !!footer },
    push (buffer: string): string {
      let start = 0
      let end: number
      while ((end = buffer.indexOf('\n', start)) !== -1) {
        if (end > start && handleLine(buffer.slice(start, end))) return ''
        start = end + 1
      }
      return buffer.slice(start)
    },
    end (rest: string): CompactJsonEnvelope {
      // a last line without final newline; any other unterminated text is a cut row
      if (!footer && (rest.startsWith(']') || rest.startsWith('{"error"'))) handleLine(rest)
      if (!head || !footer) throw new CompactJsonError('compact-json: the response ended before its last line', { truncated: true })
      return { ...head, ...footer }
    }
  }
}

export const readCompactJson = async (body: ReadableStream<Uint8Array>, handlers: CompactJsonHandlers): Promise<CompactJsonEnvelope> => {
  const reader = body.pipeThrough(new TextDecoderStream() as TransformStream<Uint8Array, string>).getReader()
  const lines = lineReader(handlers)
  let buffer = ''
  try {
    while (!lines.done) {
      const read = await reader.read()
      if (read.done) break
      buffer = lines.push(buffer + read.value)
    }
    return lines.end(buffer)
  } catch (err) {
    reader.cancel().catch(() => {})
    throw err
  }
}

// The same reading from the whole text of a page, synchronous: for a small page whose rows are only
// used once it is complete (a table page), one native JSON.parse costs less than the streaming
// machinery. A text that is not a parsed envelope with rows (an error line, a cut body) goes through
// the line logic, so the errors are those of readCompactJson.
export const parseCompactJsonText = (text: string, handlers: CompactJsonHandlers): CompactJsonEnvelope => {
  let doc: any
  try { doc = JSON.parse(text) } catch (err) {}
  const rows = doc?.rows
  if (!Array.isArray(rows)) {
    const lines = lineReader(handlers)
    return lines.end(lines.push(text))
  }
  const head = checkHead(doc)
  handlers.onHead?.(head)
  for (const row of rows) handlers.onRow(row)
  return { ...head }
}

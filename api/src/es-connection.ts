import { Readable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import { UndiciConnection, errors } from '@elastic/elasticsearch'
import { rewriteLongTarget, reshapeLongTargetResponse } from './es-long-target.ts'

const responseText = (body: any, headers: Record<string, any>): string => {
  if (typeof body === 'string') return body
  const gzipped = String(headers['content-encoding'] ?? '').includes('gzip')
  return (gzipped ? gunzipSync(body) : body).toString()
}

// The transport destroys the body of a response it refuses (content-length above maxResponseSize)
// without listening to it, and undici then emits an 'error' event on that body: unhandled, it exits
// the process. Listening on every body keeps that error local; whoever reads a body (the transport's
// async iteration, a stream pipeline) still receives its errors through its own handling.
//
// A request whose index target is longer than maxTargetBytes is sent as a _msearch (es-long-target.ts).
export class GuardedUndiciConnection extends UndiciConnection {
  // bytes of the index target above which a request goes through a _msearch; keep it well under
  // Elasticsearch's http.max_initial_line_length (4kb by default), the line also carries the method,
  // the endpoint and the querystring
  static maxTargetBytes = 3000

  constructor (opts: ConstructorParameters<typeof UndiciConnection>[0]) {
    super(opts)
    const pool: any = this.pool
    const request = pool.request.bind(pool)
    pool.request = (opts: any, callback?: any) => {
      if (callback) return request(opts, callback)
      return request(opts).then((response: any) => {
        response.body?.on('error', () => {})
        return response
      })
    }
  }

  // one signature for the two overloads of the parent (buffered / asStream)
  async request (params: any, options: any): Promise<any> {
    const rewrite = rewriteLongTarget(params, (this.constructor as typeof GuardedUndiciConnection).maxTargetBytes)
    if (!rewrite) return super.request(params, options)
    const result: any = await super.request(rewrite.params, options)
    if (rewrite.endpoint === '_msearch') return result

    let text: string
    if (options?.asStream) {
      // one search chunk, already bounded by the caller: read whole to be reshaped
      const parts: Buffer[] = []
      try {
        for await (const part of result.body) parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part))
      } catch (err: any) {
        if (options.signal?.aborted) throw new errors.RequestAbortedError('Request aborted')
        throw new errors.ConnectionError(err.message)
      }
      text = responseText(Buffer.concat(parts), result.headers)
    } else {
      text = responseText(result.body, result.headers)
    }
    const reshaped = reshapeLongTargetResponse(rewrite.endpoint, result.statusCode, text)
    const headers = { ...result.headers }
    delete headers['content-length']
    delete headers['content-encoding']
    return {
      statusCode: reshaped.statusCode,
      headers,
      body: options?.asStream ? Readable.from([Buffer.from(reshaped.body)]) : reshaped.body
    }
  }
}

// the connection class of a client, with its own threshold
export const guardedConnection = (maxTargetBytes: number) => class extends GuardedUndiciConnection {
  static maxTargetBytes = maxTargetBytes
}

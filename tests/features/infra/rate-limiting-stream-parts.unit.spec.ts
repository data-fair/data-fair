import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { maxPendingSends } from '../../../api/src/misc/utils/throttle-wait.ts'

// res.streamParts installed by res.throttleEnd (rate-limiting.ts): incremental send of a response body
// through the same bandwidth bucket and send-slot queue as res.endParts. Helpers mirror
// rate-limiting-end-parts.unit.spec.ts.

process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')

const load = async () => ({
  ...await import('../../../api/src/misc/utils/rate-limiting.ts'),
  session: (await import('@data-fair/lib-express/index.js')).session
})

const fakeReq = () => {
  const headers: Record<string, string> = { 'x-forwarded-for': '9.9.9.9' }
  return {
    headers,
    method: 'GET',
    query: {},
    socket: { remoteAddress: '9.9.9.9' },
    get (name: string) { return headers[name.toLowerCase()] },
    __: (key: string) => key
  } as any
}

const fakeRes = () => {
  const res: any = new PassThrough()
  res.locals = {}
  res.status = function () { return this }
  res.type = function () { return this }
  res.send = function (body: any) { this.end(body); return this }
  return res
}

const preparedRes = async (mod: Awaited<ReturnType<typeof load>>, withThrottleEnd = true) => {
  const req = fakeReq()
  const res = fakeRes()
  await mod.session.middleware()(req, res, () => {})
  await mod.middleware(req, res, () => {})
  if (withThrottleEnd) res.throttleEnd()
  return res
}

// read until 'end' (normal termination)
const collect = (res: any) => new Promise<Buffer>((resolve, reject) => {
  const chunks: Buffer[] = []
  res.on('data', (c: Buffer) => chunks.push(c))
  res.on('end', () => resolve(Buffer.concat(chunks)))
  res.on('close', () => setImmediate(() => reject(new Error('response closed before end'))))
})

// read until 'close', recording whether the readable side ended
const collectUntilClose = (res: any) => new Promise<{ data: Buffer, ended: boolean, destroyed: boolean }>((resolve) => {
  const chunks: Buffer[] = []
  let ended = false
  res.on('data', (c: Buffer) => chunks.push(c))
  res.on('end', () => { ended = true })
  res.on('close', () => resolve({ data: Buffer.concat(chunks), ended, destroyed: res.destroyed }))
})

test.describe('res.streamParts', () => {
  test('pushed parts arrive in order and end terminates the response', async () => {
    const mod = await load()
    mod.clear()
    const res = await preparedRes(mod)
    const w = res.streamParts()
    w.push(Buffer.from('a')); w.push(Buffer.from('b')); w.end()
    assert.equal((await collect(res)).toString(), 'ab')
    assert.equal(w.bytes, 2)
    assert.equal(res.locals.streamedBytes, 2)
  })

  test('abort writes the last part after the queued ones, then destroys without ending', async () => {
    const mod = await load()
    mod.clear()
    const res = await preparedRes(mod)
    const w = res.streamParts()
    w.push(Buffer.from('row1\n')); w.abort(Buffer.from('{"error":{}}'))
    const { data, ended, destroyed } = await collectUntilClose(res)
    assert.equal(data.toString(), 'row1\n{"error":{}}')
    assert.equal(ended, false)
    assert.equal(destroyed, true)
  })

  test('a response closed before the first push drops the parts and releases the slot', async () => {
    const mod = await load()
    mod.clear()
    for (let i = 0; i <= maxPendingSends; i++) {
      // stay under the request-count limit (see the endParts spec)
      if (i === maxPendingSends - 10) await new Promise(resolve => setTimeout(resolve, 1100))
      const res = await preparedRes(mod)
      res.destroy()
      const w = res.streamParts()
      w.push(Buffer.from('x')); w.end()
    }
    const res = await preparedRes(mod)
    const w = res.streamParts()
    w.push(Buffer.from('hello')); w.end()
    assert.equal((await collect(res)).toString(), 'hello')
  })

  test('a client closing mid-stream releases the slot', async () => {
    const mod = await load()
    mod.clear()
    for (let i = 0; i <= maxPendingSends; i++) {
      if (i === maxPendingSends - 10) await new Promise(resolve => setTimeout(resolve, 1100))
      const res = await preparedRes(mod)
      const w = res.streamParts()
      w.push(Buffer.from('x'))
      res.destroy()
    }
    const res = await preparedRes(mod)
    const w = res.streamParts()
    w.push(Buffer.from('ok')); w.end()
    assert.equal((await collect(res)).toString(), 'ok')
  })

  test.describe('over a real http connection', () => {
    const serve = async (mod: Awaited<ReturnType<typeof load>>, handler: (w: any) => void) => {
      const server = http.createServer(async (req: any, res: any) => {
        req.get = (name: string) => req.headers[name.toLowerCase()]
        req.__ = (key: string) => key
        res.locals = {}
        await mod.session.middleware()(req, res, () => {})
        await mod.middleware(req, res, () => {})
        res.throttleEnd()
        handler(res.streamParts())
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      return { server, port: (server.address() as any).port as number }
    }
    const get = (port: number, headers: Record<string, string> = {}) => new Promise<{ body: string, complete: boolean, ended: boolean, errored: boolean }>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/', headers: { 'x-forwarded-for': '9.9.9.9', ...headers } }, (res) => {
        const chunks: Buffer[] = []
        let ended = false
        let errored = false
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => { ended = true })
        res.on('error', () => { errored = true })
        res.on('close', () => resolve({ body: Buffer.concat(chunks).toString(), complete: res.complete, ended, errored }))
      })
      req.on('error', reject)
    })

    test('abort delivers the error line then terminates the connection abnormally', async () => {
      const mod = await load()
      mod.clear()
      const errorLine = '\n{"error":{"status":500,"message":"boom"}}'
      const { server, port } = await serve(mod, (w) => {
        w.push(Buffer.from('{"results":[')); w.push(Buffer.from('{"a":1},')); w.push(Buffer.from('{"a":2}'))
        w.abort(Buffer.from(errorLine))
      })
      try {
        const r = await get(port)
        assert.ok(r.body.startsWith('{"results":[{"a":1},{"a":2}'), r.body)
        assert.ok(r.body.endsWith(errorLine), r.body)
        assert.equal(r.complete, false, 'the chunked body must not be terminated cleanly')
      } finally {
        server.closeAllConnections(); server.close()
      }
    })

    test('abort on the unthrottled path (x-ignore-rate-limiting) also delivers the error line', async () => {
      const mod = await load()
      mod.clear()
      const config = (await import('../../../api/src/config.ts')).default as any
      const previous = config.secretKeys.ignoreRateLimiting
      config.secretKeys.ignoreRateLimiting = 'test-ignore-secret'
      const errorLine = '\n{"error":{"status":500,"message":"boom"}}'
      const big = Buffer.alloc(2 * 1024 * 1024, 'a') // larger than the socket buffers: the tail is still unsent at 'end'
      const { server, port } = await serve(mod, (w) => {
        w.push(big)
        w.abort(Buffer.from(errorLine))
      })
      try {
        const r = await get(port, { 'x-ignore-rate-limiting': 'test-ignore-secret' })
        assert.equal(r.body.length, big.length + errorLine.length)
        assert.ok(r.body.endsWith(errorLine))
        assert.equal(r.complete, false)
      } finally {
        config.secretKeys.ignoreRateLimiting = previous
        server.closeAllConnections(); server.close()
      }
    })

    test('end terminates normally with the full body', async () => {
      const mod = await load()
      mod.clear()
      const { server, port } = await serve(mod, (w) => {
        w.push(Buffer.from('abc')); w.push(Buffer.from('def')); w.end()
      })
      try {
        const r = await get(port)
        assert.equal(r.body, 'abcdef')
        assert.equal(r.complete, true)
        assert.equal(r.ended, true)
      } finally {
        server.closeAllConnections(); server.close()
      }
    })
  })

  test('throws before throttleEnd', async () => {
    const mod = await load()
    mod.clear()
    const res = await preparedRes(mod, false)
    assert.throws(() => res.streamParts())
  })
})

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import v8 from 'node:v8'
import vm from 'node:vm'
import type { AddressInfo } from 'node:net'
import { esJson, lastSortFromTail, searchBytes } from './es-http.ts'

let server: http.Server
let base: string
let lastUrl = ''
let lastHeaders: http.IncomingHttpHeaders = {}

const HITS = 5000
const hitText = (i: number, withSort: boolean) =>
  `{"_index":"idx","_id":"${i}","_source":{"text":"${'x'.repeat(10_000)}"}${withSort ? `,"sort":[${i}]` : ''}}`

before(async () => {
  server = http.createServer(async (req, res) => {
    lastUrl = req.url!
    lastHeaders = req.headers
    req.resume()
    await new Promise(resolve => req.once('end', resolve))
    if (req.url!.startsWith('/breaker/')) {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"type":"circuit_breaking_exception","reason":"too big"}}')
    } else if (req.url!.startsWith('/fail')) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{"error":"boom"}')
    } else if (req.url!.startsWith('/split')) {
      // the marker cut across separate chunks
      res.writeHead(200, { 'content-type': 'application/json' })
      const parts = ['{"hits":{"hits":[{"_ind', 'ex":"a","t":"x"},{"_index":"b","sort":[1]}]}}']
      for (const part of parts) {
        res.write(part)
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      res.end()
    } else if (req.url!.startsWith('/ok')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"a":1}')
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      // generated lazily in 64 KB writes: the server shares the process with the client under test
      const write = async (chunk: string) => {
        if (!res.write(chunk)) await new Promise(resolve => res.once('drain', resolve))
      }
      let pending = '{"hits":{"hits":['
      for (let i = 0; i < HITS; i++) {
        pending += i === HITS - 1 ? hitText(i, true) + ']}}' : hitText(i, false) + ','
        while (pending.length >= 65_536) {
          await write(pending.slice(0, 65_536))
          pending = pending.slice(65_536)
        }
      }
      await write(pending)
      res.end()
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => { server.close() })

test('lastSortFromTail returns the last sort array', () => {
  assert.deepEqual(lastSortFromTail('..."sort":[1]},{"_index":"x","sort":[42,"a"]}]}}'), [42, 'a'])
})

test('lastSortFromTail handles brackets inside strings', () => {
  assert.deepEqual(lastSortFromTail('{"sort":["a]b",3]}'), ['a]b', 3])
})

test('lastSortFromTail returns null without hits', () => {
  assert.equal(lastSortFromTail('{"hits":{"hits":[]}}'), null)
})

test('searchBytes counts a large body without holding it', async () => {
  // live memory only: a forced gc before each sample drops the garbage of the in-process test server
  v8.setFlagsFromString('--expose-gc')
  const gc = vm.runInNewContext('gc') as () => void
  const held = () => { gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers }
  const start = held()
  let peak = start
  const timer = setInterval(() => { peak = Math.max(peak, held()) }, 20)
  let r
  try {
    r = await searchBytes(base, 'idx', {})
  } finally {
    clearInterval(timer)
  }
  assert.equal(r.status, 200)
  assert.equal(r.hits, HITS)
  assert.deepEqual(r.lastSort, [HITS - 1])
  assert.ok(r.bytes > 49_000_000, `bytes ${r.bytes}`)
  assert.ok(peak - start < 30_000_000, `held ${peak - start}`)
  assert.equal(lastUrl, '/idx/_search?allow_partial_search_results=false&timeout=45s')
  assert.equal(lastHeaders['accept-encoding'], 'identity')
})

test('searchBytes counts a marker split across chunks', async () => {
  const r = await searchBytes(base + '/split', 'idx', {})
  assert.equal(r.hits, 2)
  assert.deepEqual(r.lastSort, [1])
})

test('searchBytes reports a 429 breaker error', async () => {
  const r = await searchBytes(base + '/breaker', 'idx', {})
  assert.equal(r.status, 429)
  assert.equal(r.errorType, 'circuit_breaking_exception')
})

test('esJson returns parsed json and throws with status on errors', async () => {
  assert.deepEqual(await esJson(base, 'POST', '/ok', { q: 1 }), { a: 1 })
  await assert.rejects(esJson(base, 'GET', '/fail'), /500.*boom/)
})

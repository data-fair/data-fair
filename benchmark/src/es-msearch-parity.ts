// Every data-fair read is a _msearch of one search (api/src/datasets/es/msearch.ts). This checks, on a real
// node (ES 7.17 in production), that it behaves as the direct _search it replaces: same results, same errors,
// timeouts, client-disconnect cancellation, shared request cache, latency, retries, tasks. It seeds its own
// `parity-*` indices (200k docs in 3 shards, 20 one-shard leaves) and deletes them at the end. Usage:
//   docker run -d --rm --name es717 -p 127.0.0.1:19217:9200 -e discovery.type=single-node \
//     -e xpack.security.enabled=false -e ES_JAVA_OPTS="-Xms1g -Xmx1g" ghcr.io/data-fair/elasticsearch:7.17.28
//   node --experimental-strip-types src/es-msearch-parity.ts --node=http://localhost:19217
// Exits with 1 when a result or an error differs.

import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { Client } from '@elastic/elasticsearch'
import { searchOne } from '../../api/src/datasets/es/msearch.ts'
import { extractError } from '../../api/src/datasets/es/operations.ts'

const { values } = parseArgs({ options: { node: { type: 'string', default: 'http://localhost:19217' } } })
const client = new Client({ node: values.node! })
const leaves = Array.from({ length: 20 }, (_, i) => `parity-leaf-${String(i).padStart(2, '0')}`).join(',')
const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta']
let differences = 0

const seed = async () => {
  await client.indices.delete({ index: 'parity-*' }).catch(() => {})
  const mappings = { properties: { v: { type: 'integer' }, k: { type: 'keyword' }, t: { type: 'text' } } } as const
  const doc = (v: number) => ({ v, k: words[v % 8], t: Array.from({ length: 6 }, (_, j) => words[(v * 7 + j * 3) % 8]).join(' ') })
  await client.indices.create({ index: 'parity-slow', settings: { number_of_shards: 3, number_of_replicas: 0 }, mappings })
  for (let b = 0; b < 20; b++) {
    await client.bulk({ index: 'parity-slow', operations: Array.from({ length: 10000 }, (_, i) => [{ index: {} }, doc(b * 10000 + i)]).flat() })
  }
  for (let c = 0; c < 20; c++) {
    const index = `parity-leaf-${String(c).padStart(2, '0')}`
    await client.indices.create({ index, settings: { number_of_shards: 1, number_of_replicas: 0 }, mappings })
    await client.bulk({ index, operations: Array.from({ length: 2000 }, (_, i) => [{ index: {} }, doc(i)]).flat() })
  }
  await client.indices.refresh({ index: 'parity-*' })
}

type Outcome = { status: number, body: any }
const direct = async (index: string, body: any, qs: Record<string, string> = {}): Promise<Outcome> => {
  try {
    const r: any = await client.transport.request({ method: 'POST', path: `/${index}/_search`, body, querystring: { allow_partial_search_results: 'false', timeout: '45s', ...qs } }, { meta: true })
    return { status: r.statusCode, body: r.body }
  } catch (err: any) { return { status: err.meta?.statusCode, body: err.meta?.body } }
}
const viaMsearch = async (index: string, body: any, options: Record<string, any> = {}): Promise<Outcome> => {
  try {
    return { status: 200, body: await searchOne(client, index, body, { allowPartial: false, timeout: '45s', ...options }) }
  } catch (err: any) { return { status: err.meta?.statusCode, body: err.meta?.body } }
}
const strip = (b: any) => { const { took, ...rest } = b ?? {}; return rest }
const errorOf = (b: any) => b?.error ? { type: b.error.type, root: b.error.root_cause?.[0]?.type } : null
const check = (label: string, same: boolean, detail = '') => {
  if (!same) differences++
  console.log(`  ${same ? 'SAME' : 'DIFF'}  ${label}${detail ? ' — ' + detail : ''}`)
}
const slowBody = (n: number) => ({ size: 0, track_total_hits: true, query: { bool: { filter: { script: { script: { source: "long s=0; for (int i=0;i<params.n;i++){s+=i;} return s>=0 && doc['v'].value>=0;", params: { n } } } } } } })
const searchTasks = async () => {
  const r: any = await client.tasks.list({ actions: '*search*', detailed: true })
  return Object.values(r.nodes ?? {}).flatMap((n: any) => Object.values(n.tasks)) as any[]
}
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const pct = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))]

console.log(`node ${values.node}: ${((await client.info()) as any).version.number}`)
await seed()

console.log('\nresults')
const shapes: Record<string, any> = {
  page: { size: 20, sort: [{ v: 'asc' }], track_total_hits: true, query: { term: { k: 'beta' } } },
  text: { size: 5, query: { match: { t: 'alpha gamma' } }, sort: ['_score', { v: 'asc' }] },
  aggs: { size: 0, aggs: { k: { terms: { field: 'k', size: 10 }, aggs: { s: { sum: { field: 'v' } } } }, card: { cardinality: { field: 'v' } } } },
  collapse: { size: 10, collapse: { field: 'k' }, sort: [{ v: 'desc' }] },
  searchAfter: { size: 5, sort: [{ v: 'asc' }, { k: 'asc' }], search_after: [100, 'alpha'] },
  indexFilter: { size: 3, sort: [{ v: 'asc' }], query: { bool: { filter: [{ terms: { _index: ['parity-leaf-03', 'parity-leaf-07'] } }] } } }
}
for (const [name, body] of Object.entries(shapes)) {
  const d = await direct(leaves, body); const m = await viaMsearch(leaves, body)
  let same = d.status === m.status
  try { assert.deepEqual(strip(m.body), strip(d.body)) } catch { same = false }
  check(name, same)
}

console.log('\nerrors (status and type)')
const errorCases: Record<string, [string, any]> = {
  missingIndex: [leaves + ',parity-nope', { size: 0 }],
  badField: [leaves, { aggs: { x: { sum: { field: 't' } } } }],
  badRange: [leaves, { query: { range: { k: { gte: 'a', format: 'bad' } } } }],
  unknownQuery: [leaves, { query: { not_a_query: {} } }],
  tooManyBuckets: ['parity-slow', { size: 0, aggs: { v: { terms: { field: 'v', size: 70000 } } } }],
  resultWindow: [leaves, { from: 20000, size: 10 }]
}
for (const [name, [index, body]] of Object.entries(errorCases)) {
  const d = await direct(index, body, { request_cache: 'false' }); const m = await viaMsearch(index, body, { requestCache: false })
  check(name, d.status === m.status && JSON.stringify(errorOf(d.body)) === JSON.stringify(errorOf(m.body)), `${d.status} ${errorOf(d.body)?.type}`)
}

console.log('\ntimeout (allow_partial_search_results=false)')
{
  const d = await direct('parity-slow', slowBody(100001), { timeout: '1s', request_cache: 'false' })
  const m = await viaMsearch('parity-slow', slowBody(100002), { timeout: '1s', requestCache: false })
  const mapped = (o: Outcome) => extractError({ meta: { statusCode: o.status, body: o.body }, statusCode: o.status }).status
  check('data-fair status', mapped(d) === mapped(m), `${mapped(d)}`)
}

console.log('\nclient disconnect')
for (const mode of ['direct', 'msearch']) {
  const controller = new AbortController()
  const body = slowBody(200000 + (mode === 'direct' ? 1 : 2))
  const p = mode === 'direct'
    ? client.search({ index: 'parity-slow', request_cache: false, ...body } as any, { signal: controller.signal })
    : searchOne(client, 'parity-slow', body, { requestCache: false }, { signal: controller.signal, requestTimeout: '60s', esElapsedMs: 0 })
  p.catch(() => {})
  await wait(3000)
  const before = (await searchTasks()).length
  controller.abort()
  await wait(1500)
  const after = (await searchTasks()).length
  check(`${mode} cancelled`, before > 0 && after === 0, `${before} tasks → ${after}`)
  await wait(1000)
}

console.log('\nshard request cache')
{
  const cacheStats = async () => ((await client.indices.stats({ index: 'parity-slow', metric: 'request_cache' })) as any)._all.total.request_cache
  const body = { size: 0, aggs: { k: { terms: { field: 'k' } } } }
  await client.indices.clearCache({ index: 'parity-slow', request: true })
  let s0 = await cacheStats(); await direct('parity-slow', body); await direct('parity-slow', body); let s1 = await cacheStats()
  const directHits = s1.hit_count - s0.hit_count
  await client.indices.clearCache({ index: 'parity-slow', request: true })
  s0 = await cacheStats(); await viaMsearch('parity-slow', body); await viaMsearch('parity-slow', body); s1 = await cacheStats()
  check('hits on a repeated search', directHits === s1.hit_count - s0.hit_count, `${directHits} hits`)
}

console.log('\nretries of a 503')
{
  let attempts = 0
  const count = () => { attempts++ }
  client.diagnostic.on('request', count)
  const body = { size: 0, aggs: { v: { terms: { field: 'v', size: 70000 } } } }
  await direct('parity-slow', body, { request_cache: 'false' }); const d = attempts
  attempts = 0; await viaMsearch('parity-slow', body, { requestCache: false }); const m = attempts
  client.diagnostic.off('request', count)
  console.log(`  INFO  direct ${d} attempts, msearch ${m} (the client retries 502/503/504 on the HTTP status only)`)
}

console.log('\ntasks')
{
  const p = searchOne(client, 'parity-slow', slowBody(150003), { requestCache: false })
  await wait(1500)
  for (const t of await searchTasks()) console.log(`  INFO  ${t.action}${t.parent_task_id ? ' (child)' : ''}`)
  await p
}

console.log('\nlatency (interleaved, request cache off), p50 / p95 ms')
const bench = async (label: string, index: string, body: any, n: number) => {
  const d: number[] = []; const m: number[] = []
  for (let i = 0; i < 20; i++) { await direct(index, body, { request_cache: 'false' }); await viaMsearch(index, body, { requestCache: false }) }
  for (let i = 0; i < n; i++) {
    let t = performance.now(); await direct(index, body, { request_cache: 'false' }); d.push(performance.now() - t)
    t = performance.now(); await viaMsearch(index, body, { requestCache: false }); m.push(performance.now() - t)
  }
  console.log(`  INFO  ${label} (n=${n}): direct ${pct(d, 0.5).toFixed(2)} / ${pct(d, 0.95).toFixed(2)}, msearch ${pct(m, 0.5).toFixed(2)} / ${pct(m, 0.95).toFixed(2)}`)
}
await bench('small page, 1 index', 'parity-leaf-00', { size: 10, query: { term: { k: 'beta' } } }, 1000)
await bench('small page, 20 indices', leaves, { size: 10, query: { term: { k: 'beta' } } }, 1000)
await bench('aggs, 200k docs', 'parity-slow', { size: 0, aggs: { k: { terms: { field: 'k' } } } }, 200)
await bench('10000 hits, 200k docs', 'parity-slow', { size: 10000, sort: [{ v: 'asc' }] }, 30)

await client.indices.delete({ index: 'parity-*' })
await client.close()
console.log(differences ? `\n${differences} difference(s)` : '\nno difference')
process.exit(differences ? 1 : 0)

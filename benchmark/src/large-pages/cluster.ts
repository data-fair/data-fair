// Two-node Elasticsearch clusters (one data node, one coordinating-only node) driven with docker.
// Only containers named bench-lp-* and the bench-lp-net network are ever touched.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { esJson } from './es-http.ts'
import { generateRow, indexMapping, indexName } from './rows.ts'

const execFileAsync = promisify(execFile)

export type EsVersion = '7.17' | '8.19'

const NETWORK = 'bench-lp-net'
const IMAGES: Record<EsVersion, string> = {
  7.17: 'ghcr.io/data-fair/elasticsearch:7.17.28',
  8.19: 'ghcr.io/data-fair/elasticsearch:8.19.9'
}
const PORTS: Record<EsVersion, number> = { 7.17: 29271, 8.19: 29281 }
const BATCH_BYTES = 20 * 1024 * 1024

const short = (v: EsVersion) => v.replace('.', '')
const containerName = (v: EsVersion, role: 'data' | 'coord') => `bench-lp-${short(v)}-${role}`

export function coordUrl (v: EsVersion): string {
  return `http://localhost:${PORTS[v]}`
}

export function dockerRunArgs (v: EsVersion, role: 'data' | 'coord', opts: { dataHeap?: string } = {}): string[] {
  const dataName = containerName(v, 'data')
  const heap = role === 'data' ? (opts.dataHeap ?? '8g') : '1g'
  const javaOpts = `-Xms${heap} -Xmx${heap}` + (role === 'coord' ? ' -XX:+UseG1GC -XX:G1ReservePercent=25 -XX:InitiatingHeapOccupancyPercent=30' : '')
  const env = [
    'cluster.name=bench-lp',
    `node.name=${containerName(v, role)}`,
    'xpack.security.enabled=false',
    `discovery.seed_hosts=${dataName}`,
    `ES_JAVA_OPTS=${javaOpts}`
  ]
  if (role === 'data') env.push(`cluster.initial_master_nodes=${dataName}`)
  // 7.17 rejects `node.roles=[]` from the environment ("unknown role [[]]") and ignores an empty value,
  // so the coordinating-only node uses the legacy role flags there (removed in 8.x).
  else if (v === '7.17') env.push('node.master=false', 'node.data=false', 'node.ingest=false', 'node.ml=false', 'node.transform=false', 'node.remote_cluster_client=false')
  else env.push('node.roles=[]')
  const args = ['run', '-d', '--name', containerName(v, role), '--network', NETWORK]
  if (role === 'coord') args.push('-p', `${PORTS[v]}:9200`)
  for (const e of env) args.push('-e', e)
  args.push(IMAGES[v])
  return args
}

async function docker (args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('docker', args, { maxBuffer: 16 * 1024 * 1024 })
  return stdout
}

async function removeContainers (v: EsVersion) {
  for (const role of ['coord', 'data'] as const) {
    try { await docker(['rm', '-f', containerName(v, role)]) } catch { /* absent */ }
  }
}

export async function clusterDown (v: EsVersion): Promise<void> {
  await removeContainers(v)
  // one version at a time is the rule; a network still used by the other version's containers refuses removal
  try { await docker(['network', 'rm', NETWORK]) } catch { /* absent or in use */ }
}

export async function clusterUp (v: EsVersion, opts: { dataHeap?: string } = {}): Promise<void> {
  await removeContainers(v)
  try {
    await docker(['network', 'inspect', NETWORK])
  } catch {
    await docker(['network', 'create', NETWORK])
  }
  try {
    await docker(dockerRunArgs(v, 'data', opts))
    await docker(dockerRunArgs(v, 'coord', opts))
    await waitReady(v)
  } catch (err) {
    await removeContainers(v)
    throw err
  }
}

async function waitReady (v: EsVersion): Promise<void> {
  const deadline = Date.now() + 180_000
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const health = await esJson(coordUrl(v), 'GET', '/_cluster/health', undefined, 5000)
      if (health.status === 'green' && health.number_of_nodes === 2) return
      lastError = `status ${health.status}, ${health.number_of_nodes} nodes`
    } catch (err) {
      lastError = (err as Error).message
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error(`cluster ${v} not ready after 180 s: ${lastError}`)
}

export async function dataNodeAlive (v: EsVersion): Promise<boolean> {
  try {
    const out = await docker(['inspect', '-f', '{{.State.Running}}', containerName(v, 'data')])
    return out.trim() === 'true'
  } catch {
    return false
  }
}

export async function coordNodeId (base: string): Promise<string> {
  const res = await esJson(base, 'GET', '/_nodes/_local')
  return Object.keys(res.nodes)[0]
}

async function bulk (base: string, ndjson: string) {
  const res = await fetch(base + '/_bulk', {
    method: 'POST',
    headers: { 'content-type': 'application/x-ndjson', 'accept-encoding': 'identity' },
    body: ndjson
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`bulk -> ${res.status}: ${text.slice(0, 500)}`)
  const body = JSON.parse(text)
  if (body.errors) {
    const failed = body.items.find((item: any) => item.index?.error)
    throw new Error('bulk errors: ' + JSON.stringify(failed).slice(0, 500))
  }
}

export async function loadIndex (base: string, rowBytes: number, rows: number): Promise<{ index: string, storeBytesPerDoc: number }> {
  const index = indexName(rowBytes)
  try {
    await esJson(base, 'DELETE', '/' + index)
  } catch (err) {
    if (!(err as Error).message.includes('-> 404')) throw err
  }
  await esJson(base, 'PUT', '/' + index, {
    settings: { number_of_shards: 1, number_of_replicas: 0 },
    mappings: indexMapping()
  })
  let batch: string[] = []
  let size = 0
  for (let i = 0; i < rows; i++) {
    const line = JSON.stringify({ index: { _index: index, _id: String(i) } }) + '\n' + JSON.stringify(generateRow(i, rowBytes)) + '\n'
    batch.push(line)
    size += Buffer.byteLength(line)
    if (size >= BATCH_BYTES) {
      await bulk(base, batch.join(''))
      batch = []
      size = 0
    }
  }
  if (batch.length) await bulk(base, batch.join(''))
  await esJson(base, 'POST', `/${index}/_refresh`)
  await esJson(base, 'POST', `/${index}/_forcemerge?max_num_segments=1`)
  const stats = await esJson(base, 'GET', `/${index}/_stats/store,docs`)
  const primaries = stats._all.primaries
  return { index, storeBytesPerDoc: primaries.store.size_in_bytes / primaries.docs.count }
}

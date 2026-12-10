import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

// Every Elasticsearch read goes through a _msearch of one search (api/src/datasets/es/msearch.ts): an index
// target in the URL is refused by ES past http.max_initial_line_length (a virtual dataset of ~85 leaves).
// A direct _search or _count would bring the limit back for the datasets it reads.
const apiSrc = path.resolve(import.meta.dirname, '../../../api/src')
const allowed = new Set(['datasets/es/msearch.ts'])
const direct = [
  /\b(client|es|esClient)\.(search|count)\(/,
  /\/_search\b/,
  /\/_count\b/,
  /\$\{[^}]*\}\/_msearch/
]

const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const p = path.join(dir, name)
  if (statSync(p).isDirectory()) return files(p)
  return /\.(ts|js)$/.test(name) ? [p] : []
})

test('no direct _search or _count, reads go through a _msearch', () => {
  const found: string[] = []
  for (const file of files(apiSrc)) {
    const rel = path.relative(apiSrc, file)
    if (allowed.has(rel)) continue
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const code = line.trim()
      if (code.startsWith('//') || code.startsWith('*')) return
      if (direct.some(re => re.test(code))) found.push(`${rel}:${i + 1}: ${code}`)
    })
  }
  assert.deepEqual(found, [])
})

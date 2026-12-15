/**
 * The API document is written by hand beside the routes, and the agents' tools are generated from it:
 * a query parameter a route reads but its operation does not declare is invisible to every agent. This
 * test compares, for the routes it covers, the parameters their code reads with those their operations
 * declare. A parameter left undocumented on purpose goes to EXCEPTIONS with its reason.
 */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync } from 'node:fs'

process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')

const root = path.resolve(import.meta.dirname, '../../..')

/** the query parameters a source file reads: req.query.x, req.query['x'], reqQuery.x, reqQuery['x'] */
export const readQueryParams = (source: string): Set<string> => {
  const params = new Set<string>()
  for (const m of source.matchAll(/\b(?:req\.query|reqQuery)(?:\.([A-Za-z_$][\w$]*)|\[['"]([^'"]+)['"]\])/g)) params.add(m[1] ?? m[2])
  return params
}

/** the routes covered so far: the files reading the parameters, the operations declaring them */
const COVERED: { files: string[], operations: string[] }[] = [
  { files: ['api/src/base-applications/router.ts'], operations: ['listBaseApplications'] },
  { files: ['api/src/applications/router.ts', 'api/src/applications/service.ts'], operations: ['listApplications', 'getApplication'] }
]

/** parameters read but left undocumented on purpose: '<file>:<param>' → reason */
const EXCEPTIONS: Record<string, string> = {
  'api/src/applications/router.ts:asVisitor': 'the back-office preview of what a visitor of the account sees, an admin tool',
  'api/src/applications/router.ts:schemaOnly': 'read by GET /applications/{id}/configuration, an option of the back-office, not by these operations',
  'api/src/applications/router.ts:html': 'read by GET /applications/{id}/base-application, not by these operations',
  'api/src/applications/service.ts:facets': 'the facet counts of the back-office listing'
}

const declaredParams = (doc: any, operationIds: string[]): Set<string> => {
  const declared = new Set<string>()
  for (const pathItem of Object.values<any>(doc.paths)) {
    for (const [method, op] of Object.entries<any>(pathItem)) {
      if (method === 'parameters' || !operationIds.includes(op?.operationId)) continue
      for (const p of [...(pathItem.parameters ?? []), ...(op.parameters ?? [])]) if (p.in === 'query') declared.add(p.name)
    }
  }
  return declared
}

test.describe('the API document declares the query parameters its routes read', () => {
  test('every covered route', async () => {
    const doc = (await import('../../../api/contract/api-docs.ts')).default('http://localhost')
    const missing: string[] = []
    for (const { files, operations } of COVERED) {
      const declared = declaredParams(doc, operations)
      assert.ok(declared.size, `no query parameter declared by ${operations.join(', ')}: an operationId is wrong`)
      for (const file of files) {
        for (const param of readQueryParams(readFileSync(path.join(root, file), 'utf8'))) {
          if (!declared.has(param) && !EXCEPTIONS[`${file}:${param}`]) missing.push(`${file}: ${param}`)
        }
      }
    }
    assert.deepEqual(missing, [], 'read by the code, not declared by its operations (declare it, or add it to EXCEPTIONS with its reason)')
  })
})

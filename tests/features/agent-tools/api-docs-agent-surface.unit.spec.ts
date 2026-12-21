/**
 * The agent-facing surface of this API: what `@data-fair/openapi-mcp` generates from the
 * x-agent annotations of data-fair's part of the platform document (tools named `datafair_…`), as one golden of the whole tool set, and the tools
 * each scope set reaches through `toolsForScopes`. `lint: 'error'` refuses a description that
 * contradicts its schema; the golden turns any change to a tool's name, description, schema or
 * security into a diff a reviewer sees. Regenerate with UPDATE_GOLDEN=1 when the change is intended.
 */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { load, toolSetSnapshot, toolsForScopes } from '@data-fair/openapi-mcp'

process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')

const goldenPath = path.resolve(import.meta.dirname, '../../fixtures/agent-surface.json')
const PUBLIC_URL = 'https://example.test/data-fair'

const generators = async () => ({
  apiDocs: (await import('../../../api/contract/api-docs.ts')).default,
  datasetAPIDocs: (await import('../../../api/contract/dataset-api-docs.ts')).default,
  xAgent: await import('../../../api/contract/x-agent.ts')
})

/** data-fair's fragment alone in the platform document, as the route serves it on the site of PUBLIC_URL */
const platformDoc = async () => {
  const { apiDocs } = await generators()
  const { prepareFragment, mergePlatformDoc } = await import('../../../api/contract/platform-api-docs.ts')
  const { platformServices, siteOrigin } = await import('../../../api/src/platform-api-docs/service.ts')
  const { service } = platformServices({ publicUrl: PUBLIC_URL, directoryUrl: 'https://example.test/simple-directory' })[0]
  const prepared = prepareFragment(service, apiDocs(PUBLIC_URL))
  if ('refused' in prepared) throw new Error(prepared.refused)
  return mergePlatformDoc(siteOrigin(PUBLIC_URL), [{ service, fragment: prepared.fragment, status: 'ok' }], { version: 'test', oauth2Description: '' })
}

/** Serves what the root router serves at /api/v1/agents/skills/<name>.md, so linked skill bodies resolve offline. */
const skillFetch = (async (input: RequestInfo | URL) => {
  const url = input instanceof Request ? input.url : String(input)
  const prefix = `${PUBLIC_URL}/api/v1/agents/skills/`
  const { readAgentSkill } = await import('../../../api/contract/agent-skills.ts')
  const body = url.startsWith(prefix) && url.endsWith('.md') ? readAgentSkill(url.slice(prefix.length, -3)) : undefined
  return body ? new Response(body, { headers: { 'content-type': 'text/markdown' } }) : new Response('not found', { status: 404 })
}) as typeof fetch

const adminSession: any = {
  user: { id: 'admin', name: 'Admin', email: 'admin@test.com', adminMode: 1, isAdmin: 1, organizations: [] },
  account: { type: 'user', id: 'admin', name: 'Admin' },
  accountRole: 'admin'
}

const prefixed = (...names: string[]) => names.map(name => `datafair_${name}`)

const datasetReads = prefixed('aggregate_data', 'calculate_metric', 'describe_dataset', 'get_field_values', 'search_data')
const datasetFileReads = prefixed('download_dataset_file', 'download_dataset_converted_file', 'export_data')
const datasetFileWrites = prefixed('create_dataset_from_file', 'replace_dataset_file')

/** A file store, as the MCP server is configured once the agents service has one: the upload tools exist only then. */
const FILES = { urlPrefixes: ['https://files.example.test/agent-files/'] }

/** the json-layout form tools of the platform document (openapi-mcp editor group), offered with the forms datafair_application_config, datafair_create_line and datafair_edit_line */
const formTools = ['describeState', 'getData', 'setFieldValue', 'setData', 'getFieldSuggestions', 'editArray', 'saveForm', 'reloadForm'].map(verb => `form_${verb}`)

const datasetsRead = [...datasetReads, ...datasetFileReads, ...prefixed('list_datasets', 'list_account_datasets', 'list_publication_sites', 'read_line')]
// the line forms, with preview_change: what a form call would change, for an approval review
const datasetsWrite = [...datasetsRead, ...datasetFileWrites, ...prefixed('update_dataset', 'delete_line', 'bulk_lines'), ...formTools, 'preview_change']
const datasetsAdmin = [...datasetsWrite, ...prefixed('publish_dataset', 'delete_dataset', 'get_dataset_permissions', 'set_dataset_permissions')]
const applicationsRead = prefixed('list_account_applications', 'describe_application', 'preview_application', 'list_base_applications')
// preview_change: what a form call would change, for an approval review (offered with the form)
const applicationsWrite = [...applicationsRead, ...prefixed('update_application', 'create_application'), ...formTools, 'preview_change']
const applicationsAdmin = [...applicationsWrite, ...prefixed('publish_application', 'delete_application', 'get_application_permissions', 'set_application_permissions')]

/** The tools a token with these scopes reaches, with a file store. */
const expectedTools: Record<string, string[]> = {
  'datasets:read': datasetsRead,
  'datasets:write': datasetsWrite,
  'datasets:admin': datasetsAdmin,
  datasets: datasetsAdmin,
  'applications:read': applicationsRead,
  'applications:write': applicationsWrite,
  'applications:admin': applicationsAdmin,
  applications: applicationsAdmin
}

/** Every nested property path under a schema, `[]` marking array items, composition keywords followed. */
const nestedPaths = (schema: any, prefix: string, out: string[] = [], depth = 0): string[] => {
  if (!schema || typeof schema !== 'object' || depth > 8) return out
  for (const k of ['oneOf', 'anyOf', 'allOf']) for (const s of schema[k] ?? []) nestedPaths(s, prefix, out, depth + 1)
  if (schema.items) nestedPaths(schema.items, `${prefix}[]`, out, depth + 1)
  for (const [k, v] of Object.entries<any>(schema.properties ?? {})) {
    out.push(`${prefix}.${k}`)
    nestedPaths(v, `${prefix}.${k}`, out, depth + 1)
  }
  return out
}

const annotatedOperationIds = (doc: any): string[] => Object.values<any>(doc.paths)
  .flatMap(item => Object.values<any>(item))
  .filter(op => op?.operationId && op['x-agent'])
  .map(op => op.operationId)
  .sort()

test.describe('agent surface of the root document', () => {
  test('loads without a lint error and matches its golden', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES, lint: 'error' })
    const names = toolSet.tools.map(t => t.name)
    assert.equal(new Set(names).size, names.length, 'no name twice')
    assert.deepEqual([...names].sort(), [...new Set(Object.values(expectedTools).flat())].sort())
    // Through JSON: the golden is a file, and an `enum: undefined` left by the generator is not.
    const snapshot = JSON.parse(JSON.stringify(toolSetSnapshot(toolSet)))
    if (process.env.UPDATE_GOLDEN) writeFileSync(goldenPath, JSON.stringify(snapshot, null, 2) + '\n')
    assert.deepEqual(snapshot, JSON.parse(readFileSync(goldenPath, 'utf8')))
  })

  for (const [scope, tools] of Object.entries(expectedTools)) {
    test(`${scope}: reaches its tools`, async () => {
      const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES, lint: 'error' })
      assert.deepEqual(toolsForScopes(toolSet, [scope]).tools.map(t => t.name).sort(), [...tools].sort())
    })
  }

  // Describing a dataset, an assistant listed `_geopoint` among its columns: the bare
  // `x-calculated: true` said nothing to it. The flag now carries a hint, rendered beside it.
  test('describe_dataset says a computed column is not part of the data', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES, lint: 'error' })
    const describe = toolSet.tools.find(t => t.name === 'datafair_describe_dataset')!
    const body = {
      id: 'd',
      title: 'D',
      schema: [
        { key: 'commune', type: 'string', title: 'Commune' },
        { key: '_geopoint', type: 'string', title: 'Coordonnée géographique', 'x-calculated': true }
      ]
    }
    const result = await describe.execute({ datasetId: 'd' }, { fetch: (async () => Response.json(body)) as typeof fetch })
    const lines = result.text.split('\n')
    const calculated = lines.filter(l => l.includes('x-calculated'))
    assert.equal(calculated.length, 1, result.text)
    assert.match(calculated[0], /computed by the platform, not part of the data/)
  })

  // On an application's configuration page, the assistant changed the draft and told the person it could not
  // see the result: the description sent it to a form_saveForm that page does not have.
  test('preview_application says to look at a changed draft before the person validates it', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES, lint: 'error' })
    const preview = toolSet.tools.find(t => t.name === 'datafair_preview_application')!
    assert.doesNotMatch(preview.description, /form_saveForm/)
    assert.match(preview.description, /draft: true/)
    assert.match(preview.description, /before asking the user to validate/)
  })

  test('an unscoped session reaches every tool', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES, lint: 'error' })
    assert.deepEqual(toolsForScopes(toolSet, undefined).tools.map(t => t.name), toolSet.tools.map(t => t.name))
  })

  test('a global tier scope reaches the tools of every family at its tier', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES, lint: 'error' })
    const names = (scopes: string[]) => toolsForScopes(toolSet, scopes).tools.map(t => t.name).sort()
    for (const tier of ['read', 'write', 'admin']) {
      assert.ok(names([`all:${tier}`]).length > 0, tier)
      assert.deepEqual(names([`all:${tier}`]), names([`datasets:${tier}`, `applications:${tier}`]), tier)
    }
  })

  test('the publish tools need the admin tier, though they share their operation with the update tools', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES, lint: 'error' })
    const names = (scopes: string[]) => toolsForScopes(toolSet, scopes).tools.map(t => t.name)
    assert.ok(names(['datasets:write']).includes('datafair_update_dataset'))
    assert.ok(!names(['datasets:write']).includes('datafair_publish_dataset'))
    assert.ok(names(['applications:write']).includes('datafair_update_application'))
    assert.ok(!names(['applications:write']).includes('datafair_publish_application'))
  })

  test('every tool has a title in French and in English, for the person who sees it called', async () => {
    // An MCP client shows the title where it shows the call: without one the agents chat chip read
    // « datafair_list_account_datasets » to a person a judged run had told nothing about tools.
    const doc = await platformDoc()
    for (const locale of ['fr', 'en']) {
      const toolSet = await load(doc, { fetch: skillFetch, files: FILES, locale })
      // the form tools carry theirs in annotations.title (openapi-mcp: "<form title> — <verb>")
      const title = (t: any) => t.title ?? t.annotations?.title
      const untitled = toolSet.tools.filter(t => !title(t)).map(t => t.name)
      assert.deepEqual(untitled, [], `untitled in ${locale}`)
      const titles = toolSet.tools.map(title)
      assert.equal(new Set(titles).size, titles.length, `two tools share a title in ${locale}`)
    }
    const fr = await load(doc, { fetch: skillFetch, files: FILES, locale: 'fr' })
    assert.equal(fr.tools.find(t => t.name === 'datafair_list_account_datasets')?.title, 'Lister les jeux de données du compte')
  })

  test('places every dataset PATCH body field in exactly one view', async () => {
    const { apiDocs, xAgent } = await generators()
    const body = apiDocs(PUBLIC_URL).paths['/datasets/{id}'].patch.requestBody.content['application/json'].schema
    const placed = [...xAgent.datasetPatchFields.write, ...xAgent.datasetPatchFields.manage]
    assert.equal(new Set(placed).size, placed.length, 'no field is in two views')
    assert.deepEqual([...placed].sort(), Object.keys(body.properties).sort(), 'a new PATCH field must be placed in write or manage')
  })

  test('places every application PATCH body field in exactly one view', async () => {
    const { apiDocs, xAgent } = await generators()
    const body = apiDocs(PUBLIC_URL).components.schemas.applicationPatch
    // form: written through the configuration form only, offered by no view of the PATCH
    const placed = [...xAgent.applicationPatchFields.write, ...xAgent.applicationPatchFields.manage, ...xAgent.applicationPatchFields.form]
    assert.equal(new Set(placed).size, placed.length, 'no field is in two views')
    assert.deepEqual([...placed].sort(), Object.keys(body.properties).sort(), 'a new PATCH field must be placed in write, manage or form')
  })

  test('fields that change who can access a resource are offered in manage only', async () => {
    const { xAgent } = await generators()
    for (const lists of [xAgent.datasetPatchFields, xAgent.applicationPatchFields]) {
      for (const field of ['partOf', 'publicationSites', 'publications']) {
        assert.ok(lists.manage.includes(field), `${field} in manage`)
        assert.ok(!lists.write.includes(field), `${field} not in write`)
      }
    }
  })

  test('the account listings are scoped to the active account', async () => {
    const urls: string[] = []
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(input instanceof Request ? input.url : String(input))
      return new Response(JSON.stringify({ count: 0, results: [] }), { headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const toolSet = await load(await platformDoc(), { fetch: fetchFn })
    urls.length = 0 // the workflow skill body read at load
    for (const name of ['datafair_list_account_datasets', 'datafair_list_account_applications']) {
      const result = await toolSet.tools.find(t => t.name === name)!.execute({})
      assert.ok(!result.isError, result.text)
    }
    assert.equal(urls.length, 2)
    for (const url of urls) assert.equal(new URL(url).searchParams.get('mine'), 'true', url)
  })

  test('grid dataset tools point to a listing tool of the grid for ids', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch })
    for (const tool of toolSet.tools.filter(t => t.inputSchema.properties?.datasetId)) {
      assert.match(tool.inputSchema.properties.datasetId.description, /list_account_datasets/, tool.name)
    }
  })

  test('tools replacing whole values say so, and the ACL replacement is destructive', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch })
    const tool = (name: string) => toolSet.tools.find(t => t.name === name)!
    for (const name of ['datafair_update_dataset', 'datafair_update_application']) {
      assert.match(tool(name).description, /replace the current value entirely/, name)
    }
    assert.equal(tool('datafair_set_dataset_permissions').annotations.destructiveHint, true)
  })

  // The field placement tests above are top-level only: a governance sub-field added later inside a
  // write field (rest.*, configuration.*) would ride along. Pinning every nested path turns it into
  // a diff a reviewer has to accept. Regenerate with UPDATE_GOLDEN=1 when the change is intended.
  test('pins the nested fields the write views offer', async () => {
    const { apiDocs, xAgent } = await generators()
    const doc = apiDocs(PUBLIC_URL)
    const bodies = {
      datasets: [doc.paths['/datasets/{id}'].patch.requestBody.content['application/json'].schema, xAgent.datasetPatchFields.write],
      applications: [doc.components.schemas.applicationPatch, xAgent.applicationPatchFields.write]
    } as const
    const pinned: Record<string, string[]> = {}
    for (const [resource, [body, fields]] of Object.entries(bodies)) {
      pinned[resource] = [...new Set(fields.flatMap((f: string) => nestedPaths(body.properties[f], f)))].sort()
    }
    const pinPath = path.resolve(import.meta.dirname, '../../fixtures/agent-patch-write-nested-fields.json')
    if (process.env.UPDATE_GOLDEN) writeFileSync(pinPath, JSON.stringify(pinned, null, 2) + '\n')
    assert.deepEqual(pinned, JSON.parse(readFileSync(pinPath, 'utf8')))
  })

  test('the delete tools say that the resources attached to the deleted one go with it', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch })
    for (const name of ['datafair_delete_dataset', 'datafair_delete_application']) {
      assert.match(toolSet.tools.find(t => t.name === name)!.description, /attached to it \(partOf\) are deleted too/, name)
    }
  })

  test('the configuration form asks not to change application key permissions unless asked', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch })
    const form = toolSet.skills.find(s => s.name === 'form')!
    assert.match(form.body!, /Do not change datasets\[\]\.applicationKeyPermissions unless explicitly asked/)
  })

  test('the workflow skill is offered with its linked body, to a read token too', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch })
    assert.deepEqual(toolSet.skills.map(s => s.name).sort(), ['datafair-applications', 'datafair-workflow', 'form'])
    for (const skill of toolSet.skills) assert.equal(skill.error, undefined, `${skill.name}: the linked body is read, so the golden pins its real digest`)
    assert.deepEqual(toolsForScopes(toolSet, ['datasets:read']).skills.map(s => s.name), ['datafair-workflow'])
  })

  test('the applications skill goes with the application tools, the form skill with the write tier', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES })
    const skills = (scopes: string[]) => toolsForScopes(toolSet, scopes).skills.map(s => s.name).sort()
    assert.deepEqual(skills(['applications:read']), ['datafair-applications', 'datafair-workflow'])
    assert.deepEqual(skills(['applications:write']), ['datafair-applications', 'datafair-workflow', 'form'])
  })

  test('the configuration of an application is written through the form, never through update_application', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES, lint: 'error' })
    const tool = (name: string) => toolSet.tools.find(t => t.name === name)!
    const update = tool('datafair_update_application')
    assert.ok(!JSON.stringify(update.inputSchema).includes('"configuration"'), 'no configuration field')
    for (const name of ['datafair_describe_application', 'datafair_update_application', 'datafair_create_application']) {
      assert.match(tool(name).description, /form "datafair_application_config"/, name)
    }
    assert.ok(tool('form_saveForm').inputSchema.properties.form.enum.includes('datafair_application_config'))
    // a change preview, on an approval card, names the application the form edits
    const doc: any = await platformDoc()
    const writeConfig: any = Object.values<any>(doc.paths).flatMap(item => Object.values<any>(item)).find(op => op?.operationId?.endsWith('writeConfig'))
    assert.deepEqual(writeConfig['x-agent'].editor.label, { operation: 'datafair_getApplication', field: '/title' })
    assert.ok(tool('form_saveForm').inputSchema.required.includes('id'))
    assert.match(tool('form_saveForm').inputSchema.properties.id.description, /list_account_applications/)
    // a read token gets describe_application but no form tool
    assert.match(tool('datafair_describe_application').description, /write scope/)
    const form = toolSet.skills.find(s => s.name === 'form')!
    assert.match(form.body!, /datasets read scope/)
    const create = tool('datafair_create_application')
    // at creation: no detach advice, never a fragment of a dataset (refused 400)
    assert.deepEqual(create.inputSchema.properties.partOf.properties.type.enum, ['application'])
    assert.ok(!/detach/i.test(create.inputSchema.properties.partOf.description), create.inputSchema.properties.partOf.description)
    // the base application by its id, never a url: an external address the person did not give stops the call reviewer
    assert.deepEqual(Object.keys(create.inputSchema.properties).filter(k => k !== 'response_format').sort(), ['baseApp', 'description', 'partOf', 'summary', 'title'])
    assert.deepEqual(create.inputSchema.required.sort(), ['baseApp', 'title'])
    assert.deepEqual(Object.keys(create.inputSchema.properties.baseApp.properties), ['id'])
    assert.match(create.inputSchema.properties.baseApp.properties.id.description, /datafair_list_base_applications/)
    const list = tool('datafair_list_base_applications')
    assert.ok(!/\burl\b/.test(list.description), list.description)
  })

  test('tool descriptions and skill bodies name tools by their platform names', async () => {
    // the platform document is where the tools come from: a text naming `search_data` sends the
    // agent to a tool that does not exist there
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES })
    const baseNames = toolSet.tools.filter(t => t.name.startsWith('datafair_')).map(t => t.name.replace(/^datafair_/, ''))
    const unprefixed = new RegExp(`(?<![A-Za-z0-9_])(${baseNames.join('|')})(?![A-Za-z0-9_])`, 'g')
    const texts = [
      ...toolSet.tools.map(t => ({ where: t.name, text: JSON.stringify({ description: t.description, inputSchema: t.inputSchema }) })),
      ...toolSet.skills.map(s => ({ where: `skill ${s.name}`, text: `${s.description}\n${s.body}` }))
    ]
    assert.ok(toolSet.skills.every(s => s.body), 'skill bodies are read')
    const found = texts.flatMap(({ where, text }) => [...text.matchAll(unprefixed)].map(m => `${where}: ${m[1]}`))
    assert.deepEqual(found, [])
  })

  test('the annotated surface does not depend on the session', async () => {
    const { apiDocs } = await generators()
    const anonymous = apiDocs(PUBLIC_URL)
    const admin = apiDocs(PUBLIC_URL, adminSession)
    assert.ok(annotatedOperationIds(admin).length > 0)
    assert.deepEqual(annotatedOperationIds(admin), annotatedOperationIds(anonymous))
    const [a, b] = await Promise.all([anonymous, admin].map(doc => load(doc, { lint: 'error' })))
    assert.deepEqual(toolSetSnapshot(a), toolSetSnapshot(b))
  })

  test('without a file store, the upload tools are not offered and the downloads are', async () => {
    const names = (await load(await platformDoc(), { fetch: skillFetch, lint: 'error' })).tools.map(t => t.name)
    for (const name of datasetFileWrites) assert.ok(!names.includes(name), `${name} would have no file argument`)
    for (const name of datasetFileReads) assert.ok(names.includes(name), name)
  })

  test('the upload tools take one required file URL, and replacing is destructive', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES, lint: 'error' })
    const tool = (name: string) => toolSet.tools.find(t => t.name === name)!
    const create = tool('datafair_create_dataset_from_file')
    assert.deepEqual(Object.keys(create.inputSchema.properties), ['file', 'title'])
    assert.deepEqual(create.inputSchema.required, ['file'])
    assert.ok(create.inputSchema.properties.file['x-mcp-file'])
    const replace = tool('datafair_replace_dataset_file')
    assert.deepEqual(Object.keys(replace.inputSchema.properties), ['datasetId', 'file', 'datasetTitle'])
    assert.deepEqual(replace.inputSchema.required, ['datasetId', 'file', 'datasetTitle'])
    assert.equal(replace.annotations.destructiveHint, true)
  })

  test('every write naming a dataset or an application by id carries its checked title, no read does', async () => {
    const toolSet = await load(await platformDoc(), { fetch: skillFetch, files: FILES, lint: 'error' })
    // the form tools' own checked fields (a list item, a suggestion) are json-layout's, not a resource title
    const checked = Object.fromEntries(toolSet.tools.filter(t => !t.name.startsWith('form_')).flatMap(t => Object.entries<any>(t.inputSchema.properties)
      .filter(([, property]) => property['x-checked'])
      .map(([name, property]) => [t.name, `${name} ← ${property['x-checked'].against} ${property['x-checked'].field}`])))
    assert.deepEqual(checked, {
      datafair_replace_dataset_file: 'datasetTitle ← datasetId /title',
      datafair_update_dataset: 'datasetTitle ← datasetId /title',
      datafair_publish_dataset: 'datasetTitle ← datasetId /title',
      datafair_delete_dataset: 'datasetTitle ← datasetId /title',
      datafair_set_dataset_permissions: 'datasetTitle ← datasetId /title',
      datafair_delete_line: 'datasetTitle ← datasetId /title',
      datafair_bulk_lines: 'datasetTitle ← datasetId /title',
      datafair_update_application: 'applicationTitle ← applicationId /title',
      datafair_publish_application: 'applicationTitle ← applicationId /title',
      datafair_delete_application: 'applicationTitle ← applicationId /title',
      datafair_set_application_permissions: 'applicationTitle ← applicationId /title'
    })
  })

  test('the download and export tools return a link without calling the API', async () => {
    const noFetch = (async () => { throw new Error('a file tool must not call the API') }) as typeof fetch
    const toolSet = await load(await platformDoc(), { fetch: noFetch, lint: 'error' })
    const tool = (name: string) => toolSet.tools.find(t => t.name === name)!
    const raw = await tool('datafair_download_dataset_file').execute({ datasetId: 'ds1' })
    assert.deepEqual(raw.resourceLink, { uri: `${PUBLIC_URL}/api/v1/datasets/ds1/raw`, name: 'ds1-raw' })
    const converted = await tool('datafair_download_dataset_converted_file').execute({ datasetId: 'ds1' })
    assert.equal(converted.resourceLink!.uri, `${PUBLIC_URL}/api/v1/datasets/ds1/convert`)
    const exported = await tool('datafair_export_data').execute({ datasetId: 'ds1', query: 'paris' })
    const url = new URL(exported.resourceLink!.uri)
    assert.equal(url.pathname, '/data-fair/api/v1/datasets/ds1/lines')
    assert.equal(url.searchParams.get('format'), 'csv')
    assert.equal(url.searchParams.get('q'), 'paris')
    assert.equal(url.searchParams.get('size'), '10000', 'one file holds up to the page size limit by default')
    assert.equal(exported.resourceLink!.name, 'ds1-lines.csv')
    assert.equal(exported.resourceLink!.mimeType, 'text/csv')
    assert.match(tool('datafair_export_data').description, /10,000 rows/)
  })

  test('the per-dataset document carries the same annotations, with real column keys', async () => {
    const { datasetAPIDocs } = await generators()
    const dataset: any = {
      id: 'communes',
      slug: 'communes',
      title: 'Communes',
      isRest: true,
      finalizedAt: '2026-01-01T00:00:00.000Z',
      schema: [
        { key: 'code', type: 'string' },
        { key: 'nom', type: 'string' },
        { key: 'population', type: 'integer' }
      ]
    }
    const doc = datasetAPIDocs(dataset, PUBLIC_URL).api
    assert.deepEqual(doc['x-agent'], {}, 'no cross-dataset workflow skill on a dataset document')
    const toolSet = await load(doc, { fetch: skillFetch, lint: 'error' })
    const search = toolSet.tools.find(t => t.name === 'search_data')
    assert.ok(search, 'search_data is generated from the per-dataset document')
    assert.deepEqual(search.inputSchema.properties.select.items.enum, ['code', 'nom', 'population'])
  })
})

/** the operations of a document by operationId, the platform's namespace prefix removed */
const operationsById = (doc: any): Record<string, any> => Object.fromEntries(Object.values<any>(doc.paths)
  .flatMap(item => Object.values<any>(item))
  .filter(op => op?.operationId)
  .map(op => [op.operationId.replace(/^datafair_/, ''), op]))

const formSchemaParams = { mimeType: 'application/schema+json', arrays: true, extension: true, platformFields: true }

/** the five annotations of the line edition surface, with the given namespace prefix on names and operation references */
const assertLineSurface = (ops: Record<string, any>, prefix: string) => {
  assert.equal(ops.readLine['x-agent'].name, `${prefix}read_line`)
  assert.equal(ops.deleteLine['x-agent'].name, `${prefix}delete_line`)
  assert.equal(ops.bulkLines['x-agent'].name, `${prefix}bulk_lines`)
  assert.equal(ops.postLine['x-agent'].name, `${prefix}create_line`)
  assert.deepEqual(ops.postLine['x-agent'].editor, { schemaOperation: `${prefix}readSchema`, schemaParams: formSchemaParams })
  assert.equal(ops.updateLine['x-agent'].name, `${prefix}edit_line`)
  assert.equal(ops.updateLine['x-agent'].editor.readOperation, `${prefix}readLine`)
  assert.deepEqual(ops.updateLine['x-agent'].editor.label, { operation: `${prefix}readLine`, field: '/_id' })
  assert.equal(ops.patchLine['x-agent'], undefined, 'the form covers one line, _action patch in bulk covers many')
  assert.equal(ops.deleteAllLines['x-agent'], undefined)
  for (const param of ['drop', 'async', 'sep', 'lock']) assert.deepEqual(ops.bulkLines['x-agent'].params[param], { exclude: true }, param)
}

test.describe('line edition surface', () => {
  test('the line operations carry the line edition surface', async () => {
    const doc = await platformDoc()
    const ops = operationsById(doc)
    assertLineSurface(ops, 'datafair_')
    // a change preview names the line by its _id: a string in the line read
    assert.equal(ops.readLine.responses[200].content['application/json'].schema.properties._id.type, 'string')

    const toolSet = await load(doc, { fetch: skillFetch, files: FILES, lint: 'error' })
    const tool = (name: string) => toolSet.tools.find(t => t.name === name)!
    const bulk = tool('datafair_bulk_lines')
    // not destructive: approval policies route on destructiveHint, and every creation would wait for a person
    assert.equal(bulk.annotations.destructiveHint, false)
    assert.equal(tool('datafair_delete_line').annotations.destructiveHint, true)
    assert.match(bulk.description, /default way to write lines, one or many/)
    assert.match(bulk.description, /1 000 lines/)
    assert.match(bulk.description, /datafair_replace_dataset_file/)
    // the column guide says what describe_dataset prints, and nothing of a view it does not have
    for (const note of ['required', 'pattern:', 'multi-valued', 'labels (restricted)', 'refers to dataset', 'read-only', 'Primary key:', 'Constraint:']) {
      assert.ok(bulk.description.includes(note), note)
    }
    assert.doesNotMatch(bulk.description, /response_format|detailed/)
    // the merged document's line schema is a sample dataset's: its columns must not reach the tool
    const bulkSchema = JSON.stringify(bulk.inputSchema)
    for (const sampleColumn of ['siret', 'category']) assert.ok(!bulkSchema.includes(`"${sampleColumn}"`), sampleColumn)
    assert.deepEqual(Object.keys(bulk.inputSchema.properties).sort(), ['body', 'datasetId', 'datasetTitle'])
    assert.ok(!/drop|async|lock/.test(Object.keys(bulk.inputSchema.properties).join(',')))
    // the forms: in the platform's form group, said when to use
    assert.deepEqual([...tool('form_saveForm').inputSchema.properties.form.enum].sort(), ['datafair_application_config', 'datafair_create_line', 'datafair_edit_line'])
    for (const operationId of ['postLine', 'updateLine']) {
      assert.match(ops[operationId]['x-agent'].description, /when datafair_describe_dataset recommends the forms/, operationId)
    }
    const formSkill = toolSet.skills.find(s => s.name === 'form')!
    for (const form of ['datafair_create_line', 'datafair_edit_line']) assert.ok(formSkill.body!.includes(form), form)
    // no plain tool writing one line, no patch tool
    for (const name of ['datafair_write_line', 'datafair_patch_line']) assert.ok(!tool(name), name)
  })

  test('the own/ line operations stay without annotation', async () => {
    const ops = operationsById(await platformDoc())
    const own = Object.entries(ops).filter(([id]) => /Own/.test(id))
    assert.ok(own.length >= 5, own.map(([id]) => id).join(', '))
    for (const [id, op] of own) assert.equal(op['x-agent'], undefined, id)
  })

  test('a dataset\'s own document carries the same line annotations', async () => {
    const privateDocs = (await import('../../../api/contract/dataset-private-api-docs.ts')).default
    const dataset: any = {
      id: 'lieux',
      slug: 'lieux',
      title: 'Lieux',
      isRest: true,
      rest: { lineOwnership: true },
      finalizedAt: '2026-01-01T00:00:00.000Z',
      schema: [
        { key: 'nom', type: 'string', 'x-required': true },
        { key: 'commune', type: 'string' },
        { key: '_updatedAt', type: 'string', format: 'date-time', 'x-calculated': true },
        { key: '_id', type: 'string', format: 'uri-reference', 'x-calculated': true }
      ]
    }
    const doc = privateDocs(dataset, PUBLIC_URL, adminSession)
    const ops = operationsById(doc)
    assertLineSurface(ops, '')
    for (const [id, op] of Object.entries(ops).filter(([id]) => /Own/.test(id))) assert.equal(op['x-agent'], undefined, id)
    const toolSet = await load(doc, { fetch: skillFetch, lint: 'error' })
    const names = toolSet.tools.map(t => t.name)
    for (const name of ['read_line', 'delete_line', 'bulk_lines']) assert.ok(names.includes(name), name)
    // the dataset's own columns: a real body on its own document
    assert.match(JSON.stringify(toolSet.tools.find(t => t.name === 'bulk_lines')!.inputSchema), /"commune"/)
  })

  test('the line form schema declares the platform fields read-only', async () => {
    const { jsonSchemaAnswer, filterSchema } = await import('../../../api/src/datasets/utils/data-schema.ts')
    const { operations } = await import('../../../api/contract/x-agent.ts')
    const dataset: any = {
      id: 'lieux',
      isRest: true,
      extensions: [
        { active: true, type: 'remoteService', remoteService: 'geocoder-koumoul', action: 'postCoords', propertyPrefix: '_coords' },
        { active: false, type: 'remoteService', remoteService: 'sirene', action: 'findEtab', propertyPrefix: '_sirene' }
      ],
      schema: [
        { key: 'nom', type: 'string', 'x-required': true },
        { key: 'adresse', type: 'string' },
        { key: '_coords.lat', type: 'number', 'x-extension': 'geocoder-koumoul/postCoords' },
        { key: '_coords.error', type: 'string', 'x-extension': 'geocoder-koumoul/postCoords' },
        { key: '_updatedAt', type: 'string', format: 'date-time', 'x-calculated': true },
        { key: '_id', type: 'string', format: 'uri-reference', 'x-calculated': true },
        { key: '_i', type: 'integer', 'x-calculated': true },
        { key: '_rand', type: 'integer', 'x-calculated': true }
      ]
    }
    // the query the forms send, from their annotation
    const query = Object.fromEntries(Object.entries(operations.createLine.editor.schemaParams).map(([k, v]) => [k, String(v)]))
    const answer = jsonSchemaAnswer(dataset, filterSchema(structuredClone(dataset.schema), query), query, PUBLIC_URL)
    for (const key of ['_id', '_updatedAt', '_i', '_coords']) {
      assert.equal(answer.properties[key]?.readOnly, true, key)
    }
    assert.equal(answer.properties._coords.type, 'object')
    assert.equal(answer.properties._sirene, undefined, 'an inactive extension stores nothing')
    assert.equal(answer.properties.nom.readOnly, undefined)
    assert.deepEqual(answer.required, ['nom'])
    // the UI's line forms send the same query without platformFields: their schema is unchanged
    const { platformFields, ...uiQuery } = query
    assert.equal(platformFields, 'true')
    assert.deepEqual(Object.keys(jsonSchemaAnswer(dataset, filterSchema(structuredClone(dataset.schema), uiQuery), uiQuery, PUBLIC_URL).properties), ['nom', 'adresse', '_coords.lat', '_coords.error'])
    // only an editable dataset stores these fields
    const file = { ...dataset, isRest: false }
    assert.equal(jsonSchemaAnswer(file, filterSchema(structuredClone(dataset.schema), query), query, PUBLIC_URL).properties._id, undefined)
  })
})

/**
 * The line edition surface driven the way an autonomous agent drives it: openapi-mcp loads the platform
 * document, the tools a token with the datasets read and write scopes is offered, and every call carries
 * the user's session cookie and an identity, as data-fair/mcp forwards them.
 *
 * A register with the rules a line write checks (required columns, a pattern, restricted labels, a
 * multi-valued column, a required date, unique and dateCoherence constraints) and a master-data column
 * whose accepted values come from a small referential; a second dataset with a primary key.
 */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { load, toolsForScopes, type Tool } from '@data-fair/openapi-mcp'
import { anonymousAx, axiosAuth, baseURL, clean, checkPendingTasks } from '../../support/axios.ts'
import { waitForFinalize, restCollectionCount, restCollectionFindOne } from '../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')
const ctx = { headers: { cookie: testUser1.cookieJar.getCookieStringSync(baseURL) }, identity: 'test_datafair_user1' }

let tools: Tool[] = []
const tool = (name: string) => {
  const found = tools.find(t => t.name === name)
  assert.ok(found, `${name} is generated`)
  return found
}
/** the tools called by the current test, in order */
let called: string[] = []
const call = (name: string, args: Record<string, unknown>) => {
  called.push(name)
  return tool(name).execute(args, ctx)
}
const preview = async (name: string, args: Record<string, unknown>) => {
  const result = await call('preview_change', { tool: name, arguments: args })
  assert.ok(!result.isError, result.text)
  return result.structuredContent as any
}

const labels = (values: string[]) => Object.fromEntries(values.map(v => [v, v]))
const codeInsee = { key: 'code_insee', type: 'string', title: 'Code INSEE' }
const nomCommune = { key: 'nom', type: 'string', title: 'Nom' }

const lieu1 = { _id: 'lieu-1', nom: 'Gymnase de la Bourgonnière', commune: '44162', telephone: '02 40 63 21 18', type_lieu: 'gymnase', activites: 'basket', date_ouverture: '2019-09-02' }
const lieu2 = { _id: 'lieu-2', nom: 'Piscine Petite Amazonie', commune: '44109', type_lieu: 'piscine', activites: 'yoga, judo', date_ouverture: '2018-01-08' }

/** the referential of communes, and the register whose `commune` takes its values from it */
const setupRegister = async () => {
  const ref = (await testUser1.post('/api/v1/datasets', {
    isRest: true,
    title: 'Communes',
    schema: [codeInsee, nomCommune],
    masterData: { singleSearchs: [{ id: 'commune', title: 'Recherche de commune', output: codeInsee, label: nomCommune }] }
  })).data
  await testUser1.post(`/api/v1/datasets/${ref.id}/_bulk_lines`, [
    { _id: '44109', code_insee: '44109', nom: 'Nantes' },
    { _id: '44162', code_insee: '44162', nom: 'Saint-Herblain' },
    { _id: '44143', code_insee: '44143', nom: 'Rezé' }
  ])
  await waitForFinalize(testUser1, ref.id)
  const remoteService = `dataset:${ref.id}`
  const action = 'masterData_singleSearch_commune'
  const created = (await testUser1.post('/api/v1/datasets', {
    isRest: true,
    title: 'Lieux',
    schema: [
      { key: 'nom', type: 'string', title: 'Nom du lieu', 'x-required': true },
      {
        key: 'commune',
        type: 'string',
        title: 'Commune',
        'x-required': true,
        'x-master': { id: `${remoteService}--${action}`, title: 'Recherche de commune', remoteService, action },
        'x-fromUrl': `${baseURL}/api/v1/datasets/${ref.id}/master-data/single-searchs/commune?q={q}`,
        'x-itemKey': 'output',
        'x-itemTitle': 'label',
        'x-itemsProp': 'results'
      },
      { key: 'telephone', type: 'string', title: 'Téléphone', pattern: '^0[1-9]( \\d{2}){4}$' },
      { key: 'type_lieu', type: 'string', title: 'Type de lieu', 'x-labels': labels(['gymnase', 'piscine', 'stade']), 'x-labelsRestricted': true },
      { key: 'activites', type: 'string', title: 'Activités', separator: ', ', 'x-labels': labels(['football', 'basket', 'judo', 'yoga']), 'x-labelsRestricted': true },
      { key: 'date_ouverture', type: 'string', format: 'date', title: 'Date d\'ouverture', 'x-refersTo': 'https://schema.org/startDate', 'x-required': true },
      { key: 'date_fermeture', type: 'string', format: 'date', title: 'Date de fermeture', 'x-refersTo': 'https://schema.org/endDate' }
    ],
    constraints: [{ type: 'unique', properties: ['nom', 'commune'] }, { type: 'dateCoherence' }]
  })).data
  await waitForFinalize(testUser1, created.id)
  await testUser1.post(`/api/v1/datasets/${created.id}/_bulk_lines`, [lieu1, lieu2])
  await waitForFinalize(testUser1, created.id)
  return (await testUser1.get(`/api/v1/datasets/${created.id}`)).data
}

const storedLine = (datasetId: string, filter: Record<string, unknown>) =>
  restCollectionFindOne(datasetId, filter, { _id: 1, nom: 1, commune: 1, telephone: 1, type_lieu: 1, activites: 1, date_ouverture: 1, date_fermeture: 1, code: 1, libelle: 1 })

test.describe('line edition through the MCP tools', () => {
  test.beforeAll(async () => {
    const doc = (await anonymousAx.get('/api/v1/platform/api-docs.json')).data
    const warn = console.warn
    console.warn = () => {} // refs simple-directory's schemas make to $ids the document does not embed
    try {
      tools = toolsForScopes(await load(doc, { structuredContent: true }), ['datasets:read', 'datasets:write']).tools
    } finally {
      console.warn = warn
    }
  })
  test.beforeEach(async () => {
    await clean()
    called = []
  })
  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('create_line: a line set and saved in one call is stored', async () => {
    const register = await setupRegister()
    const form = { form: 'datafair_create_line', id: register.id }
    // the master column's value is one the form listed, as the form skill asks
    const suggestions = await call('form_getFieldSuggestions', { ...form, path: '/commune', query: 'Rezé' })
    assert.match(suggestions.text, /44143/)
    const args = { ...form, data: { nom: 'Salle Jean Jaurès', commune: '44143', type_lieu: 'gymnase', activites: ['judo', 'yoga'], date_ouverture: '2020-09-07' }, save: true }
    const previewed = await preview('form_setData', args)
    assert.equal(previewed.target.creates, true, 'the preview of a create is a creation')
    const saved = await call('form_setData', args)
    assert.ok(!saved.isError, saved.text)
    const stored = await storedLine(register.id, { nom: 'Salle Jean Jaurès' })
    assert.deepEqual(stored, { _id: stored?._id, nom: 'Salle Jean Jaurès', commune: '44143', type_lieu: 'gymnase', activites: ['judo', 'yoga'], date_ouverture: '2020-09-07' })
    assert.equal(await restCollectionCount(register.id), 3)
  })

  test('create_line: a save breaking the unique constraint is an error naming the rule', async () => {
    const register = await setupRegister()
    const form = { form: 'datafair_create_line', id: register.id }
    await call('form_getFieldSuggestions', { ...form, path: '/commune', query: 'Saint' })
    const { _id, ...duplicate } = lieu1
    const refused = await call('form_setData', { ...form, data: { ...duplicate, activites: ['basket'], telephone: '02 40 00 00 00' }, save: true })
    assert.equal(refused.isError, true, refused.text)
    assert.match(refused.text, /Doublon détecté : le couple \(Nom du lieu \+ Commune\) doit être unique/)
    assert.equal(await restCollectionCount(register.id), 2)
  })

  test('create_line: the master column suggests the referential\'s keys, a suggested key saves, one outside them is refused', async () => {
    const register = await setupRegister()
    const form = { form: 'datafair_create_line', id: register.id }
    const all = await call('form_getFieldSuggestions', { ...form, path: '/commune' })
    assert.ok(!all.isError, all.text)
    for (const key of ['44109', '44162', '44143']) assert.match(all.text, new RegExp(key))
    const saint = await call('form_getFieldSuggestions', { ...form, path: '/commune', query: 'Saint' })
    assert.match(saint.text, /44162/)
    assert.match(saint.text, /Saint-Herblain/)
    assert.doesNotMatch(saint.text, /44109/)

    // a key the suggestions listed, set by value
    let saved = await call('form_setData', { ...form, data: { nom: 'Halle de la Brosse', commune: '44162', telephone: '02 40 11 22 33', date_ouverture: '2021-01-04' }, save: true })
    assert.ok(!saved.isError, saved.text)
    assert.equal((await storedLine(register.id, { nom: 'Halle de la Brosse' })).commune, '44162')

    // the suggestions offered before the first save still count after it, in the emptied form,
    // whose preview is a creation holding nothing of the first record
    const second = { ...form, data: { nom: 'Stade Marcel Saupin', commune: '44109', date_ouverture: '2015-08-24' }, save: true }
    const previewed = await preview('form_setData', second)
    assert.equal(previewed.target.creates, true)
    assert.deepEqual(previewed.changes.map((c: any) => c.path).sort(), ['/commune', '/date_ouverture', '/nom'], JSON.stringify(previewed.changes))
    for (const change of previewed.changes) assert.equal(change.before, undefined, JSON.stringify(change))
    saved = await call('form_setData', second)
    assert.ok(!saved.isError, saved.text)
    assert.equal((await storedLine(register.id, { nom: 'Stade Marcel Saupin' })).commune, '44109')

    // a value outside the suggestions: the save is an error, nothing is stored
    const refused = await call('form_setData', { ...form, data: { nom: 'Ailleurs', commune: '99999', date_ouverture: '2015-08-24' }, save: true })
    assert.equal(refused.isError, true, refused.text)
    assert.match(refused.text, /not saved: \/commune value "99999" was not picked from the field's suggestions/)
    assert.equal(await storedLine(register.id, { nom: 'Ailleurs' }), null)
    assert.equal(await restCollectionCount(register.id), 4)
  })

  test('create_line: a listed master value set through form_setFieldValue saves', async () => {
    // the line form has no array of master values (multi-valued columns take labels), so form_editArray has no such case
    const register = await setupRegister()
    const form = { form: 'datafair_create_line', id: register.id }
    const listed = await call('form_getFieldSuggestions', { ...form, path: '/commune', query: 'Rezé' })
    assert.match(listed.text, /44143/)
    const set = await call('form_setFieldValue', { ...form, path: '/commune', value: '44143' })
    assert.ok(!set.isError, set.text)
    const rest = await call('form_setData', { ...form, data: { nom: 'Dojo de Rezé', date_ouverture: '2012-09-01' } })
    assert.ok(!rest.isError, rest.text)
    const saved = await call('form_saveForm', form)
    assert.ok(!saved.isError, saved.text)
    assert.equal((await storedLine(register.id, { nom: 'Dojo de Rezé' })).commune, '44143')
  })

  test('create_line: a referential key never listed by the suggestions is held, its save is an error', async () => {
    const register = await setupRegister()
    const form = { form: 'datafair_create_line', id: register.id }
    // 44143 is a line of the referential, but this session listed only "Saint" communes
    const listed = await call('form_getFieldSuggestions', { ...form, path: '/commune', query: 'Saint' })
    assert.doesNotMatch(listed.text, /44143/)
    const refused = await call('form_setData', { ...form, data: { nom: 'Dojo de Rezé', commune: '44143', date_ouverture: '2012-09-01' }, save: true })
    assert.equal(refused.isError, true, refused.text)
    assert.match(refused.text, /not saved: \/commune value "44143" was not picked from the field's suggestions/)
    assert.match(refused.text, /\/commune: "44143" was not among the suggestions listed for this field/)
    assert.equal(await storedLine(register.id, { nom: 'Dojo de Rezé' }), null)
    assert.equal(await restCollectionCount(register.id), 2)
  })

  test('edit_line: an untouched line previews as no change, and its save succeeds without a change', async () => {
    const register = await setupRegister()
    const form = { form: 'datafair_edit_line', id: register.id, lineId: 'lieu-1' }
    const before = await restCollectionFindOne(register.id, { _id: 'lieu-1' })
    const previewed = await preview('form_saveForm', form)
    assert.equal(previewed.target.label, 'lieu-1', 'the preview names the line')
    assert.equal(previewed.summary.noChange, true, JSON.stringify(previewed.changes))
    assert.equal(previewed.summary.fields.removed, 0, JSON.stringify(previewed.changes))
    const saved = await call('form_saveForm', form)
    assert.ok(!saved.isError, saved.text)
    assert.deepEqual(await restCollectionFindOne(register.id, { _id: 'lieu-1' }), before, 'nothing was written')
    // the master column's loaded value (44162) holds no save: no suggestions were listed
    assert.ok(!called.includes('form_getFieldSuggestions'), called.join(', '))
  })

  test('edit_line: one field changed, only that field changes', async () => {
    const register = await setupRegister()
    const form = { form: 'datafair_edit_line', id: register.id, lineId: 'lieu-1' }
    const before = await storedLine(register.id, { _id: 'lieu-1' })
    const set = await call('form_setFieldValue', { ...form, path: '/telephone', value: '02 40 00 00 00' })
    assert.ok(!set.isError, set.text)
    const previewed = await preview('form_saveForm', form)
    assert.deepEqual(previewed.summary.fields, { changed: 1, added: 0, removed: 0 }, JSON.stringify(previewed.changes))
    assert.deepEqual(previewed.changes.map((c: any) => c.path), ['/telephone'])
    const saved = await call('form_saveForm', form)
    assert.ok(!saved.isError, saved.text)
    assert.deepEqual(await storedLine(register.id, { _id: 'lieu-1' }), { ...before, telephone: '02 40 00 00 00' })
    const read = await call('datafair_read_line', { datasetId: register.id, lineId: 'lieu-1' })
    assert.ok(!read.isError, read.text)
    assert.equal((read.structuredContent as any).telephone, '02 40 00 00 00')
  })

  test('bulk_lines: a line refused by the pattern is not written, the others are', async () => {
    const register = await setupRegister()
    const result = await call('datafair_bulk_lines', {
      datasetId: register.id,
      datasetTitle: register.title,
      body: [
        { nom: 'Gymnase Léo Lagrange', commune: '44109', date_ouverture: '2010-09-01' },
        { nom: 'Salle des Sports', commune: '44143', telephone: '1234', date_ouverture: '2011-09-01' },
        { nom: 'Dojo de Rezé', commune: '44143', date_ouverture: '2012-09-01' }
      ]
    })
    assert.ok(!result.isError, result.text)
    const answer = result.structuredContent as any
    assert.equal(answer.nbOk, 2)
    assert.equal(answer.nbErrors, 1)
    assert.equal(answer.errors[0].line, 1)
    assert.match(answer.errors[0].error, /^\/telephone doit correspondre au format "\^0\[1-9\]\( \\d\{2\}\)\{4\}\$"/)
    assert.equal(await storedLine(register.id, { nom: 'Salle des Sports' }), null)
    assert.equal(await restCollectionCount(register.id), 4)
  })

  test('bulk_lines: a multi-valued column sent as an array or as a joined string is stored as the same list', async () => {
    const register = await setupRegister()
    const result = await call('datafair_bulk_lines', {
      datasetId: register.id,
      datasetTitle: register.title,
      body: [
        { _id: 'as-array', nom: 'Complexe A', commune: '44109', activites: ['basket', 'judo'], date_ouverture: '2010-09-01' },
        { _id: 'as-string', nom: 'Complexe B', commune: '44109', activites: 'basket, judo', date_ouverture: '2010-09-01' }
      ]
    })
    assert.ok(!result.isError, result.text)
    assert.equal((result.structuredContent as any).nbOk, 2, result.text)
    const asArray = await storedLine(register.id, { _id: 'as-array' })
    const asString = await storedLine(register.id, { _id: 'as-string' })
    assert.deepEqual(asArray.activites, ['basket', 'judo'])
    assert.deepEqual(asString.activites, asArray.activites)
    for (const lineId of ['as-array', 'as-string']) {
      const read = await call('datafair_read_line', { datasetId: register.id, lineId })
      assert.ok(!read.isError, read.text)
      assert.deepEqual((read.structuredContent as any).activites, ['basket', 'judo'], 'read back as a list')
    }
  })

  test('edit_line on a dataset with a primary key: a save changing a key column is refused, the line stays', async () => {
    const created = (await testUser1.post('/api/v1/datasets', {
      isRest: true,
      title: 'Codes',
      primaryKey: ['code'],
      schema: [{ key: 'code', type: 'string', title: 'Code' }, { key: 'libelle', type: 'string', title: 'Libellé' }]
    })).data
    await waitForFinalize(testUser1, created.id)
    await testUser1.post(`/api/v1/datasets/${created.id}/_bulk_lines`, [{ code: 'A', libelle: 'Premier' }, { code: 'B', libelle: 'Second' }])
    await waitForFinalize(testUser1, created.id)
    const lineA = await storedLine(created.id, { code: 'A' })
    const form = { form: 'datafair_edit_line', id: created.id, lineId: lineA._id }
    const set = await call('form_setFieldValue', { ...form, path: '/code', value: 'C' })
    assert.ok(!set.isError, set.text)
    // the line ID is derived from the key: a line whose key changed would be another line
    const refused = await call('form_saveForm', form)
    assert.equal(refused.isError, true, refused.text)
    assert.match(refused.text, /400 identifiant de ligne incompatible avec la clé primaire/)
    assert.equal(await restCollectionCount(created.id), 2)
    assert.deepEqual(await storedLine(created.id, { _id: lineA._id }), lineA)
    assert.equal(await storedLine(created.id, { code: 'C' }), null)
  })

  test('delete_line: the line is gone', async () => {
    const register = await setupRegister()
    const deleted = await call('datafair_delete_line', { datasetId: register.id, datasetTitle: register.title, lineId: 'lieu-2' })
    assert.ok(!deleted.isError, deleted.text)
    assert.equal(await storedLine(register.id, { _id: 'lieu-2' }), null)
    assert.equal(await restCollectionCount(register.id), 1)
    const read = await call('datafair_read_line', { datasetId: register.id, lineId: 'lieu-2' })
    assert.equal(read.isError, true, read.text)
  })
})

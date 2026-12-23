/**
 * The pieces of the API's agent text (api/src/datasets/utils/agent-text.ts) that need no request.
 */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'

process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')

test.describe('agent text of the data queries (unit)', () => {
  test('a next URL without after gives no next page line, and no blank line in its place', async () => {
    const { nextPageLine } = await import('../../../api/src/datasets/utils/agent-text.ts')
    const { formatSearchData } = await import('../../../api/src/datasets/utils/agent-text-formatters.ts')
    assert.equal(nextPageLine('https://example.test/api/v1/datasets/d/lines?page=2'), '')
    const { text } = formatSearchData({ total: 3, results: [{ a: 1 }], next: 'https://example.test/api/v1/datasets/d/lines?page=2' }, { datasetId: 'd', filters: { a_eq: '1' } }, { nextPage: nextPageLine })
    assert.ok(!text.includes('\n\n\n'), JSON.stringify(text))
    assert.ok(text.includes('Filter query: a_eq=1'), text)
  })

  test('search_data without rows leaves no blank lines in their place', async () => {
    const { formatSearchData } = await import('../../../api/src/datasets/utils/agent-text-formatters.ts')
    const { text } = formatSearchData({ total: 0, results: [] }, { datasetId: 'd', filters: { a_eq: '1' } })
    assert.equal(text, '**0** rows found (showing 0, page 1)\n\nFilter query: a_eq=1')
  })

  test('search_data writes its rows as CSV: quoted when needed, booleans as words, empty for null', async () => {
    const { formatSearchData } = await import('../../../api/src/datasets/utils/agent-text-formatters.ts')
    const results = [
      { name: 'a, b', quote: 'say "hi"', multi: 'line 1\nline 2', ok: true, nb: 0, none: null },
      { name: 'c', quote: '', multi: 'x', ok: false, nb: 1.5 }
    ]
    const { text } = formatSearchData({ total: 2, results }, { datasetId: 'd' })
    assert.ok(text.includes([
      'name,quote,multi,ok,nb,none',
      '"a, b","say ""hi""","line 1\nline 2",true,0,',
      'c,,x,false,1.5,'
    ].join('\n')), JSON.stringify(text))
  })

  test('search_data keeps a column the first row lacks', async () => {
    const { formatSearchData } = await import('../../../api/src/datasets/utils/agent-text-formatters.ts')
    const { text } = formatSearchData({ total: 2, results: [{ _id: 'a', nom: 'X' }, { _id: 'b', nom: 'Y', telephone: '02 40 99 88 77' }] }, { datasetId: 'd' })
    assert.ok(text.includes('_id,nom,telephone\n'), text)
    assert.ok(text.includes('b,Y,02 40 99 88 77'), text)
  })

  test('search_data keeps a selected column absent from every row', async () => {
    const { formatSearchData } = await import('../../../api/src/datasets/utils/agent-text-formatters.ts')
    const { text } = formatSearchData({ total: 1, results: [{ nom: 'X' }] }, { datasetId: 'd', select: 'nom,telephone' })
    assert.ok(text.includes('\n\nnom,telephone\nX,\n'), text)
  })

  test('describe_dataset gives an editable dataset\'s editPage as a link for the person, without navigation nor page tools', async () => {
    // the API's agent text is read by MCP clients: they cannot navigate and never get the page's tools
    const { formatDescribeDataset } = await import('../../../api/src/datasets/utils/agent-text-formatters.ts')
    const rest = { id: 'demandes', title: 'Demandes de subvention', isRest: true, status: 'finalized', count: 2 }
    const editPage = 'https://other.example.org/data-fair/dataset/demandes/edit-data'
    const { text } = formatDescribeDataset({ ...rest, editPage }, { datasetLink: () => 'https://example.org/data-fair/dataset/demandes' })
    assert.ok(text.includes(`data-entry page: ${editPage} (give this link to the person)`), text)
    assert.ok(!/navigate/i.test(text), text)
    assert.ok(!/your tools/i.test(text), text)
  })

  test('describe_dataset cuts long column descriptions and keeps each column on one table row', async () => {
    // a 115-column dataset documented column by column gave a 60 KB schema table, most of it descriptions
    const { formatDescribeDataset } = await import('../../../api/src/datasets/utils/agent-text-formatters.ts')
    const description = 'Code de la catégorie | juridique.\n\n' + 'Nomenclature des catégories juridiques retenue dans la gestion du répertoire Sirene. '.repeat(10)
    const schema = [{ key: 'cat', type: 'string', title: 'Catégorie', description }]
    const { text } = formatDescribeDataset({ id: 'd', title: 'D', status: 'finalized', schema })
    const row = text.split('\n').find(line => line.startsWith('| `cat`'))
    assert.ok(row, text)
    assert.ok(row.includes('Code de la catégorie \\| juridique. Nomenclature'), row)
    assert.ok(row.length < 300, row)
    assert.ok(row.includes('…'), row)
  })

  test('describe_dataset says nothing of editing without an editPage (the caller cannot write)', async () => {
    // the API sets editPage only for a caller who may write the rows, on the back-office host
    const { formatDescribeDataset } = await import('../../../api/src/datasets/utils/agent-text-formatters.ts')
    const { text } = formatDescribeDataset({ id: 'demandes', title: 'Demandes', isRest: true, status: 'finalized' }, { datasetLink: () => 'https://example.org/data-fair/dataset/demandes' })
    assert.ok(!/edit-data/.test(text), text)
    assert.ok(!/editable/i.test(text), text)
  })

  // read granted to anonymous visitors without list ([{ classes: ['read'] }]) is visibility
  // "protected": an agent told a person to open such a dataset to the public, which it already was
  test('describe_dataset tells a dataset anyone can read from a protected one', async () => {
    const { formatDescribeDataset } = await import('../../../api/src/datasets/utils/agent-text-formatters.ts')
    const visibilityLine = (dataset: any) => formatDescribeDataset({ id: 'd', title: 'D', status: 'finalized', ...dataset }).text.split('\n').find(l => l.includes('**Visibility:**'))!
    const readable = visibilityLine({ visibility: 'protected', public: true })
    assert.match(readable, /readable by anyone/, readable)
    assert.match(readable, /not listed/, readable)
    assert.ok(!/protected/.test(readable), readable)
    const shared = visibilityLine({ visibility: 'protected', public: false })
    assert.match(shared, /protected/, shared)
    assert.match(shared, /not by anonymous visitors/, shared)
    assert.match(visibilityLine({ visibility: 'public', public: true }), /public/)
    assert.match(visibilityLine({ visibility: 'private', public: false }), /private/)
  })

  test('x-agent: describe_dataset reads the agent text, no query tool fixes hint=true', async () => {
    const { operations } = await import('../../../api/contract/x-agent.ts')
    const readDescription = operations.readDescription as any
    assert.equal(readDescription.fixed?.agent_text, 'true')
    assert.equal(readDescription.response?.text, '/agentText')
    for (const op of [(operations.readLines as any[])[0], operations.getValuesAgg, operations.getMetricAgg] as any[]) {
      assert.equal(op.fixed?.hint, undefined, op.name)
    }
    assert.ok(/^[\x20-\x7e]+$/.test((operations.readLines as any[])[0].params.after.description), 'after is described in English')
  })

  test('x-agent: describe_application is concise, without the base application\'s form rules', async () => {
    const { operations } = await import('../../../api/contract/x-agent.ts')
    assert.deepEqual((operations.getApplication as any).response.concise, ['id', 'slug', 'title', 'summary', 'url', 'page', 'exposedUrl', 'baseApp', 'status', 'errorMessage', 'partOf'])
    const apiDocs = (await import('../../../api/contract/api-docs.ts')).default
    const baseApp = apiDocs('https://example.test/data-fair').components.schemas.application.properties.baseApp
    assert.equal(baseApp.properties.datasetsFilters['x-agent'].exclude, true)
  })
})

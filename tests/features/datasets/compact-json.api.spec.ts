import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks, config } from '../../support/axios.ts'
import { waitForFinalize } from '../../support/workers.ts'

// format=compact-json on /lines: one JSON document, lines 1 and 2 open the envelope, one array row per line,
// a last line closes it. The values are those of format=json for the same request, placed by column.

const testUser1 = await axiosAuth('test_datafair_user1@test.com')

const N = 2500
const id = 'compactlines'

const pad = (i: number) => String(i).padStart(5, '0')
const rows = Array.from({ length: N }, (_, i) => ({
  _id: pad(i),
  str: i % 7 === 0 ? `has,comma "${i}"\nand a line break` : `label ${i}`,
  grp: 'g' + (i % 10),
  n: i
}))

// the row objects of a compact-json document, absent (null) values left out like format=json does
const toObjects = (doc: any) => doc.rows.map((r: any[]) => {
  assert.equal(r.length, doc.columns.length)
  return withoutNulls(Object.fromEntries(doc.columns.map((k: string, i: number) => [k, r[i]])))
})
const withoutNulls = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null))

// the line structure of the spec: line 1 ends with "columns":, line 2 carries the column names and ends
// with "rows":[, a row per line, the last line closes
const checkLines = (body: string, rowCount: number) => {
  const lines = body.split('\n')
  assert.equal(lines.length, rowCount + 3)
  assert.ok(lines[0] === '{"columns":' || /^\{"total":\d+,"columns":$/.test(lines[0]), lines[0])
  assert.ok(lines[1].startsWith('["') && lines[1].endsWith('],"rows":['), lines[1])
  for (let i = 2; i < rowCount + 2; i++) {
    assert.ok(lines[i].startsWith('['))
    assert.equal(lines[i].endsWith(','), i < rowCount + 1)
  }
  assert.ok(lines.at(-1)!.startsWith(']') && lines.at(-1)!.endsWith('}'))
  const first = JSON.parse(lines[0] + lines[1] + ']}')
  const last = JSON.parse('{"rows":[' + lines.at(-1))
  for (const key of Object.keys(first)) if (key !== 'rows') assert.ok(!(key in last), `${key} on both lines`)
}

const getCompact = async (url: string) => {
  const res = await testUser1.get(url, { responseType: 'text' })
  const doc = JSON.parse(res.data)
  checkLines(res.data, doc.rows.length)
  return { res, doc }
}

test.describe('format=compact-json on /lines', () => {
  test.beforeAll(async () => {
    await clean()
    await testUser1.post('/api/v1/limits/user/test_datafair_user1',
      { store_bytes: { limit: 10000000, consumption: 0 }, lastUpdate: new Date().toISOString() },
      { params: { key: config.secretKeys.limits } })
    await testUser1.put('/api/v1/datasets/' + id, {
      isRest: true,
      title: id,
      schema: [
        { key: 'str', type: 'string', title: 'A string' },
        { key: 'grp', type: 'string' },
        { key: 'n', type: 'integer' }
      ]
    })
    for (let i = 0; i < rows.length; i += 1000) {
      const res: any = await testUser1.post(`/api/v1/datasets/${id}/_bulk_lines`, rows.slice(i, i + 1000))
      assert.equal(res.data.nbOk, rows.slice(i, i + 1000).length)
    }
    await waitForFinalize(testUser1, id, 30000)
  })

  test.afterAll(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  const base = `/api/v1/datasets/${id}/lines`

  test('values equal format=json mapped through columns', async () => {
    const json = (await testUser1.get(`${base}?format=json&size=500&sort=_id`)).data
    const { res, doc } = await getCompact(`${base}?format=compact-json&size=500&sort=_id`)
    assert.equal(res.headers['content-length'], undefined)
    assert.equal(res.headers.link, undefined)
    assert.equal(res.headers.etag, undefined)
    assert.match(String(res.headers['content-type']), /^application\/json; charset=utf-8/)
    assert.deepEqual(toObjects(doc), json.results.map(withoutNulls))
    assert.equal(doc.total, json.total)
    assert.equal(doc.total, N)
    assert.equal(doc.next, json.next.replace('format=json', 'format=compact-json'))
    assert.ok(doc.columns.every((k: any) => typeof k === 'string'))
  })

  test('next pages chain to the end and cover every row once', async () => {
    const ids: string[] = []
    let url: string | undefined = `${base}?format=compact-json&size=1000&sort=_id`
    let pages = 0
    while (url) {
      const { doc } = await getCompact(url)
      if (pages === 0) assert.equal(doc.total, N)
      const idIdx = doc.columns.indexOf('_id')
      for (const row of doc.rows) ids.push(row[idIdx])
      url = doc.next
      pages++
    }
    assert.equal(pages, 3)
    assert.equal(ids.length, N)
    assert.equal(new Set(ids).size, N)
    assert.deepEqual(ids, rows.map(r => r._id))
  })

  test('select, q with highlight, collapse, empty result, HEAD, finalizedAt 304', async () => {
    // select: the columns are the selected fields, in order
    const selected = await getCompact(`${base}?format=compact-json&size=5&sort=_id&select=n,str`)
    assert.deepEqual(selected.doc.columns, ['n', 'str'])
    assert.deepEqual(selected.doc.rows[0].slice(0, 2), [0, rows[0].str])

    // q with highlight: same values as json, highlight included
    const query = 'q=comma&highlight=str&size=20&sort=_id'
    const json = (await testUser1.get(`${base}?format=json&${query}`)).data
    const highlighted = await getCompact(`${base}?format=compact-json&${query}`)
    assert.ok(highlighted.doc.columns.includes('_highlight'))
    // a text search ranks the rows: their _score is a column
    assert.equal(typeof highlighted.doc.rows[0][highlighted.doc.columns.indexOf('_score')], 'number')
    assert.deepEqual(toObjects(highlighted.doc), json.results.map(withoutNulls))
    assert.equal(highlighted.doc.total, json.total)

    // collapse: totalCollapse on the last line
    const collapsed = await getCompact(`${base}?format=compact-json&size=20&sort=grp&collapse=grp`)
    assert.equal(collapsed.doc.totalCollapse, 10)
    assert.ok(collapsed.res.data.split('\n').at(-1).includes('"totalCollapse":10'))

    // empty result: line 1 then the last line
    const empty = await getCompact(`${base}?format=compact-json&qs=n:99999999`)
    assert.equal(empty.res.data.split('\n').length, 3)
    assert.deepEqual(empty.doc.rows, [])
    assert.equal(empty.doc.total, 0)

    // HEAD: headers only
    const head = await testUser1.head(`${base}?format=compact-json&size=500`)
    assert.equal(head.status, 200)
    assert.match(String(head.headers['content-type']), /^application\/json/)
    assert.equal(head.data, '')

    // the finalizedAt revalidation is answered before the query
    await assert.rejects(
      testUser1.get(`${base}?format=compact-json`, { headers: { 'if-modified-since': selected.res.headers['last-modified'] } }),
      (err: any) => err.status === 304
    )
  })

  test('agent_text is refused', async () => {
    await assert.rejects(
      testUser1.get(`${base}?format=compact-json&agent_text=true`),
      (err: any) => {
        assert.equal(err.status, 400)
        assert.ok(String(err.data).includes('format=compact-json'))
        return true
      }
    )
  })
})

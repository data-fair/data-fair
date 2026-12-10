import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { axiosAuth, clean, checkPendingTasks, config } from '../../support/axios.ts'
import { waitForFinalize, setConfig } from '../../support/workers.ts'
import { checkCompactJson } from '@data-fair/lib-utils/compact-json/check.js'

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
  n: i,
  body: `**bold ${i}** and _em_`,
  tags: `t${i % 3},t${i % 5}`,
  img: i % 4 ? `https://example.com/img/${i}.png` : undefined,
  loc: `${47 + (i % 100) / 100},${-2 + (i % 50) / 100}`
}))
const ownId = 'compactlinesown'
const owner = 'user:test_datafair_user1'

// the row objects of a compact-json document, absent (null) values left out like format=json does
const toObjects = (doc: any) => doc.rows.map((r: any[]) => {
  assert.equal(r.length, doc.columns.length)
  return withoutNulls(Object.fromEntries(doc.columns.map((k: string, i: number) => [k, r[i]])))
})
const withoutNulls = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null))

// every compact-json body fetched here is checked against the contract (the rules of
// docs/architecture/compact-json.md): a complete document, never an error line
const getCompact = async (url: string, ax = testUser1) => {
  const res = await ax.get(url, { responseType: 'text' })
  assert.deepEqual(checkCompactJson(res.data), {}, url)
  return { res, doc: JSON.parse(res.data) }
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
        { key: 'n', type: 'integer' },
        { key: 'body', type: 'string', 'x-display': 'markdown' },
        { key: 'tags', type: 'string', separator: ',' },
        { key: 'img', type: 'string', 'x-refersTo': 'http://schema.org/image' },
        { key: 'loc', type: 'string', 'x-refersTo': 'http://www.w3.org/2003/01/geo/wgs84_pos#lat_long' }
      ]
    })
    for (let i = 0; i < rows.length; i += 1000) {
      const res: any = await testUser1.post(`/api/v1/datasets/${id}/_bulk_lines`, rows.slice(i, i + 1000))
      assert.equal(res.data.nbOk, rows.slice(i, i + 1000).length)
    }
    await waitForFinalize(testUser1, id, 30000)

    // a dataset whose lines belong to their owners, read through own/{owner}/lines
    await testUser1.put('/api/v1/datasets/' + ownId, {
      isRest: true,
      title: ownId,
      rest: { lineOwnership: true },
      schema: [{ key: 'attr1', type: 'string' }]
    })
    for (let i = 0; i < 3; i++) await testUser1.post(`/api/v1/datasets/${ownId}/own/${owner}/lines`, { _id: 'own' + i, attr1: 'value ' + i })
    await waitForFinalize(testUser1, ownId)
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

    // empty result: the header lines then the last line
    const empty = await getCompact(`${base}?format=compact-json&qs=n:99999999`)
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

  // request shapes, each checked against the contract and against format=json for the same request
  test('a matrix of request shapes: the contract holds, values equal format=json', async () => {
    const own = `/api/v1/datasets/${ownId}/own/${owner}/lines`
    const afterParams = new URL((await getCompact(`${base}?format=compact-json&size=10&sort=_id`)).doc.next).searchParams
    afterParams.delete('format')
    // [path, query, a column the shape adds]
    const matrix: [string, string, string?][] = [
      [base, 'size=20&sort=_id&select=str,n'],
      [base, 'size=20&sort=_id&select=_id,tags', '_id'],
      [base, 'size=20&q=comma', '_score'],
      [base, 'size=20&q=comma&highlight=str,body', '_highlight'],
      [base, 'size=20&q=label&sort=-_score,_id', '_score'],
      [base, 'size=20&sort=-n'],
      [base, 'size=20&sort=_id&thumbnail=true', '_thumbnail'],
      [base, 'size=20&sort=_id&select=str&thumbnail=100x100', '_thumbnail'],
      [base, 'size=20&geo_distance=-2,47,30km', '_geo_distance'],
      [base, 'size=20&sort=_id&arrays=true'],
      [base, 'size=20&sort=_id&truncate=5'],
      [base, 'size=20&sort=_id&html=true'],
      [base, 'size=20&sort=_id&html=true&truncate=8'],
      [base, 'qs=n:99999999'],
      [base, 'size=1000&page=3&sort=_id'],
      [base, afterParams.toString()],
      [own, 'sort=_id']
    ]
    for (const [path, query, column] of matrix) {
      const label = `${path}?${query}`
      const { doc } = await getCompact(`${path}?format=compact-json&${query}`)
      if (column) assert.ok(doc.columns.includes(column), label)
      // _score is a column only where ES ranks the rows
      if (!/(^|&)q=|_score/.test(query)) assert.ok(!doc.columns.includes('_score'), label)
      if (!query.startsWith('qs=n:99999999')) assert.ok(doc.rows.length > 0, label)
      if (query.includes('arrays=true')) assert.ok(Array.isArray(doc.rows[0][doc.columns.indexOf('tags')]), label)
      if (query.includes('html=true')) assert.match(doc.rows[0][doc.columns.indexOf('body')], /^<p>/, label)
      if (path === own) assert.equal(doc.rows.length, 3, label)
      const json = (await testUser1.get(`${path}?format=json&${query}`)).data
      assert.deepEqual(toObjects(doc), json.results.map(withoutNulls), label)
      assert.equal(doc.total, json.total, label)
      assert.equal(doc.next, json.next?.replace('format=json', 'format=compact-json'), label)
    }

    // approximate count: total and meta on the last line, read from a sample (a lower cap makes it reachable)
    await setConfig('elasticsearch.approxCount', { minDatasetSize: 1000, cap: 100, sampleTarget: 1000 })
    try {
      const { res, doc } = await getCompact(`${base}?format=compact-json&size=5&q=label&count=estimate`)
      assert.ok(doc.total > 100, String(doc.total))
      assert.equal(typeof doc.meta?.totalMarginPct, 'number')
      assert.ok(!res.data.split('\n')[0].includes('"total"'))
    } finally {
      await setConfig('elasticsearch.approxCount', { minDatasetSize: 100000, cap: 10000, sampleTarget: 20000 })
    }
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

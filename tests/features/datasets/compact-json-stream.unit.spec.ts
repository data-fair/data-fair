import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { checkCompactJson } from '@data-fair/lib-utils/compact-json/check.js'

// streamCompactJson over a fake source of bulks and a fake response whose streamParts collects the parts
// (the throttled writer itself is covered by the rate-limiting specs).
process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')

const load = async () => ({
  ...await import('../../../api/src/datasets/routes/lines-pipeline.ts'),
  ...await import('../../../api/src/misc/utils/req-context.ts'),
  ...await import('../../../api/src/misc/utils/public-base-url.ts')
})

const dataset: any = {
  id: 'ds1',
  slug: 'ds1',
  finalizedAt: '2024-01-01T00:00:00.000Z',
  schema: [
    { key: '_id', type: 'string' },
    { key: 'label', type: 'string', title: 'Label' },
    { key: 'count', type: 'integer' }
  ]
}

const publicBaseUrl = 'http://test.example'
const hit = (i: number, label: any = 'label ' + i) => ({ _id: 'id' + i, _score: null, sort: [i], _source: { label, count: i } })
const hitA = hit(1)
const hitB = hit(2)
const hitC = hit(3)

type Bulk = any[] | Error
const fakeSource = (bulks: Bulk[], total?: { value: number, relation: string }) => {
  let started = false
  const source: any = {
    destroyed: false,
    hits: (async function * () {
      for (const bulk of bulks) {
        if (bulk instanceof Error) throw bulk
        started = true
        yield bulk
      }
      started = true
    })(),
    head: () => started ? { hits: total ? { total } : {} } : undefined,
    tail: async () => ({ hits: total ? { total } : {} }),
    destroy: () => { source.destroyed = true }
  }
  return source
}

const fakeRes = () => {
  const chunks: Buffer[] = []
  const res: any = {
    _headers: {} as Record<string, string>,
    ended: false,
    destroyed: false,
    statusCode: 0,
    type (t: string) { this._headers['content-type'] = 'application/' + t; return this },
    status (code: number) { this.statusCode = code; return this },
    set (k: string, v: string) { this._headers[k.toLowerCase()] = v; return this },
    setHeader (k: string, v: string) { this._headers[k.toLowerCase()] = v; return this },
    get (k: string) { return this._headers[k.toLowerCase()] },
    getHeader (k: string) { return this._headers[k.toLowerCase()] },
    end () { this.ended = true },
    streamPartsCalls: 0,
    streamParts () {
      res.streamPartsCalls++
      return {
        push: (part: Buffer) => { assert.ok(!res.ended && !res.destroyed); chunks.push(part) },
        end: () => { res.ended = true },
        abort: (last: Buffer) => { chunks.push(last); res.destroyed = true },
        get bytes () { return chunks.reduce((n, c) => n + c.length, 0) }
      }
    }
  }
  res.body = () => Buffer.concat(chunks).toString()
  res.partsCount = () => chunks.length
  return res
}

const run = async (opts: { bulks: Bulk[], total?: { value: number, relation: string }, size?: number, query?: Record<string, any>, method?: string, approxTotal?: () => Promise<any> }) => {
  const { streamCompactJson, setReqDataset, setReqPublicBaseUrl } = await load()
  const query = opts.query ?? {}
  const req: any = { method: opts.method ?? 'GET', path: '/ds1/lines', query, __: (k: string) => k }
  setReqDataset(req, dataset)
  setReqPublicBaseUrl(req, publicBaseUrl)
  const res = fakeRes()
  const source = fakeSource(opts.bulks, opts.total)
  await streamCompactJson(req, res, source, {
    publicBaseUrl,
    datasetId: dataset.id,
    size: opts.size ?? 10,
    query: { ...query, format: 'compact-json' },
    esSearchDurationMs: 0,
    approxTotal: opts.approxTotal
  })
  const body = res.body()
  // every body produced is checked against the contract: a complete document, or valid lines up to an error line
  const check = opts.method === 'HEAD' ? {} : checkCompactJson(body)
  assert.equal(!!check.error, res.destroyed)
  return { body, check, ended: res.ended, destroyed: res.destroyed, res, source }
}

test.describe('streamCompactJson', () => {
  test('shape: line 1, one row per line, last line, valid JSON', async () => {
    const { body, res, ended } = await run({ bulks: [[hitA, hitB], [hitC]], total: { value: 3, relation: 'eq' }, size: 10 })
    const lines = body.split('\n')
    assert.equal(lines[0], '{"total":3,"columns":')
    assert.ok(lines[1].startsWith('["') && lines[1].endsWith('],"rows":['), lines[1])
    assert.equal(lines.length, 3 + 3)
    assert.ok(lines[2].endsWith(',') && lines[3].endsWith(',') && !lines[4].endsWith(','))
    assert.equal(lines[5], ']}')
    const doc = JSON.parse(body)
    assert.equal(doc.rows.length, 3)
    const keys = doc.columns
    assert.ok(keys.every((k: any) => typeof k === 'string'))
    assert.deepEqual(doc.rows[0], keys.map((k: string) => ({ _id: 'id1', label: 'label 1', count: 1, _score: null } as any)[k] ?? null))
    assert.ok(ended)
    assert.equal(res.statusCode, 200)
    assert.match(res.get('Content-Type'), /^application\/json; charset=utf-8/)
    assert.equal(res.get('Content-Length'), undefined)
    assert.equal(res.get('ETag'), undefined)
  })

  test('a full page carries next on the last line, never a Link header', async () => {
    const { body, res } = await run({ bulks: [[hitA, hitB, hitC]], total: { value: 7, relation: 'eq' }, size: 3 })
    const lines = body.split('\n')
    const last = lines.at(-1)!
    assert.ok(last.startsWith('],"next":"') && last.endsWith('"}'), last)
    const next = new URL(JSON.parse(body).next)
    assert.equal(next.searchParams.get('format'), 'compact-json')
    assert.equal(next.searchParams.get('after'), '3')
    assert.equal(res.get('link'), undefined)
    assert.ok(!lines[0].includes('"next"') && !lines[1].includes('"next"'))
  })

  test('empty result: line 1 then ]}', async () => {
    const { body, ended } = await run({ bulks: [], total: { value: 0, relation: 'eq' } })
    const lines = body.split('\n')
    assert.equal(lines.length, 3)
    assert.equal(lines[0], '{"total":0,"columns":')
    assert.ok(lines[1].startsWith('[') && lines[1].endsWith('],"rows":['))
    assert.equal(lines[2], ']}')
    assert.deepEqual(JSON.parse(body).rows, [])
    assert.ok(ended)
  })

  test('approximate count: total and meta on the last line', async () => {
    const { body } = await run({
      bulks: [[hitA]],
      total: { value: 1000, relation: 'gte' },
      approxTotal: async () => ({ total: 123456, marginPct: 2.5 })
    })
    const lines = body.split('\n')
    assert.equal(lines[0], '{"columns":')
    assert.ok(lines[1].startsWith('['), lines[1])
    assert.ok(!lines[0].includes('"total"') && !lines[1].includes('"total"'))
    assert.equal(lines.at(-1), '],"total":123456,"meta":{"totalMarginPct":2.5}}')
    const doc = JSON.parse(body)
    assert.equal(doc.total, 123456)
  })

  test('no count: no total anywhere', async () => {
    const { body } = await run({ bulks: [[hitA]] })
    assert.ok(!body.includes('"total"'))
    assert.equal(body.split('\n').at(-1), ']}')
  })

  // rows enough for more than one ~64KB part: the first part has left when the error comes
  const partBulk = Array.from({ length: 1500 }, (_, i) => hit(i, 'x'.repeat(60)))
  const errorLine = (body: string) => {
    assert.ok(body.endsWith('}}\n'), 'the error line is a complete line')
    return JSON.parse(body.split('\n').at(-2)!)
  }

  test('mid-stream error after the first part: error line after the rows, response destroyed, not ended', async () => {
    const { body, ended, destroyed, source, res } = await run({ bulks: [partBulk, new Error('boom')], total: { value: 2000, relation: 'eq' }, size: 2000 })
    const lines = body.split('\n')
    assert.equal(lines.length, 2 + 1500 + 2)
    assert.ok(lines[2].startsWith('['))
    assert.deepEqual(errorLine(body), { error: { status: 500, message: 'Internal Server Error' } })
    assert.ok(!body.includes('boom'), 'the message of a server error is not sent')
    assert.throws(() => JSON.parse(body))
    assert.equal(res.statusCode, 200)
    assert.equal(ended, false)
    assert.equal(destroyed, true)
    assert.equal(source.destroyed, true)
  })

  test('mid-stream error: the status of an http error, its message only below 500 or when exposed', async () => {
    const withStatus = (status: number, message: string, expose?: boolean) => Object.assign(new Error(message), { status, expose })
    const cases: [any, any][] = [
      [withStatus(504, 'too slow'), { status: 504, message: 'Gateway Timeout' }],
      [withStatus(503, 'budget exhausted', true), { status: 503, message: 'budget exhausted' }],
      [withStatus(429, 'too many'), { status: 429, message: 'too many' }]
    ]
    for (const [err, expected] of cases) {
      const { body, check } = await run({ bulks: [partBulk, err], total: { value: 2000, relation: 'eq' }, size: 2000 })
      assert.deepEqual(errorLine(body), { error: expected })
      assert.deepEqual(check, { error: expected })
    }
  })

  test('an error after the first rows, before the first part left, is a plain http error', async () => {
    const { streamCompactJson, setReqDataset, setReqPublicBaseUrl } = await load()
    const req: any = { method: 'GET', path: '/ds1/lines', query: {}, __: (k: string) => k }
    setReqDataset(req, dataset)
    setReqPublicBaseUrl(req, publicBaseUrl)
    const res = fakeRes()
    const err = Object.assign(new Error('too slow'), { status: 504 })
    const source = fakeSource([[hitA, hitB], err], { value: 10, relation: 'eq' })
    await assert.rejects(streamCompactJson(req, res, source, { publicBaseUrl, datasetId: 'ds1', size: 10, query: {}, esSearchDurationMs: 0 }), /too slow/)
    assert.equal(res.body(), '')
    assert.equal(res.streamPartsCalls, 0)
    assert.equal(res.statusCode, 0)
    assert.equal(res.ended, false)
  })

  test('an error before the first row propagates, nothing written', async () => {
    const { streamCompactJson, setReqDataset, setReqPublicBaseUrl } = await load()
    const req: any = { method: 'GET', path: '/ds1/lines', query: {}, __: (k: string) => k }
    setReqDataset(req, dataset)
    setReqPublicBaseUrl(req, publicBaseUrl)
    const res = fakeRes()
    const source = fakeSource([new Error('early')])
    await assert.rejects(streamCompactJson(req, res, source, { publicBaseUrl, datasetId: 'ds1', size: 10, query: {}, esSearchDurationMs: 0 }), /early/)
    assert.equal(res.body(), '')
    assert.equal(res.ended, false)
    assert.equal(source.destroyed, true)
  })

  test('HEAD: headers only, source destroyed', async () => {
    const { body, res, ended, source } = await run({ bulks: [[hitA]], method: 'HEAD' })
    assert.equal(body, '')
    assert.ok(ended)
    assert.equal(res.statusCode, 200)
    assert.match(res.get('Content-Type'), /^application\/json/)
    assert.equal(source.destroyed, true)
  })

  test('string values with \\n, \\r, quotes and U+2028 stay on one line', async () => {
    const values = ['a\nb', 'c\r\nd', 'quote " and \\ backslash', 'sep\u2028par\u2029end']
    const { body } = await run({ bulks: [values.map((v, i) => hit(i, v))], total: { value: values.length, relation: 'eq' } })
    const lines = body.split('\n')
    assert.equal(lines.length, values.length + 3)
    const doc = JSON.parse(body)
    const labelIdx = doc.columns.indexOf('label')
    assert.deepEqual(doc.rows.map((r: any[]) => r[labelIdx]), values)
  })

  test('large pages are sent in several parts as they are produced', async () => {
    const hits = Array.from({ length: 3000 }, (_, i) => hit(i, 'x'.repeat(50)))
    const { body, res } = await run({ bulks: [hits.slice(0, 1500), hits.slice(1500)], total: { value: 3000, relation: 'eq' }, size: 5000 })
    assert.ok(res.partsCount() > 1)
    assert.equal(JSON.parse(body).rows.length, 3000)
  })
})

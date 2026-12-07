import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'

// a response arrives in the worker as the parts read from ES: cut it in three, at arbitrary offsets
const asParts = (b: Buffer) => [b.subarray(0, 7), b.subarray(7, Math.floor(b.length / 2)), b.subarray(Math.floor(b.length / 2))].map(p => new Uint8Array(p))

// Row-identity gate for the zero-copy xlsx/ods path. OLD: read.ts prepared rows on the main thread from
// search()'s esResponse, whose _attachment_url was already rewritten (ctx.rewriteAttachmentUrl unset).
// NEW: the sheet worker prepares rows from the RAW hits with ctx.rewriteAttachmentUrl = true — the same
// shared rewriteAttachmentUrl function, so both modes MUST produce identical rows (the contract the
// streamed json/csv/geojson modes already rely on). The workbook build downstream is unchanged, so row
// identity == sheet identity (xlsx bytes themselves embed timestamps and are not comparable).
//
// commons.ts imports #config: point node-config at the real api/config dir and dynamic-import AFTER —
// same pattern as lines-stream-parity.unit.spec.ts.
process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')

const dataset: any = {
  id: 'sheet-ds',
  slug: 'sheet-ds',
  finalizedAt: '2024-01-01T00:00:00.000Z',
  schema: [
    { key: '_id', type: 'string' },
    { key: 'label', type: 'string' },
    { key: 'n', type: 'integer' },
    { key: 'when', type: 'string', format: 'date-time' },
    { key: 'tags', type: 'string', separator: ',' },
    { key: '_attachment_url', type: 'string', 'x-calculated': true }
  ]
}

const publicBaseUrl = 'https://portal.example.com/data-fair'

const makeHits = (rawAttachmentUrl: string) => ([
  { _id: 'a', _score: null, sort: [0], _source: { label: 'plain', n: 1, when: '2024-05-01T10:00:00+02:00', tags: ['x', 'y'] } },
  { _id: 'b', _score: null, sort: [1], _source: { label: 'with attachment', n: 2, _attachment_url: rawAttachmentUrl } },
  { _id: 'c', _score: null, sort: [2], _source: { label: 'empty-ish' } }
])

// A large page read in chunks: the first response keeps the envelope, a later one (track_total_hits:false)
// has no hits.total — the hits only are concatenated.
const splitInTwo = (esResponse: any): Uint8Array[][] => {
  const first = { ...esResponse, hits: { ...esResponse.hits, hits: esResponse.hits.hits.slice(0, 1) } }
  const second = { took: 1, timed_out: false, hits: { max_score: null, hits: esResponse.hits.hits.slice(1) } }
  return [first, second].map(r => asParts(Buffer.from(JSON.stringify(r))))
}

// the workbook zip embeds timestamps: compare every sheet's cells instead of the bytes
const readSheets = (XLSX: any, sheet: Buffer) => {
  const wb = XLSX.read(sheet, { type: 'buffer' })
  return wb.SheetNames.map((name: string) => [name, XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true })])
}

test.describe('zero-copy sheet export row identity', () => {
  test('a response split in two raw chunks renders the same bytes as the single response', async () => {
    const results2sheet = (await import('../../../api/src/datasets/threads/results2sheet.js')).default as any
    const config = (await import('config')).default as any
    const { createRequire } = await import('node:module')
    const XLSX = createRequire(import.meta.url)('@e965/xlsx')
    const esResponse = { took: 2, timed_out: false, hits: { total: { value: 3, relation: 'eq' }, max_score: null, hits: makeHits(`${config.publicUrl}/api/v1/datasets/sheet-ds/attachments/doc.pdf`) } }
    const labels = Object.fromEntries(['data', 'metadata', 'schema', 'labels', 'query'].map(k => [k, 'sheet-' + k]))
    labels.truncatedValue = '{count} {columns}'
    const params = {
      bookType: 'xlsx',
      query: { select: 'label,n,when,tags,_attachment_url' },
      dataset: { ...dataset, title: 'Sheet', owner: { type: 'user', id: 'u1', name: 'User' } },
      publicBaseUrl,
      downloadUrl: publicBaseUrl + '/api/v1/datasets/sheet-ds/lines?format=xlsx',
      labels,
      datasetsMetadata: {}
    }
    const single = results2sheet({ ...params, rawBuffers: [asParts(Buffer.from(JSON.stringify(esResponse)))] })
    const split = results2sheet({ ...params, rawBuffers: splitInTwo(esResponse) })
    assert.equal(split.count, 3)
    assert.equal(split.count, single.count)
    assert.deepEqual(split.lastHitSort, single.lastHitSort)
    assert.deepEqual(readSheets(XLSX, split.sheet), readSheets(XLSX, single.sheet))
    assert.equal(readSheets(XLSX, split.sheet)[0][1].length, 4, 'header + 3 rows')
  })

  test('in-worker prepared rows (raw hits + rewrite flag) equal main-thread rows (pre-rewritten hits)', async () => {
    const { prepareResultItem, prepareResultContext, rewriteAttachmentUrl } = await import('../../../api/src/datasets/es/commons.ts')
    const { getFlatten } = await import('../../../api/src/datasets/utils/flatten.ts')
    const config = (await import('config')).default as any
    const rawAttachmentUrl = `${config.publicUrl}/api/v1/datasets/sheet-ds/attachments/doc.pdf`
    const query: any = { select: 'label,n,when,tags,_attachment_url' }
    const flatten = getFlatten(dataset, false)

    // OLD main-thread path: search() rewrote the raw stored URL in place, ctx flag unset
    const oldHits = makeHits(rawAttachmentUrl)
    for (const hit of oldHits) {
      if (hit._source._attachment_url) hit._source._attachment_url = rewriteAttachmentUrl(hit._source._attachment_url, dataset, publicBaseUrl)
    }
    const oldCtx = prepareResultContext(dataset, query)
    const oldRows = oldHits.map(hit => prepareResultItem(hit, dataset, query, flatten, publicBaseUrl, oldCtx))

    // NEW in-worker path: raw hits straight from the parsed buffer, rewrite done by prepareResultItem
    const rawHits = JSON.parse(JSON.stringify(makeHits(rawAttachmentUrl)))
    const newCtx = prepareResultContext(dataset, query)
    newCtx.rewriteAttachmentUrl = true
    const newRows = rawHits.map((hit: any) => prepareResultItem(hit, dataset, query, flatten, publicBaseUrl, newCtx))

    assert.deepEqual(newRows, oldRows)
    assert.ok(JSON.stringify(oldRows).includes(publicBaseUrl), 'attachment url must be rewritten to the public base url')
  })
})

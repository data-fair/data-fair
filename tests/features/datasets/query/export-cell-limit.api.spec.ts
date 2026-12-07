import { test } from '../../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import { readXlsx } from 'hucre/xlsx'
import { readOds } from 'hucre/ods'
import { axiosAuth, clean } from '../../../support/axios.ts'
import { waitForFinalize } from '../../../support/workers.ts'

const MAX = 32767
const testUser1 = await axiosAuth('test_datafair_user1@test.com')

test.describe('xlsx export - cell limit', () => {
  test.beforeEach(async () => {
    await clean()
  })

  test('truncates over-long cells in xlsx and notes it in metadata, keeps ods intact', async () => {
    const ax = testUser1
    const big = 'x'.repeat(MAX + 5000)
    await ax.post('/api/v1/datasets/cell-limit', {
      isRest: true,
      title: 'cell limit',
      schema: [{ key: 'label', type: 'string' }, { key: 'big', type: 'string' }]
    })
    await ax.post('/api/v1/datasets/cell-limit/lines', { label: 'a', big })
    await waitForFinalize(ax, 'cell-limit')

    // xlsx: 200, data cell truncated to the limit, metadata note present
    const xlsxRes = await ax.get('/api/v1/datasets/cell-limit/lines?format=xlsx', { responseType: 'arraybuffer' })
    assert.equal(xlsxRes.status, 200)
    const wb = await readXlsx(new Uint8Array(xlsxRes.data))
    const dataRows: any[][] = wb.sheets[0].rows
    // header row 0: ['label','big']; first data row 1; 'big' is column index 1
    assert.equal(dataRows[1][1].length, MAX)
    const metaRows: any[][] = wb.sheets[1].rows
    const truncatedRow = metaRows.find((r) => r[0] === 'truncated')
    assert.ok(truncatedRow, 'metadata sheet should contain a "truncated" row')
    assert.ok(truncatedRow[2].includes('big'), 'note should mention the affected column')

    // ods: 200, full value preserved (no per-cell limit)
    const odsRes = await ax.get('/api/v1/datasets/cell-limit/lines?format=ods', { responseType: 'arraybuffer' })
    assert.equal(odsRes.status, 200)
    const odsWb = await readOds(new Uint8Array(odsRes.data))
    const odsRows: any[][] = odsWb.sheets[0].rows
    assert.equal(odsRows[1][1].length, MAX + 5000)
    const odsMeta: any[][] = odsWb.sheets[1].rows
    assert.ok(!odsMeta.find((r) => r[0] === 'truncated'), 'ods must not get a truncation note')
  })
})

import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sheetToCsv } from '../../../../xlsx-reader/index.js'

const toLines = async (file: string, normalizeOptions = {}) => {
  const destination = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-')), 'out.csv')
  await sheetToCsv(`./tests/resources/datasets/${file}`, destination, normalizeOptions)
  return fs.readFileSync(destination, 'utf8').split('\n')
}

test.describe('XLSX parsing', () => {
  test('should manage XLSX file created by excel', async () => {
    const dates = (await toLines('Les aides financières ADEME.xlsx')).map(line => line.split(',')[2])
    assert.equal(dates[1], '2019-03-20')
    assert.equal(dates[2], '2018-04-05')
  })

  test('should manage another XLSX file created by excel', async () => {
    const dates = (await toLines('date-time.xlsx')).map(line => line.split(',')[1])
    assert.equal(dates[1], '2050-01-01T00:00:00.000Z')
    assert.equal(dates[2], '2050-01-01T01:00:00.000Z')
  })

  test('should spread merged cells and keep the full target of hyperlinks', async () => {
    assert.deepEqual(await toLines('merged-links.xlsx'), [
      'name,group,link',
      'a,first group,https://example.com/page#section-2',
      'b,first group,plain',
      'c,second group,plain',
      ''
    ])
  })

  test('should select the worksheet by its position, not its internal id', async () => {
    assert.deepEqual(await toLines('sheet-order.xlsx', { spreadsheetWorksheetIndex: 2 }), ['sheet', 'second', ''])
  })

  test('should read an ODS file written with indented XML, as SheetJS exports do', async () => {
    assert.deepEqual(await toLines('sheetjs.ods'), [
      'name,count,text',
      'a,1,first line',
      'b,2.5,second',
      ''
    ])
  })
})

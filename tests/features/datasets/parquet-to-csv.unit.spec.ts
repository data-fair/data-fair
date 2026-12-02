import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parquetToCsv } from '../../../parquet-writer/index.js'

const tmpCsv = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'parquet-to-csv-')), 'out.csv')

test.describe('parquet to csv conversion', () => {
  test('converts a typed parquet file and returns its declared types', async () => {
    const csvFile = tmpCsv()
    const result = await parquetToCsv('./tests/resources/datasets/types.parquet', csvFile)
    assert.equal(result.numRows, 3)
    assert.deepEqual(result.fields, [
      { name: 'code', type: 'string' },
      { name: 'entier', type: 'integer' },
      { name: 'nombre', type: 'number' },
      { name: 'actif', type: 'boolean' },
      { name: 'jour', type: 'string', format: 'date' },
      { name: 'horodatage', type: 'string', format: 'date-time' },
      { name: 'tags', type: 'string', separator: ';' },
      { name: 'objet', type: 'string' },
      { name: 'Libellé', type: 'string' }
    ])
    assert.equal(fs.readFileSync(csvFile, 'utf8'), '\uFEFF' + `code,entier,nombre,actif,jour,horodatage,tags,objet,Libellé
01001,1,1.0,1,2024-01-31,2024-01-31T10:30:00+01:00,a;b,"{""x"":1,""y"":""un""}",premier
02002,2,2.5,0,2024-02-01,,,,deuxième
75056,3,,,,2024-07-01T09:00:00+02:00,,"{""x"":3,""y"":""trois""}",
`)
  })

  test('rejects a file that is not parquet', async () => {
    await assert.rejects(parquetToCsv('./tests/resources/datasets/dataset1.csv', tmpCsv()), /parquet|magic|footer/i)
  })

  test('stops when the csv output exceeds max bytes', async () => {
    await assert.rejects(parquetToCsv('./tests/resources/datasets/types.parquet', tmpCsv(), 10), { message: /^csv output exceeds the size limit/ })
    assert.equal((await parquetToCsv('./tests/resources/datasets/types.parquet', tmpCsv(), 10000)).numRows, 3)
  })

  test('keeps a list column as plain strings when a value contains the separator', async () => {
    const csvFile = tmpCsv()
    const result = await parquetToCsv('./tests/resources/datasets/list-separator.parquet', csvFile)
    assert.deepEqual(result.fields, [
      { name: 'tags', type: 'string' },
      { name: 'nombres', type: 'integer', separator: ';' }
    ])
    assert.equal(fs.readFileSync(csvFile, 'utf8'), '\uFEFFtags,nombres\na;b;c,1;2\n')
  })

  test('writes GeoParquet geometries as GeoJSON and returns their crs', async () => {
    const csvFile = tmpCsv()
    const result = await parquetToCsv('./tests/resources/datasets/geo.parquet', csvFile)
    assert.equal(result.geometry, 'geometry')
    assert.equal(result.geometryCrs, undefined)
    assert.equal(fs.readFileSync(csvFile, 'utf8'), '\uFEFF' + `code,geometry
75056,"{""type"": ""Point"", ""coordinates"": [2.35,48.85]}"
01004,"{""type"": ""Polygon"", ""coordinates"": [[[5,45],[6,45],[6,46],[5,45]]]}"
00000,
`)
    const lambert93 = await parquetToCsv('./tests/resources/datasets/geo-lambert93.parquet', tmpCsv())
    assert.equal(lambert93.geometryCrs, 'EPSG:2154')
  })

  test('rejects a geometry with more than max vertices', async () => {
    // the polygon of the second row has 4 vertices
    assert.equal((await parquetToCsv('./tests/resources/datasets/geo.parquet', tmpCsv(), null, 4)).numRows, 3)
    await assert.rejects(parquetToCsv('./tests/resources/datasets/geo.parquet', tmpCsv(), null, 3), { message: /column "geometry" at row 2: .*more than 3 vertices/ })
  })
})

// this is run in a thread as it is quite cpu and memory intensive

import { writeXlsx } from 'hucre/xlsx'
import { writeOds } from 'hucre/ods'
import { prepareResultItem, prepareResultContext } from '../es/commons.ts'
import { getFlatten } from '../utils/flatten.ts'
import { parseRawEsResponses } from '../utils/geo-features.ts'
import { formatCustomMetadata } from '../../../types/custom-metadata.ts'

// Excel hard limit: a cell may not hold more than 32767 characters.
export const MAX_CELL_LENGTH = 32767

// Truncates string cells longer than MAX_CELL_LENGTH, in place. Skips the header
// row (row 0). Only strings can exceed the limit, so numbers/dates/nullish are
// ignored. The per-cell cost is a single O(1) length comparison; slice() runs
// only in the rare over-limit case.
// @param {any[][]} dataArray
// @returns {{ count: number, columns: string[] }}
export const truncateCells = (/** @type {any[][]} */ dataArray) => {
  let count = 0
  const columns = new Set()
  const header = dataArray[0]
  for (let r = 1; r < dataArray.length; r++) {
    const row = dataArray[r]
    for (let c = 0; c < row.length; c++) {
      const v = row[c]
      if (typeof v === 'string' && v.length > MAX_CELL_LENGTH) {
        row[c] = v.slice(0, MAX_CELL_LENGTH)
        count++
        columns.add(header[c])
      }
    }
  }
  return { count, columns: [...columns] }
}

// Column widths from the header and a sample of rows: measuring every cell cost ~0.4s at 10k x 50
const WIDTH_SAMPLE_ROWS = 1000
const cellWidth = (/** @type {any} */ val, /** @type {string | undefined} */ numFmt) => {
  if (val == null) return 0
  if (val instanceof Date) return numFmt?.length ?? 19
  return String(val).length
}
const fitColumns = (/** @type {any[][]} */ aoa, /** @type {(string | undefined)[]} */ numFmts = []) => {
  const sample = aoa.slice(0, WIDTH_SAMPLE_ROWS + 1)
  return aoa[0].map((_, i) => ({
    width: Math.min(100, Math.max(...sample.map(row => cellWidth(row[i], numFmts[i])))),
    numFmt: numFmts[i]
  }))
}

/**
 * @param {{ rawBuffers: Uint8Array[][], bookType: string, query: any, dataset: any, publicBaseUrl: string, downloadUrl: string, labels: any, datasetsMetadata: any }} params
 */
export default async ({ rawBuffers, bookType, query, dataset, publicBaseUrl, downloadUrl, labels, datasetsMetadata }) => {
  // Zero-copy path: the main thread transferred the RAW ES response bytes (one response per chunk of the
  // page, as the parts read) — assemble and parse here (see parseRawEsResponses) and run the SAME per-hit preparation read.ts used to run.
  // ctx.rewriteAttachmentUrl reproduces search()'s _attachment_url rewrite (same shared function, same
  // URLs — the contract the streamed json/csv/geojson modes already rely on). count + lastHitSort go
  // back so read.ts reproduces the exact Link header the buffered path emitted.
  const esResponse = parseRawEsResponses(rawBuffers)
  const hits = esResponse.hits.hits
  const flatten = getFlatten(dataset, query.arrays === 'true')
  const resultCtx = prepareResultContext(dataset, query)
  resultCtx.rewriteAttachmentUrl = true
  const results = hits.map((/** @type {any} */ hit) => prepareResultItem(hit, dataset, query, flatten, publicBaseUrl, resultCtx))
  const count = hits.length
  const lastHitSort = hits[hits.length - 1]?.sort

  const select = (query.select && query.select !== '*') ? query.select.split(',') : dataset.schema.filter(f => !f['x-calculated']).map(f => f.key)
  const properties = select.map(key => dataset.schema.find(prop => prop.key === key))
  const allProperties = dataset.schema.filter(f => !f['x-calculated'])
  const dateProperties = properties
    .filter(p => p.format === 'date' || p.format === 'date-time')
    .map(prop => prop.key)
  const numFmts = properties.map(p => p.format === 'date' ? 'yyyy-mm-dd' : p.format === 'date-time' ? 'yyyy-mm-dd hh:mm:ss' : undefined)

  /** @type {{ name: string, rows: any[][], columns: any[] }[]} */
  const sheets = []

  // --- Sheet 1: data ---
  const dataArray = [properties.map(prop => prop['x-originalName'] || prop.key)]
  for (const result of results) {
    dataArray.push(properties.map(prop => {
      let value = result[prop.key]
      if (value && dateProperties.includes(prop.key)) value = new Date(value)
      return value
    }))
  }
  const truncate = bookType !== 'ods'
  const truncation = truncate ? truncateCells(dataArray) : { count: 0, columns: [] }
  sheets.push({ name: labels.data, rows: dataArray, columns: fitColumns(dataArray, numFmts) })

  // --- Sheet 2: metadata ---
  const ownerName = dataset.owner.department
    ? dataset.owner.name + ' - ' + (dataset.owner.departmentName || dataset.owner.department)
    : dataset.owner.name

  const metadataArray = [
    [labels.metaKey, labels.metaLabel, labels.metaValue],
    ['id', labels.id, dataset.id],
    ['slug', labels.slug, dataset.slug || ''],
    ['title', labels.title, dataset.title || ''],
    ['summary', labels.summary, dataset.summary || ''],
    ['description', labels.description, dataset.description || ''],
    ['owner', labels.owner, ownerName],
    ['count', labels.count, dataset.count != null ? dataset.count + '' : ''],
    ['createdAt', labels.createdAt, dataset.createdAt || ''],
    ['updatedAt', labels.updatedAt, dataset.updatedAt || ''],
    ['dataUpdatedAt', labels.dataUpdatedAt, dataset.dataUpdatedAt || '']
  ]

  // Optional metadata fields: show only if value is present, use custom label from settings if available
  const optionalFields = [
    { key: 'modified', value: dataset.modified },
    { key: 'spatial', value: dataset.spatial },
    { key: 'temporal', value: dataset.temporal ? [dataset.temporal.start, dataset.temporal.end].filter(Boolean).join(' - ') : undefined },
    { key: 'frequency', value: dataset.frequency },
    { key: 'creator', value: dataset.creator },
    { key: 'keywords', value: dataset.keywords?.length ? dataset.keywords.join(', ') : undefined },
    { key: 'origin', value: dataset.origin },
    { key: 'license', value: dataset.license?.title },
    { key: 'licenseUrl', value: dataset.license?.href },
    { key: 'topics', value: dataset.topics?.length ? dataset.topics.map(t => t.title).join(', ') : undefined }
  ]
  for (const field of optionalFields) {
    if (!field.value) continue
    const settingsField = datasetsMetadata[field.key]
    const label = (settingsField && settingsField.title) || labels[field.key] || field.key
    metadataArray.push([field.key, label, field.value])
  }

  // Custom metadata from organization settings
  if (datasetsMetadata.custom && datasetsMetadata.custom.length) {
    for (const custom of datasetsMetadata.custom) {
      if (!custom.key) continue
      const value = dataset.customMetadata?.[custom.key]
      metadataArray.push([custom.key, custom.title || custom.key, value != null ? formatCustomMetadata(value) : ''])
    }
  }

  if (truncation.count > 0) {
    metadataArray.push([
      'truncated',
      labels.truncated,
      labels.truncatedValue
        .replace('{count}', truncation.count)
        .replace('{columns}', truncation.columns.join(', '))
    ])
  }
  if (truncate) truncateCells(metadataArray)
  sheets.push({ name: labels.metadata, rows: metadataArray, columns: fitColumns(metadataArray) })

  // --- Sheet 3: schema ---
  const schemaArray = [
    [labels.schemaKey, labels.schemaType, labels.schemaFormat, labels.schemaTitle, labels.schemaDescription, labels.schemaOriginalName, labels.schemaConceptId, labels.schemaConceptTitle]
  ]
  for (const prop of allProperties) {
    const concept = prop['x-concept']
    schemaArray.push([
      prop.key,
      prop.type || '',
      prop.format || '',
      prop.title || '',
      prop.description || '',
      prop['x-originalName'] || '',
      concept?.id || '',
      concept?.title || ''
    ])
  }
  if (truncate) truncateCells(schemaArray)
  sheets.push({ name: labels.schema, rows: schemaArray, columns: fitColumns(schemaArray) })

  // --- Sheet 4: labels ---
  const labelsArray = [
    [labels.labelsColumn, labels.labelsValue, labels.labelsLabel]
  ]
  for (const prop of allProperties) {
    if (prop['x-labels'] && typeof prop['x-labels'] === 'object') {
      for (const [enumValue, enumLabel] of Object.entries(prop['x-labels'])) {
        labelsArray.push([prop.key, enumValue, enumLabel])
      }
    }
  }
  if (truncate) truncateCells(labelsArray)
  sheets.push({ name: labels.labels, rows: labelsArray, columns: fitColumns(labelsArray) })

  // --- Sheet 5: query ---
  const url = new URL(downloadUrl)
  url.searchParams.delete('finalizedAt')
  const queryArray = [
    [labels.url, url.href],
    [labels.select, query.select || '*'],
    [labels.sort, query.sort],
    [labels.q, query.q]
  ]
  if (truncate) truncateCells(queryArray)
  sheets.push({ name: labels.query, rows: queryArray, columns: fitColumns(queryArray) })

  const write = bookType === 'ods' ? writeOds : writeXlsx
  const result = await write({ sheets, properties: { title: dataset.title } })
  return { sheet: result, count, lastHitSort }
}

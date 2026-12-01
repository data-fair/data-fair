import es from '#es'
import { Readable, Transform, Writable } from 'stream'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { mimeTypeStream } from './mime-type-stream.ts'
import * as virtualDatasetsUtils from './virtual.ts'
import batchStream from '../../misc/utils/batch-stream.ts'
import * as esUtils from '../es/index.ts'
import pump from '../../misc/utils/pipe.ts'
import log from '@data-fair/lib-node/log.js'
import type { Dataset, VirtualDataset } from '#types'
import { unknownFieldError } from './field-errors.ts'
import { i18nHttpError } from '../../misc/utils/i18n-errors.ts'

export const bulkSearchPromise = async (streams: any[], data: string): Promise<string> => {
  const buffers: Buffer[] = []
  await pump(
    Readable.from([data]),
    ...streams,
    new Writable({
      write (chunk, encoding, callback) {
        buffers.push(chunk)
        callback()
      }
    })
  )
  return Buffer.concat(buffers).toString()
}

export const bulkSearchStreams = async (dataset: Dataset, contentType: string, bulkSearchId: string, select: string, flatten: (line: Record<string, any>) => Record<string, any>): Promise<any[]> => {
  const bulkSearch = dataset.masterData && dataset.masterData.bulkSearchs && dataset.masterData.bulkSearchs.find((bs: any) => bs.id === bulkSearchId)
  if (!bulkSearch) throw i18nHttpError(404, 'errors.masterData.unknownBulkSearch', { id: bulkSearchId })

  if (dataset.isVirtual) {
    const virtualDataset = dataset as VirtualDataset
    virtualDataset.descendants = await virtualDatasetsUtils.descendants(virtualDataset)
  }
  const schema = dataset.schema ?? []
  const _source = (select && select !== '*') ? select.split(',') : schema.filter(prop => !prop['x-calculated']).map(prop => prop.key)
  const unknownField = _source.find(s => !schema.find(p => p.key === s))
  if (unknownField) throw unknownFieldError('select', unknownField)

  const finalizeResponseLine = (responseLine: Record<string, any>, lineKey: string | number, error?: string): Record<string, any> => {
    responseLine = flatten(responseLine)
    const fixedLine: Record<string, any> = {}
    for (const id of _source) {
      if (id in responseLine) {
        fixedLine[id] = responseLine[id]
      } else if (contentType === 'text/csv') {
        fixedLine[id] = '' // complete csv output with empty values so that the generated header is complete
      }
    }
    fixedLine._key = lineKey
    if (error) fixedLine._error = error
    else if (contentType === 'text/csv') fixedLine._error = ''
    return fixedLine
  }

  // this function will be called for each input line of the bulk search stream
  const paramsBuilder = (line: Record<string, any>): Record<string, any> => {
    const params: Record<string, any> = {}
    const qs: string[] = []
    if (bulkSearch.filters) {
      for (const f of bulkSearch.filters) {
        if (f.property?.key && f.values?.length) {
          qs.push(f.values.map((value: string) => `(${esUtils.escapeFilter(f.property.key)}:"${esUtils.escapeFilter(value)}")`).join(' OR '))
        }
      }
    }
    for (const input of bulkSearch.input) {
      if ([null, undefined].includes(line[input.property.key])) {
        throw i18nHttpError(400, 'errors.masterData.inputRequired', { property: input.property.key })
      }
      if (input.type === 'equals') {
        const value = line[input.property.key]
        if (!['string', 'number', 'boolean'].includes(typeof value)) throw httpError(400, `invalid value for ${input.property.key}`)
        qs.push(`${esUtils.escapeFilter(input.property.key)}:"${esUtils.escapeFilter(String(value))}"`)
      } else if (input.type === 'date-in-interval') {
        const startDate = schema.find(p => p['x-refersTo'] === 'https://schema.org/startDate')
        const endDate = schema.find(p => p['x-refersTo'] === 'https://schema.org/endDate')
        if (!startDate || !endDate) throw new Error('this extension on a date interval requires the concepts "start date" and "end date"')
        const value = line[input.property.key]
        if (typeof value !== 'string' || !/^[\w:.+-]+$/.test(value)) throw httpError(400, `invalid date for ${input.property.key}`)
        const date = value.replace(/:/g, '\\:')
        qs.push(`${endDate.key}:[${date} TO *]`)
        qs.push(`${startDate.key}:[* TO ${date}]`)
      } else if (input.type === 'geo-distance') {
        const [lat, lon] = line[input.property.key].split(',')
        params.geo_distance = `${lon},${lat},${input.distance}`
      } else {
        // the contract's three matching methods are exhausted here, so `input` is `never`:
        // the guard survives for documents stored before a method was added or removed
        throw httpError(400, `input type ${(input as { type?: string }).type} is not supported`)
      }
    }
    if (qs.length) params.qs = qs.map(f => `(${f})`).join(' AND ')

    return params
  }

  const ioStream = mimeTypeStream(contentType) ?? mimeTypeStream('application/json')

  let lineIndex = 0
  return [
    ioStream.parser(),
    batchStream(200),
    new Transform({
      async transform (lines: Record<string, any>[], encoding, callback) {
        try {
          const results: Record<string, any>[] = new Array(lines.length)
          const queries: Record<string, any>[] = []
          const queriedIndexes: number[] = []
          const lineKeys = lines.map((line, i) => line._key || lineIndex + i)
          lineIndex += lines.length
          for (let i = 0; i < lines.length; i++) {
            try {
              queries.push({ select, sort: bulkSearch.sort, ...paramsBuilder(lines[i]), size: 1 })
              queriedIndexes.push(i)
            } catch (err) {
              results[i] = finalizeResponseLine({}, lineKeys[i], (err as Error).message)
            }
          }
          if (queries.length) {
            let esResponse: any
            try {
              esResponse = await esUtils.multiSearch(es.client, dataset, queries)
            } catch (err) {
              log.warn('master data multi query failed', { code: 'masterdata-multi-query', err })
              throw esUtils.extractedHttpError(esUtils.extractError(err))
            }
            esResponse.responses.forEach((response: any, q: number) => {
              const i = queriedIndexes[q]
              if (response.error) {
                log.error('master data item query failed', { code: 'masterdata-item-query', err: esUtils.extractError(response.error) })
                results[i] = finalizeResponseLine({}, lineKeys[i], esUtils.extractError(response.error).message)
              } else if (response.hits.hits.length === 0) {
                results[i] = finalizeResponseLine({}, lineKeys[i], 'La donnée de référence ne contient pas de ligne correspondante.')
              } else {
                results[i] = finalizeResponseLine(response.hits.hits[0]._source, lineKeys[i])
              }
            })
          }
          for (const result of results) this.push(result)
          callback()
        } catch (err) {
          callback(err as Error)
        }
      },
      objectMode: true
    }),
    ioStream.serializer()
  ]
}

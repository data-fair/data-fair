import { notShelved } from '../../bin/operations.ts'
import config from '#config'
import mongo from '#mongo'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import i18n from 'i18n'
import pump from '../../misc/utils/pipe.ts'
import { Transform, Writable } from 'stream'
import stringify from 'fast-json-stable-stringify'
import { flatten } from 'flat'
import equal from 'deep-equal'
import axios, { privateAxios } from '../../misc/utils/axios.ts'
import { applyPrivateMapping } from '../../misc/utils/private-mapping.ts'
import { fullFilePath, attachmentPath } from './files.ts'
import { readStreams, writeExtendedStreams } from './data-streams.ts'
import * as restDatasetsUtils from './rest.ts'
import * as geoUtils from './geo.ts'
import * as schemaUtils from './data-schema.ts'
import { bulkSearchPromise, bulkSearchStreams } from './master-data.ts'
import taskProgress from './task-progress.ts'
import * as permissionsUtils from '../../misc/utils/permissions.ts'
import { getPseudoSessionState } from '../../misc/utils/users.ts'
import debugLib from 'debug'
import { parseURL } from 'ufo'
import exprEval from '@data-fair/data-fair-shared/expr-eval.js'
import { findAction } from '../../remote-services/operations.ts'
import { getExtensionKey } from '@data-fair/data-fair-shared/utils/extensions.js'
import * as fieldsSniffer from './fields-sniffer.ts'
import { Readable } from 'node:stream'
import { getFlatten } from './flatten.ts'
import type { Dataset, DatasetLine } from '#types'
import { currentIndexShape, type IndexShape } from '../es/operations.ts'
import type { AnyBulkWriteOperation, Document, Filter, WithId } from 'mongodb'
import { isRestDataset } from '#types/dataset/index.ts'
import filesStorage from '#files-storage'
import { readAttachmentContent } from './attachment-content.ts'
import testEvents from '../../misc/utils/test-events.ts'
import { i18nHttpError, noRetryError } from '../../misc/utils/i18n-errors.ts'

export { getExtensionKey } from '@data-fair/data-fair-shared/utils/extensions.js'

const debugMasterData = debugLib('master-data')
const debug = debugLib('extensions')
const debugOverwrite = debugLib('extensions-overwrite')

export const prepareExtensions = (locale: string, extensions: any[], oldExtensions?: any[]) => {
  for (const e of extensions) {
    if (e.type === 'remoteService') {
      const oldExtension = oldExtensions?.find((/** @type {any} */oldE) => oldE.remoteService === e.remoteService && oldE.action === e.action)
      if (oldExtension) {
        if (!equal(oldExtension.select, e.select)) e.needsUpdate = true
        if (!equal(oldExtension.overwrite, e.overwrite)) e.needsUpdate = true
      }
      if (!e.shortId && !e.propertyPrefix) {
        if (oldExtension) {
          // do not reprocess already assigned shortIds / propertyPrefixes to prevent compatibility break
          if (oldExtension.shortId) e.shortId = oldExtension.shortId
          if (oldExtension.propertyPrefix) e.propertyPrefix = oldExtension.propertyPrefix
        } else {
          // only apply to new extensions to prevent compatibility break
          let propertyPrefix = e.action.toLowerCase()
          for (const term of ['masterdata', 'find', 'bulk', 'search']) {
            propertyPrefix = propertyPrefix.replace(term, '')
          }
          for (const char of [':', '-', '.', ' ']) {
            propertyPrefix = propertyPrefix.replace(char, '_')
          }
          if (propertyPrefix.startsWith('post')) propertyPrefix = propertyPrefix.replace('post', '')
          e.propertyPrefix = propertyPrefix.replace(/__/g, '_').replace(/^_/, '').replace(/_$/, '')
          e.propertyPrefix = '_' + e.propertyPrefix

          if (oldExtensions) e.needsUpdate = true

          // TODO: also check if there is a conflict with an existing calculate property ?
        }
      }
    }
    if (e.type === 'exprEval' && e.active) {
      const oldExtension = oldExtensions?.find(oe => oe.type === 'exprEval' && oe.property?.key === e.property?.key)
      if (oldExtensions && (!oldExtension || (oldExtension && oldExtension.active && oldExtension.expr !== e.expr))) {
        e.needsUpdate = true
      }
    }
    if (e.nextUpdate && !e.autoUpdate) {
      delete e.nextUpdate
    }
  }
  const propertyPrefixes = extensions.filter(e => !!e.propertyPrefix).map(e => e.propertyPrefix)
  if (propertyPrefixes.length !== [...new Set(propertyPrefixes)].length) {
    throw httpError(400, i18n.__({ locale, phrase: 'errors.extensionShortIdConflict' }))
  }
}

// Apply an extension to a dataset: meaning, query a remote service in batches
// and add the result either to a "full" file or to the collection in case of a rest dataset
export const compileExpression = exprEval(config.defaultTimeZone).compile
// Resolve each active extension into a "detailed" descriptor that can be consumed
// by ExtensionsStream (loads remoteService + action, prepares input mapping, compiles
// expression, etc.). Throws on configuration errors at the dataset level.
const buildDetailedExtensions = async (dataset: Dataset, extensions: any[]) => {
  const detailedExtensions: any[] = []
  for (const extension of extensions) {
    if (!extension.active) continue
    if (extension.type === 'remoteService') {
      const accessFilter: Filter<WithId<Document>>[] = [{ public: true }]
      accessFilter.push({ privateAccess: { $elemMatch: { type: dataset.owner.type, id: dataset.owner.id } } })
      const remoteService = await mongo.remoteServices.findOne({ id: extension.remoteService, $or: accessFilter })
      if (!remoteService) {
        throw new Error(`Try to apply extension on dataset ${dataset.id} but remote service ${extension.action} was not found.`)
      }
      const action = findAction(remoteService, extension.action)
      if (!action) {
        throw new Error(`Try to apply extension on dataset ${dataset.id} from remote service ${remoteService.id} but action ${extension.action} was not found.`)
      }

      const extensionKey = getExtensionKey(extension)
      const inputMapping = await prepareInputMapping(action, dataset, extensionKey, extension.select)
      const errorKey = action.output.find((o: any) => o.name === '_error') ? '_error' : 'error'
      const idInput = action.input.find((input: any) => input.concept === 'http://schema.org/identifier')
      if (!idInput) throw new Error('A field with concept "http://schema.org/identifier" is required and missing in the remote service action', { cause: action })
      detailedExtensions.push({ ...extension, extensionKey, inputMapping, remoteService, action, errorKey, idInput })
    } else if (extension.type === 'exprEval') {
      const property = dataset.schema?.find(p => p.key === extension.property.key)
      try {
        const evaluate = compileExpression(extension.expr, property)
        detailedExtensions.push({
          ...extension,
          evaluate
        })
      } catch (err: any) {
        throw new Error(`[noretry] failed to parse the expression "${extension.expr}": ${err.message}`)
      }
    }
  }
  return detailedExtensions
}

/**
 * Apply extensions to an in-memory batch of lines. Mutates the lines (enriched
 * fields are added) and surfaces per-row failures via options.onLineError.
 *
 * Used on the REST hot path when at least one extension is `mandatory && active`.
 */
export const extendBatchSync = async (
  dataset: Dataset,
  extensions: any[],
  lines: any[],
  options: { onLineError?: ExtensionLineErrorHandler, onlyEmitChanges?: boolean } = {}
): Promise<any[]> => {
  const detailedExtensions = await buildDetailedExtensions(dataset, extensions)
  if (!detailedExtensions.length) return lines
  const stream = new ExtensionsStream({
    extensions: detailedExtensions,
    dataset,
    onlyEmitChanges: !!options.onlyEmitChanges,
    onLineError: options.onLineError
  })
  stream.buffer = lines.slice()
  await stream.sendBuffer()
  return lines
}

export const extend = async (
  dataset: Dataset,
  extensions: any[],
  updateMode?: 'all' | 'updatedLines' | 'lineIds' | 'updatedExtensions',
  ignoreDraftLimit?: boolean,
  lineIds?: string[],
  simulationLine?: DatasetLine,
  onLineError?: ExtensionLineErrorHandler
) => {
  debugMasterData(`extend dataset ${dataset.id} (${dataset.slug})`, extensions)
  const detailedExtensions = await buildDetailedExtensions(dataset, extensions)
  if (!detailedExtensions.length) {
    debugMasterData('no extension to apply')
    return
  }

  let inputStreams
  const progress = updateMode !== 'lineIds' ? taskProgress(dataset.id, 'extend', 100) : undefined
  await progress?.inc(0)
  if (simulationLine) {
    inputStreams = [Readable.from([simulationLine])]
  } else if (isRestDataset(dataset)) {
    let filter = {}
    if (updateMode === 'updatedLines') filter = { _needsExtending: true }
    else if (updateMode === 'lineIds') filter = { _id: { $in: lineIds } }
    inputStreams = await restDatasetsUtils.readStreams(dataset, filter, progress)
  } else {
    inputStreams = await readStreams(dataset, false, false, ignoreDraftLimit, progress)
  }

  let writeStreams
  if (simulationLine) {
    writeStreams = [new Writable({
      objectMode: true,
      write (extendedLine, encoding, callback) {
        Object.assign(simulationLine, extendedLine)
        callback()
      }
    })]
  } else {
    writeStreams = await writeExtendedStreams(dataset, extensions)
  }

  const filePath = writeStreams[writeStreams.length - 1].path
  let moved = false
  try {
    await pump(
      ...inputStreams,
      new ExtensionsStream({ extensions: detailedExtensions, dataset, onlyEmitChanges: updateMode === 'updatedExtensions', onLineError }),
      ...writeStreams
    )
    if (filePath) {
      await filesStorage.moveFromFs(filePath, fullFilePath(dataset))
      moved = true
    }
  } finally {
    if (filePath && !moved) await filesStorage.removeFile(filePath)
  }

  debug('Extension is over')
}

const applyExtensionResult = (extensionKey: string, overwrittenKeys: string[][], item: any, selectedResult: any, onlyEmitChanges: boolean, separatorOutput: any[]) => {
  let hasChanges = false

  const objValue = (overwrittenKeys.length || separatorOutput.length) ? { ...selectedResult } : selectedResult

  for (const output of separatorOutput) {
    if (typeof objValue[output.name] === 'string') {
      objValue[output.name] = objValue[output.name].split(output['x-separator'].trim()).map((part: any) => part.trim())
    }
  }

  if (overwrittenKeys.length) debugOverwrite('apply overwritten keys to result', selectedResult)
  for (const [name, newKey] of overwrittenKeys) {
    if (onlyEmitChanges && !equal(item[newKey], objValue[name])) hasChanges = true
    item[newKey] = objValue[name]
    delete objValue[name]
  }
  if (overwrittenKeys.length) debugOverwrite('...altered result', selectedResult, item)

  if (onlyEmitChanges && !equal(item[extensionKey], objValue)) hasChanges = true
  item[extensionKey] = objValue

  return hasChanges
}

export type ExtensionLineErrorInfo = {
  extensionType: 'remoteService' | 'exprEval'
  mandatory: boolean
  propertyKey: string
  message: string
}

export type ExtensionLineErrorHandler = (absoluteIndex: number, err: ExtensionLineErrorInfo) => void | Promise<void>

type ExtensionStreamOptions = {
  extensions: any[],
  dataset: Dataset,
  onlyEmitChanges: boolean,
  onLineError?: ExtensionLineErrorHandler
}

// Perform HTTP requests to a remote service to extend data
class ExtensionsStream extends Transform {
  i: number
  dataset: Dataset
  extensions: any[]
  onlyEmitChanges: boolean
  buffer: any[]
  offset = 0
  onLineError?: ExtensionLineErrorHandler
  constructor ({ extensions, dataset, onlyEmitChanges, onLineError }: ExtensionStreamOptions) {
    super({ objectMode: true })
    this.i = 0
    this.dataset = dataset
    this.extensions = extensions
    this.onlyEmitChanges = onlyEmitChanges
    this.buffer = []
    this.onLineError = onLineError
  }

  async transformPromise (item: any) {
    this.i += 1
    this.buffer.push(item)
    if (this.buffer.length >= config.extensionsBatchSize) await this.sendBuffer()
  }

  _transform (item: any, encoding: BufferEncoding, cb: (err?: Error) => void) {
    // use then syntax cf https://github.com/nodejs/node/issues/39535
    this.transformPromise(item).then(() => cb(), cb)
  }

  _flush (cb: (err?: Error) => void) {
    // use then syntax cf https://github.com/nodejs/node/issues/39535
    this.sendBuffer().then(() => cb(), cb)
  }

  async sendBuffer () {
    if (!this.buffer.length) return
    testEvents.emit('extension-inputs', this.buffer.length)

    const changesIndexes = new Set()

    for (const extension of this.extensions) {
      debug(`Send req with ${this.buffer.length} items`)
      if (extension.type === 'remoteService') {
        const overwrittenKeys = []
        if (extension.overwrite) {
          for (const name in extension.overwrite) {
            if (extension.overwrite[name]['x-originalName']) {
              const propKey = fieldsSniffer.escapeKey(extension.overwrite[name]['x-originalName'])
              overwrittenKeys.push([name, propKey])
            }
          }debugOverwrite('apply overwritten key from extension', overwrittenKeys)
        } else {
          debugOverwrite('no extension overwrite to apply')
        }

        const separatorOutput = extension.action.output.filter((o: any) => o['x-separator'])

        // surface a per-row error whether the remote-service result was freshly
        // fetched or replayed from extensions-cache — a cached failure is still a failure
        const reportLineError = async (bufferIndex: number | string, result: any) => {
          if (this.onLineError && result && result[extension.errorKey]) {
            await this.onLineError(this.offset + Number(bufferIndex), {
              extensionType: 'remoteService',
              mandatory: !!extension.mandatory,
              propertyKey: extension.extensionKey,
              message: String(result[extension.errorKey])
            })
          }
        }

        // a mapped url is served by our own infrastructure (private agents), any other one is requested as a public url
        const privateServerUrl = applyPrivateMapping(extension.remoteService.server, config.remoteServicesPrivateMapping)
        const opts: any = {
          method: extension.action.operation.method,
          url: (privateServerUrl ?? extension.remoteService.server) + extension.action.operation.path,
          headers: {
            Accept: 'application/x-ndjson',
            'Content-Type': 'application/x-ndjson'
          },
          params: {},
          responseType: 'text',
          data: ''
        }

        // TODO handle query & cookie header types
        if (extension.remoteService.apiKey && extension.remoteService.apiKey.in === 'header' && extension.remoteService.apiKey.value) {
          opts.headers[extension.remoteService.apiKey.name] = extension.remoteService.apiKey.value
        } else if (config.defaultRemoteKey.in === 'header' && config.defaultRemoteKey.value) {
          opts.headers[config.defaultRemoteKey.name] = config.defaultRemoteKey.value
        }
        if (extension.select && extension.select.length) {
          opts.params.select = extension.select.join(',')
        }
        const inputs: any[] = []
        for (const i in this.buffer) {
          const input = await extension.inputMapping(this.buffer[i])
          input[extension.idInput.name] = i
          inputs.push(input)
        }

        const localMasterData = extension.remoteService.server.startsWith(`${config.publicUrl}/api/v1/datasets/`)
        debug('is extension local ?', localMasterData, extension.remoteService.server, `${config.publicUrl}/api/v1/datasets/`)

        // TODO: no need to use a cache in the special case of a locale master-data dataset ?
        // stringify cannot return undefined here (the input is always an array)
        const inputCacheKeys = inputs.map(input => stringify([input, extension.select || []]))
        const extensionCacheKey = extension.remoteService + '/' + extension.action
        // first get previous results from cache, in bulk: one $in query on the
        // {extensionKey, input} index and one lastUsed bump, instead of one
        // findOneAndUpdate round-trip per line
        const cachedOutputs = new Map<string, any>()
        if (!localMasterData) {
          const usableCacheKeys = inputCacheKeys.filter((_, i) => Object.keys(inputs[i]).length > 1)
          if (usableCacheKeys.length) {
            const cursor = mongo.db.collection('extensions-cache')
              .find({ extensionKey: extensionCacheKey, input: { $in: usableCacheKeys } })
            for await (const cachedValue of cursor) {
              cachedOutputs.set(cachedValue.input, cachedValue.output)
            }
            if (cachedOutputs.size) {
              await mongo.db.collection('extensions-cache')
                .updateMany({ extensionKey: extensionCacheKey, input: { $in: [...cachedOutputs.keys()] } }, { $set: { lastUsed: new Date() } })
            }
          }
        }
        for (let i = 0; i < inputs.length; i++) {
          if (Object.keys(inputs[i]).length === 1) continue
          if (cachedOutputs.has(inputCacheKeys[i])) {
            const output = cachedOutputs.get(inputCacheKeys[i])
            const hasChanges = applyExtensionResult(extension.extensionKey, overwrittenKeys, this.buffer[i], output, this.onlyEmitChanges, separatorOutput)
            if (hasChanges) changesIndexes.add(i)
            await reportLineError(i, output)
          } else opts.data += JSON.stringify(inputs[i]) + '\n'
        }
        if (!opts.data) continue

        // query the missing results using HTTP or request to remote service or local stream to local service
        let data
        if (localMasterData) {
          const masterDatasetId = extension.remoteService.server.replace(`${config.publicUrl}/api/v1/datasets/`, '')
          const pseudoSessionState = getPseudoSessionState(this.dataset.owner, 'extension', '_master-data', 'admin')
          const masterDataset = await mongo.datasets.findOne({ id: masterDatasetId, ...notShelved })
          if (!masterDataset) throw new Error('unknown master dataset ' + masterDatasetId)
          if (!(permissionsUtils.list('datasets', masterDataset, pseudoSessionState) as string[]).includes('readLines')) {
            throw new Error(`[noretry] missing permission on the master dataset "${masterDataset.slug}" (${masterDataset.id})`)
          }
          const bulkSearchId = extension.action.id.replace('masterData_bulkSearch_', '')
          data = await bulkSearchPromise(
            await bulkSearchStreams(masterDataset, 'application/x-ndjson', bulkSearchId, opts.params.select, getFlatten(masterDataset)),
            opts.data
          )
        } else {
          data = (await (privateServerUrl ? privateAxios : axios)(opts)).data
        }
        if (typeof data === 'object') data = JSON.stringify(data) // axios parses the object when there is only one
        const results = data.split('\n').filter((line: string) => !!line).map(JSON.parse)

        const cacheWriteOps: AnyBulkWriteOperation[] = []
        for (const result of results) {
          const selectFields = extension.select || []
          const selectedResult = Object.keys(result)
            .filter(key => ((selectFields.length === 0 && !!this.dataset.schema?.find(p => p.key === extension.extensionKey + '.' + key)) || selectFields.includes(key) || key === extension.errorKey))
            .reduce((a: any, key) => { a[key] = result[key]; return a }, {})

          const i = result[extension.idInput.name]
          if (!localMasterData) {
            cacheWriteOps.push({
              replaceOne: {
                filter: { extensionKey: extensionCacheKey, input: inputCacheKeys[i] },
                replacement: { extensionKey: extensionCacheKey, input: inputCacheKeys[i], lastUsed: new Date(), output: selectedResult },
                upsert: true
              }
            })
          }

          const hasChanges = applyExtensionResult(extension.extensionKey, overwrittenKeys, this.buffer[i], selectedResult, this.onlyEmitChanges, separatorOutput)
          if (hasChanges) changesIndexes.add(i)

          await reportLineError(i, selectedResult)
        }
        // single round-trip for all cache writes of the batch. Ordered, so duplicate
        // inputs within a batch upsert-then-replace sequentially like the per-line
        // writes did (the {extensionKey, input} index is not unique)
        if (cacheWriteOps.length) {
          await mongo.db.collection('extensions-cache').bulkWrite(cacheWriteOps)
        }
      } else if (extension.evaluate && extension.property) {
        for (const i in this.buffer) {
          let value
          try {
            const data = { ...this.buffer[i] }
            // WARNING: this code is duplicated in server/utils/extensions.ts
            for (const prop of this.dataset.schema ?? []) {
              const ext = this.dataset.extensions?.find(e => prop.key.startsWith(getExtensionKey(e) + '.'))
              if (ext) {
                const extKey = getExtensionKey(ext)
                data[extKey] = data[extKey] ? { ...data[extKey] } : {}
                const shortKey = prop.key.replace(extKey + '.', '')
                data[extKey][shortKey] = data[extKey][shortKey] ?? null
              } else {
                // this check is probably only necessary for _updatedAt that is stored as a Date object in rest datasets
                // this should probably be fixed and we should only manipulate iso strings for dates
                if (data[prop.key] instanceof Date) data[prop.key] = data[prop.key].toISOString()
                else data[prop.key] = data[prop.key] ?? null
              }
            }
            value = extension.evaluate(data)
          } catch (err: any) {
            const message = `échec de l'évaluation de l'expression "${extension.expr}" : ${err.message}`
            if (this.onLineError) {
              // exprEval failures are always blocking — like a validation error.
              // The hook collects them per-row so the diagnostic file is exhaustive,
              // and the worker is expected to throw [noretry] at end-of-stream.
              await this.onLineError(this.offset + Number(i), {
                extensionType: 'exprEval',
                mandatory: true,
                propertyKey: extension.property.key,
                message
              })
              // leave the property unset for this row and continue
              continue
            }
            // legacy behavior for callers that did not opt into onLineError: abort the run
            throw new Error(`[noretry] ${message}`)
          }
          if (this.onlyEmitChanges && !equal(this.buffer[i][extension.property.key], value)) {
            changesIndexes.add(i)
          }
          if (value !== null && value !== undefined) {
            this.buffer[i][extension.property.key] = value
          } else {
            delete this.buffer[i][extension.property.key]
          }
        }
      }
    }

    for (const i in this.buffer) {
      if (this.onlyEmitChanges && !changesIndexes.has(i)) continue
      this.push(this.buffer[i])
    }

    this.offset += this.buffer.length
    this.buffer = []
  }
}

// Create a function that will transform items from a dataset into inputs for an action
async function prepareInputMapping (action: any, dataset: Dataset, extensionKey: string, selectFields: string[]) {
  // extendedSchema mutates the dataset (cleanSchema, fixConcepts) — work on a shallow
  // copy of the schema so this is safe when called via commitLines with a cached/proxied
  // dataset (assertImmutable in dev, or any future tightening of the cache contract)
  const datasetCopy = { ...dataset, schema: (dataset.schema ?? []).map((f: any) => ({ ...f })) }
  const schema = await schemaUtils.extendedSchema(mongo.db, datasetCopy)
  const fieldMappings = action.input.map((input: any) => {
    const field = schema.find((f: any) =>
      f['x-refersTo'] === input.concept &&
      f['x-refersTo'] !== 'http://schema.org/identifier' &&
      f.key.indexOf(extensionKey + '.') !== 0
    )
    return field && [field.key, input.name, field]
  }).filter(Boolean)
  // resolved once per extension run, not once per line
  const calculate = fieldMappings.some((mapping: any) => mapping[2]['x-calculated']) ? prepareCalculations(dataset) : null
  return async (item: any) => {
    const mappedItem: any = {}
    // flatten the row lazily: it is only needed when an input value is nested (comes
    // from another extension's result object) or computed by a calculated field — for
    // plain scalar columns (the common case) reading the own property directly avoids
    // a full copy of the row per line
    let flatItem: any = null
    const getFlatItem = () => { flatItem = flatItem ?? flatten<any, any>(item); return flatItem }

    if (calculate) await calculate(getFlatItem())

    for (const mapping of fieldMappings) {
      let val = (flatItem ?? item)[mapping[0]]
      // missing keys and object/array values defer to the flattened view, where they
      // resolve exactly as before (nested value or dropped)
      if (val === undefined || (typeof val === 'object' && val !== null)) val = getFlatItem()[mapping[0]]
      if (val !== undefined && val !== '') mappedItem[mapping[1]] = val
    }
    return mappedItem
  }
}

export const prepareExtensionsSchema = async (schema: any, extensions: any[]) => {
  let extensionsFields: any[] = []
  for (const extension of extensions) {
    if (!extension.active) continue
    if (extension.type === 'remoteService') {
      const remoteService = await mongo.remoteServices.findOne({ id: extension.remoteService })
      if (!remoteService) continue
      const action = findAction(remoteService, extension.action)
      if (!action) continue
      const extensionKey = getExtensionKey(extension)
      const extensionId = `${extension.remoteService}/${extension.action}`
      const selectFields = extension.select || []
      extensionsFields = extensionsFields.concat(action.output
        .filter((output: any) => !!output)
        .filter((output: any) => output.name !== 'error' && output.name !== '_error')
        .filter((output: any) => !output.concept || output.concept !== 'http://schema.org/identifier')
        .filter((output: any) => selectFields.length === 0 || selectFields.includes(output.name))
        .map((output: any) => {
          const overwrite = extension.overwrite?.[output.name] ?? {}
          const key = overwrite['x-originalName'] ? fieldsSniffer.escapeKey(overwrite['x-originalName']) : (extensionKey + '.' + output.name)
          // this is for compatibility, new extensions should always have propertyPrefix
          const originalName = overwrite['x-originalName'] ?? (extension.propertyPrefix ? key : output.name)
          // TODO: use SchemaProperty type
          const field: any = {
            key,
            'x-originalName': originalName,
            'x-extension': extensionId,
            title: output.title || '',
            description: output.description || '',
            type: output.type || 'string'
          }
          // only keep the concept if it does not conflict with existing property
          if (output.concept && !schema.find((f: any) => !f['x-extension'] && f['x-refersTo'] === output.concept)) {
            field['x-refersTo'] = output.concept
          }
          if (output['x-capabilities']) field['x-capabilities'] = output['x-capabilities']
          if (output['x-labels']) field['x-labels'] = output['x-labels']
          if (output['x-separator']) field.separator = output['x-separator']
          return field
        }))
      const errorField = action.output.find((o: any) => o.name === '_error') || action.output.find(o => o.name === 'error')

      extensionsFields.push({
        key: extensionKey + '.' + (errorField ? errorField.name : 'error'),
        type: 'string',
        'x-originalName': (errorField ? errorField.name : 'error'),
        'x-extension': extensionId,
        title: (errorField && errorField.title) || 'Erreur d\'enrichissement',
        description: (errorField && errorField.description) || 'Une erreur lors de la récupération des informations depuis un service distant',
        'x-calculated': true
      })
    } else if (extension.property) {
      // TODO (to be confirmed): `extension.property` is not resynced when the column is edited in the schema
      // (title, description, etc.) — it is a snapshot frozen at creation time, and this only affects calculated
      // columns (exprEval). The live title/description is already preserved from `schema` below (see `if (prop.title)
      // ...`), so it is not blocking on the API side, but storing a duplicated snapshot is a source of confusion.
      // Possible direction: only store { type, key, expr, active } in `extension` and always read from
      // `dataset.schema`. This would impact: validation here, service.js (patch dedup), rest.ts, DatasetExtension
      // types, plus a migration for existing datasets. Likely best done alongside the upcoming refactor that moves
      // calculated column editing directly into the Schema section.
      const existingProperty = schema.find((p: any) => p.key === extension.property.key)
      if (existingProperty && !existingProperty['x-extension']) throw i18nHttpError(400, 'errors.schema.extensionKeyConflict', { key: extension.property.key })
      const fullProperty = existingProperty ? { ...existingProperty } : { ...extension.property }
      fullProperty['x-extension'] = extension.property.key
      extensionsFields.push(fullProperty)
    }
  }
  const newSchema: any[] = []
  for (const prop of schema) {
    if (prop['x-extension']) {
      const newExtProp = extensionsFields.find(f => f.key === prop.key)
      if (newExtProp) {
        if (prop.title) newExtProp.title = prop.title
        if (prop.description) newExtProp.description = prop.description
        if ('x-group' in prop) newExtProp['x-group'] = prop['x-group']
        newSchema.push(newExtProp)
      }
    } else {
      newSchema.push(prop)
    }
  }
  return newSchema.concat(extensionsFields.filter(p => !newSchema.some(p2 => p.key === p2.key)))
}

// check if and extension dosn't have the necessary input
export const checkExtensions = async (schema: any[], extensions: any[] = []) => {
  if (!extensions.some(e => e.active)) return null

  const availableConcepts = new Set(schema.map(prop => prop['x-refersTo']).filter(c => c))
  const previousExtensions = []
  const fullSchema = await prepareExtensionsSchema(schema, extensions)

  for (const extension of extensions) {
    if (!extension.active) continue
    if (geoUtils.schemaHasGeopoint(schema) || geoUtils.schemaHasGeometry(schema)) {
      availableConcepts.add('http://www.w3.org/2003/01/geo/wgs84_pos#lat_long')
    }

    if (extension.type === 'remoteService') {
      const remoteService = await mongo.remoteServices.findOne({ id: extension.remoteService })
      if (!remoteService) throw noRetryError(400, 'errors.extensions.unknownRemoteService', { id: extension.remoteService })
      const action = findAction(remoteService, extension.action)
      if (!action) throw noRetryError(400, 'errors.extensions.unknownAction', { action: `${extension.remoteService} / ${extension.action?.replace('masterData_bulkSearch_', '')}` })
      if (!action.input.find((i: any) => i.concept && availableConcepts.has(i.concept))) {
        throw noRetryError(400, 'errors.extensions.missingConcept', {
          summary: action.summary ?? '',
          concepts: action.input.filter(i => i.concept && i.concept !== 'http://schema.org/identifier').map(i => i.concept).join(', ')
        })
      }
      for (const concept of action.output.map((i: any) => i.concept).filter(Boolean)) availableConcepts.add(concept)
    } else if (extension.property) {
      const availableSchema = await prepareExtensionsSchema(schema, previousExtensions)
      const exprError = exprEval(config.defaultTimeZone).check(extension.expr, availableSchema, fullSchema)
      if (exprError) throw noRetryError(400, 'errors.extensions.invalidCalculatedColumn', { key: extension.property.key, error: exprError })
      const property = schema.find(p => p.key === extension.property.key)
      if (property?.['x-refersTo']) availableConcepts.add(property?.['x-refersTo'])
    }

    previousExtensions.push(extension)
  }
  return null
}

// Prepare a per-line calculated-fields function for a dataset. Everything that only
// depends on the dataset (schema scans, geo concept detection, separator fields) is
// resolved once here instead of once per line — this runs for every line of every
// indexed dataset. The flattened copy of the line is only built when a consumer
// (attachment or geo calculation) actually needs it.
// `shape` is the shape of the index the lines go to: the dataset's current one, or the new one when the
// index is being rebuilt (it decides the layout of the prepared tiles).
export const prepareCalculations = (dataset: Dataset, shape: IndexShape = currentIndexShape(dataset as any)) => {
  const attachmentField = dataset.schema?.find(f => f['x-refersTo'] === 'http://schema.org/DigitalDocument')
  const hasGeopoint = geoUtils.schemaHasGeopoint(dataset.schema)
  const hasGeometry = geoUtils.schemaHasGeometry(dataset.schema)
  const separatorFields = (dataset.schema ?? []).filter(f => f.separator)
  const needsFlatten = !!attachmentField || hasGeopoint || hasGeometry

  return async (item: any): Promise<string | null> => {
    let warning: string | null = null
    const flatItem = needsFlatten ? flatten<any, any>(item, { safe: true }) : null

    // Add base64 content of attachments
    if (attachmentField && flatItem?.[attachmentField.key]) {
      const attachmentValue = flatItem[attachmentField.key]
      const isURL = !!parseURL(attachmentValue).host
      if (!isURL) {
        item._attachment_url = `${config.publicUrl}/api/v1/datasets/${dataset.id}/attachments/${attachmentValue}`
        if (!attachmentField['x-capabilities'] || attachmentField['x-capabilities'].indexAttachment !== false) {
          const result = await readAttachmentContent(filesStorage, attachmentPath(dataset, attachmentValue), config.defaultLimits.attachmentIndexed)
          if (result.raw) item._file_raw = result.raw
          if (result.warning) warning = result.warning
        }
      }
    }

    // calculate geopoint and geometry fields depending on concepts
    if (hasGeopoint) {
      try {
        Object.assign(item, geoUtils.latlon2fields(dataset, flatItem!))
      } catch (err: any) {
        // per-row user content, off by default; the row gets the warning
        debug('failure to parse geopoints', dataset.id, flatItem, err)
        warning = 'Coordonnée géographique non valide - ' + err.message
      }
    } else if (hasGeometry) {
      try {
        Object.assign(item, await geoUtils.geometry2fields(dataset, flatItem!, !!shape.vtPreparedByKey))
      } catch (err: any) {
        debug('failure to parse geometry', dataset.id, flatItem, err)
        warning = 'Géométrie non valide - ' + err.message
      }
    }

    // Pseudo-random number for the _rand sampling sort. Intentionally NOT seeded from the line id:
    // _rand is stored at index time, and pagination tie-breaks on the unique _i, so nothing needs it
    // to be reproducible (a full reindex just reshuffles the random order). This replaces random-seed,
    // whose per-line ARC4 key scheduling was ~69% of the indexing-thread CPU.
    item._rand = Math.floor(Math.random() * 1000000)

    // split the fields that have a separator in their schema
    for (const field of separatorFields) {
      if (typeof item[field.key] === 'string') {
        item[field.key] = item[field.key].split((field.separator as string).trim()).map((part: string) => part.trim())
      }
    }
    return warning
  }
}

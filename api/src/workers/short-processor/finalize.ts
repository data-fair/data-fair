// Finalize dataset for publication
import config from '#config'
import * as esUtils from '../../datasets/es/index.ts'
import { datasetFinalizeDiagnostics } from '../../datasets/es/manage-indices.ts'
import { hasManyQSearchFields, currentIndexShape } from '../../datasets/es/operations.ts'
import { isIgnoredColumnActionable } from '../../datasets/es/diagnose-warnings.ts'
import * as geoUtils from '../../datasets/utils/geo.ts'
import * as datasetUtils from '../../datasets/utils/index.ts'
import { updateStorage } from '../../datasets/utils/storage.ts'
import * as datasetService from '../../datasets/service.ts'
import * as attachmentsUtils from '../../datasets/utils/attachments.ts'
import * as virtualDatasetsUtils from '../../datasets/utils/virtual.ts'
import taskProgress from '../../datasets/utils/task-progress.ts'
import * as restDatasetsUtils from '../../datasets/utils/rest.ts'
import dayjs from 'dayjs'
import mongo from '#mongo'
import * as journals from '../../misc/utils/journals.ts'
import { sendResourceEvent, propagateDataUpdatedToVirtualParents } from '../../misc/utils/notifications.ts'

import debugLib from 'debug'
import { getFlattenNoCache } from '../../datasets/utils/flatten.ts'
import type { DatasetInternal, Nullable, Event } from '#types'
import { isVirtualDataset } from '#types/dataset/index.ts'
import { isRestDataset } from '@data-fair/data-fair-shared/types-utils.ts'
import log from '@data-fair/lib-node/log.js'
import { geoDensity } from '../../datasets/es/geo-density.ts'
import { densityIsFresh } from '../../datasets/utils/geo-density.ts'

export const eventsPrefix = 'finalize'

export default async function (_dataset: DatasetInternal) {
  let dataset = _dataset
  // read before applyPatch, which writes the pass's result (including _partialRestStatus: null) into this object
  const isPartialRestPass = !!dataset._partialRestStatus && isRestDataset(dataset)

  const debug = debugLib(`worker:finalizer:${dataset.id}`)

  const db = mongo.db
  const queryableDataset = { ...dataset }

  const result: Partial<Nullable<DatasetInternal>> = { status: 'finalized', schema: dataset.schema }
  // Intentionally unconditional (no `!dataset.draftReason` guard). applyPatch (below) prefixes keys
  // with `draft.` based on its TARGET's draftReason, which routes this correctly: a plain draft
  // finalize persists `draft._needsHistorizing` (never matched by the relay filter → drafts are NOT
  // historized), while a draft validation patches the published doc → top-level flag → anchored.
  // preserve a caller-provided context (the _restore route rides its 'restore' context through the
  // draft, and a user file upload rides its attributed 'user' context the same way: mergeDraft
  // overlays draft._needsHistorizing onto the working doc — see the draft branch of applyPatch's
  // integrity outbox). The generic worker context is the fallback for genuinely un-attributed
  // pipeline runs (remote-file auto-update, revalidation), NOT for a user-initiated upload
  if (dataset.integrity?.active) result._needsHistorizing = (dataset as any)._needsHistorizing ?? { context: { operation: 'update', origin: 'worker' } }

  debug('prepare extended schema')
  if (isVirtualDataset(dataset)) {
    queryableDataset.descendants = await virtualDatasetsUtils.descendants(dataset)
    // the prepared schema runs extendedSchema itself, then reconciles the calculated fields with
    // the children schemas (e.g. _attachment_url inherits the image concept from a child with
    // attachmentsAsImage) — a plain extendedSchema call would discard that reconciliation.
    // The preparation is pure (fresh field objects): dataset.schema must be reassigned too so
    // the cardinality/enum stamping below (which walks dataset.schema) lands on the objects
    // persisted through result.schema
    const virtualPatch = await virtualDatasetsUtils.prepareVirtualDatasetPatch(dataset)
    dataset.schema = queryableDataset.schema = result.schema = virtualPatch.schema
    if ('attachmentsAsImage' in virtualPatch) {
      result.attachmentsAsImage = virtualPatch.attachmentsAsImage
      if (virtualPatch.attachmentsAsImage) dataset.attachmentsAsImage = queryableDataset.attachmentsAsImage = true
      else {
        delete dataset.attachmentsAsImage
        delete queryableDataset.attachmentsAsImage
      }
    }
  } else {
    // Add the calculated fields to the schema
    queryableDataset.schema = result.schema = await datasetUtils.extendedSchema(db, dataset)
  }
  // record whether the freshly-built index carries the _search catch-all fields.
  // only when an index was actually (re)built: finalize also runs after a partial REST data
  // update (`_partialRestStatus` set, existing index reused) — don't recompute the flag then.
  // virtual datasets have no index of their own — handled below by bubbling up from descendants.
  if (!isVirtualDataset(dataset) && !dataset._partialRestStatus) {
    // classified in the units of the index being described, so the flag can never disagree with
    // the `_search` field actually emitted. Every stamping path persists `_indexShape` before
    // finalize is scheduled, so `dataset` is already stamped here.
    result._esCopyToSearch = hasManyQSearchFields(result.schema, currentIndexShape(dataset))
  }

  const geopoint = geoUtils.schemaHasGeopoint(dataset.schema)
  const geometry = geoUtils.schemaHasGeometry(dataset.schema)

  const dateField = dataset.schema?.find(p => p['x-refersTo'] === 'http://schema.org/Date')
  const startDateField = dataset.schema?.find(f => f['x-refersTo'] === 'https://schema.org/startDate') ?? dateField
  const endDateField = dataset.schema?.find(f => f['x-refersTo'] === 'https://schema.org/endDate') ?? dateField

  // Try to calculate enum values
  const cardinalityProps = (dataset.schema ?? [])
    .filter(prop => !prop['x-calculated'])
    .filter(prop => prop['x-refersTo'] !== 'https://purl.org/geojson/vocab#geometry')
    .filter(prop => prop['x-refersTo'] !== 'http://schema.org/latitude')
    .filter(prop => prop['x-refersTo'] !== 'http://schema.org/longitude')
    .filter(prop => !prop['x-capabilities'] || prop['x-capabilities'].values !== false)

  let nbSteps = cardinalityProps.length + 1
  if (startDateField || endDateField) nbSteps += 1
  if (geopoint || geometry) nbSteps += 1
  const progress = taskProgress(dataset.id, eventsPrefix, nbSteps)
  await progress.inc(0)
  const flatten = getFlattenNoCache(queryableDataset)
  for (const prop of cardinalityProps) {
    debug(`Calculate cardinality of field ${prop.key}`)
    const cardAggResult: any = await esUtils.valuesAgg(queryableDataset, { field: prop.key, agg_size: '0', precision_threshold: 3000 }, null, null, null, flatten, true, '10s')
    prop['x-cardinality'] = cardAggResult.total_values
    debug(`Cardinality of field ${prop.key} is ${prop['x-cardinality']}`)
    delete prop.enum
    // store a list of values if the cardinality is not too large and
    let setEnum = cardAggResult.total_values > 0 && cardAggResult.total_values <= 50
    // cardinality is not too close to overall count
    // also if the cell is not too sparse
    if (setEnum) {
      // this could be merged with the previous call to valuesAgg, but it is better to separate for performance on large datasets
      const valuesAggResult: any = await esUtils.valuesAgg(queryableDataset, { field: prop.key, agg_size: '50', precision_threshold: 0 }, null, null, null, flatten, true, '10s')
      const totalWithValue = valuesAggResult.aggs.reduce((t: number, item: { total: number }) => { t += item.total; return t }, 0)
      // cardinality is not too close to overall count
      if (cardAggResult.total_values > totalWithValue / 2) setEnum = false
      // also if the cell is not too sparse
      if (totalWithValue <= valuesAggResult.total / 5) setEnum = false
      if (setEnum) {
        debug(`Set enum of field ${prop.key}`)
        prop.enum = valuesAggResult.aggs.map(a => {
          if (typeof a.value === 'string' && !!a.value && prop.type === 'string' && prop.format === 'date') {
            return a.value.slice(0, 10)
          }
          if (typeof a.value === 'string') return a.value.trim()
          return a.value
        }).filter(v => Boolean)
      }
    }
    await progress.inc()
  }

  // calculate geographical coverage
  if (geopoint || geometry) {
    debug('calculate bounding ok')
    queryableDataset.bbox = []
    result.bbox = dataset.bbox = (await esUtils.bboxAgg(queryableDataset, {}, true, '10s') as any).bbox
    debug('bounding box ok', result.bbox)
    // geographic density (docs/architecture/map-tiles.md, "Density and prepared tiles"): it moves
    // slowly, so a partial REST finalize recomputes it only when stale (densityIsFresh). Best effort:
    // a failure keeps the previous value and never fails the finalize.
    if (!isPartialRestPass || !densityIsFresh((dataset as DatasetInternal)._geoDensity, queryableDataset.count ?? 0)) {
      try {
        result._geoDensity = await geoDensity(queryableDataset, '10s')
      } catch (err) {
        log.warn('failure to compute the geographic density', { code: 'geo-density-failed', err })
      }
    }
    await progress.inc()
  } else {
    result.bbox = null
    result._geoDensity = null
  }
  result._needsGeoDensity = null

  // calculate temporal coverage
  if (startDateField || endDateField) {
    const promises: Promise<number>[] = []
    if (startDateField) {
      promises.push(esUtils.minAgg(queryableDataset, startDateField.key, {}))
      promises.push(esUtils.maxAgg(queryableDataset, startDateField.key, {}))
    }
    if (endDateField) {
      promises.push(esUtils.minAgg(queryableDataset, endDateField.key, {}))
      promises.push(esUtils.maxAgg(queryableDataset, endDateField.key, {}))
    }
    const limitValues = await Promise.all(promises)
    const timePeriod = limitValues.reduce((a, value) => {
      a.startDate = value > a.startDate ? a.startDate : value
      a.endDate = value > a.endDate ? value : a.endDate
      return a
    }, { startDate: limitValues[0], endDate: limitValues[0] })
    result.timePeriod = {
      startDate: new Date(timePeriod.startDate).toISOString(),
      endDate: new Date(timePeriod.endDate).toISOString()
    }
    await progress.inc()
  }

  const finalizeDiag = await datasetFinalizeDiagnostics(dataset)
  result.esWarning = finalizeDiag.esWarning
  result._esIgnoredKeywordFields = finalizeDiag.ignoredKeywordFields

  const prevIgnored = new Set<string>((dataset as any)._esIgnoredKeywordFields ?? [])
  const actionable = finalizeDiag.ignoredKeywordFields.filter((key: string) => {
    const p = (result.schema ?? dataset.schema ?? []).find((f: any) => f.key === key)
    return p && isIgnoredColumnActionable(p)
  })
  const isNew = actionable.some((k: string) => !prevIgnored.has(k))
  if (actionable.length && isNew) {
    await journals.log('datasets', dataset, {
      type: 'ignored-keyword-values',
      data: `Affected columns: ${actionable.join(', ')}. They contain values longer than 200 characters, silently excluded from exact filtering, sorting and grouping. Check the technical configuration (capabilities) of these columns.`
    } as Event).catch(() => {})
  }

  if (isRestDataset(dataset)) {
    await restDatasetsUtils.configureHistory(dataset)
  }

  result.finalizedAt = (new Date()).toISOString()

  // virtual datasets have to be re-counted here (others were implicitly counted at index step)
  if (isVirtualDataset(dataset)) {
    const descendants = await virtualDatasetsUtils.descendants(dataset, ['dataUpdatedAt', 'dataUpdatedBy', '_esCopyToSearch', '_indexShape'])
    dataset.descendants = descendants
    const lastDataUpdate = descendants.filter(d => !!d.dataUpdatedAt).sort((d1, d2) => d1.dataUpdatedAt! > d2.dataUpdatedAt! ? 1 : -1).pop()
    if (lastDataUpdate) {
      result.dataUpdatedAt = lastDataUpdate.dataUpdatedAt
      result.dataUpdatedBy = lastDataUpdate.dataUpdatedBy
    }
    result._esCopyToSearch = descendants.length > 0 && descendants.every(d => d._esCopyToSearch === true)
    // a virtual dataset queries every descendant index at once, so a shape-gated route is only
    // safe when ALL carry the flag: one legacy child keeps the parent legacy (the exact-match
    // clause's analyzer reference would 400 on it).
    result._indexShape = {
      singleTextField: descendants.length > 0 && descendants.every(d => d._indexShape?.singleTextField === true),
      wordAggField: descendants.length > 0 && descendants.every(d => d._indexShape?.wordAggField === true),
      noNumericText: descendants.length > 0 && descendants.every(d => d._indexShape?.noNumericText === true),
      vtPreparedByKey: descendants.length > 0 && descendants.every(d => d._indexShape?.vtPreparedByKey === true)
    }
    result.count = dataset.count = await esUtils.count(queryableDataset, {})
  }

  if (dataset.draftReason && (dataset as DatasetInternal).validateDraft) {
    const datasetFull = await mongo.datasets.findOne({ id: dataset.id })
    if (!datasetFull) throw new Error('failed to read dataset')
    await datasetService.validateDraft(dataset, datasetFull, result)
    await datasetService.applyPatch(datasetFull, result)
    dataset = datasetFull
  } else {
    if (dataset.isRest && (dataset as DatasetInternal)._partialRestStatus) {
      // dataset was updated while we were finalizing.. keep it as such
      if ((await mongo.datasets.findOne({ id: dataset.id }, { projection: { _partialRestStatus: 1 } }))?._partialRestStatus === 'indexed') {
        result._partialRestStatus = null
      }
    }

    await datasetService.applyPatch(dataset, result)
    // console.log('applied', await collection.findOne({ id: dataset.id }))
  }

  // Remove attachments if the schema does not refer to their existence
  if (!dataset.schema?.find(f => f['x-refersTo'] === 'http://schema.org/DigitalDocument')) {
    await attachmentsUtils.removeAll(dataset)
  }

  if (!dataset.draftReason) {
    await updateStorage(dataset)

    // a partial pass follows line writes: signal them to webhook subscribers only, coalesced,
    // never to stored events nor subscribers (per-write notifications are spam, notifications.md §10)
    if (isPartialRestPass) {
      const options = { i18nKey: 'data-updated-rest', channels: ['webhooks' as const], coalesce: true }
      await sendResourceEvent('datasets', dataset, 'data-fair-worker', 'data-updated', options)
      await propagateDataUpdatedToVirtualParents(dataset, 'data-fair-worker', options)
    }

    // parent virtual datasets have to be re-finalized too
    for await (const virtualDataset of mongo.datasets.find({ 'virtual.children': dataset.id })) {
      await mongo.datasets.updateOne({ id: virtualDataset.id }, { $set: { status: 'indexed' } })
    }

    // trigger auto updates if this dataset is used as a source of extensions
    if (dataset.masterData?.bulkSearchs?.length) {
      const nextUpdate = dayjs().add(config.extensionUpdateDelay, 'seconds').toISOString()
      const cursor = db.collection('datasets').find({
        extensions: { $elemMatch: { active: true, autoUpdate: true, remoteService: 'dataset:' + dataset.id } }
      })
      for await (const extendedDataset of cursor) {
        for (const extension of extendedDataset.extensions) {
          if (extension.active && extension.autoUpdate && extension.remoteService === 'dataset:' + dataset.id) {
            extension.nextUpdate = nextUpdate
          }
        }
        await db.collection('datasets').updateOne({ id: extendedDataset.id }, { $set: { extensions: extendedDataset.extensions } })
      }
    }
  }

  await progress.inc()

  debug('done')
}

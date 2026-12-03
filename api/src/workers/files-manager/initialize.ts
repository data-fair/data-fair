import { notShelved } from '../../bin/operations.ts'
import path from 'path'
import { Readable, Transform, compose } from 'node:stream'
import * as restUtils from '../../datasets/utils/rest.ts'
import * as datasetUtils from '../../datasets/utils/index.ts'
import { updateStorage } from '../../datasets/utils/storage.ts'
import * as datasetsService from '../../datasets/service.ts'
import { getPseudoSessionState } from '../../misc/utils/users.ts'
import * as permissionsUtils from '../../misc/utils/permissions.ts'
import { lsMetadataAttachments, metadataAttachmentPath, lsAttachments, attachmentPath } from '../../datasets/utils/files.ts'
import { applyTransactions } from '../../datasets/utils/rest.ts'
import iterHits from '../../datasets/es/iter-hits.ts'
import taskProgress from '../../datasets/utils/task-progress.ts'
import * as virtualDatasetsUtils from '../../datasets/utils/virtual.ts'
import debugLib from 'debug'
import mongo from '#mongo'
import { getFlattenNoCache } from '../../datasets/utils/flatten.ts'
import type { DatasetInternal, DatasetLineAction, Settings } from '#types'
import { isRestDataset, isVirtualDataset } from '#types/dataset/index.ts'
import filesStorage from '#files-storage'
import { rootSettingsFilter } from '../../settings/operations.ts'
import { compileCustomMetadata } from '../../datasets/utils/custom-metadata.ts'

export const eventsPrefix = 'initialize'

const copiedMetadataKeys = ['summary', 'description', 'license', 'origin', 'image', 'topics', 'keywords', 'searchTerms', 'spatial', 'temporal', 'frequency', 'creator', 'modified', 'customMetadata', 'relatedDatasets'] as const

export default async function (dataset: DatasetInternal) {
  const debug = debugLib(`worker:initializer:${dataset.id}`)

  const patch: Partial<DatasetInternal> = { updatedAt: (new Date()).toISOString() }
  if (dataset.isRest) {
    patch.status = 'analyzed'
  } else if (dataset.isVirtual) {
    patch.status = 'indexed'
  } else if (dataset.loaded) {
    patch.status = 'loaded'
  }

  if (isRestDataset(dataset)) {
    await restUtils.initDataset(dataset)
  }

  if (dataset.initFrom) {
    const pseudoSessionState = getPseudoSessionState(dataset.owner, 'initializer', '_init_from', dataset.initFrom.role, dataset.initFrom.department)
    const parentDataset = await mongo.datasets.findOne({ id: dataset.initFrom.dataset, ...notShelved })
    if (!parentDataset) throw new Error('[noretry] unknown initialization dataset ' + dataset.initFrom.dataset)
    const parentDatasetPermissions = permissionsUtils.list('datasets', parentDataset, pseudoSessionState)
    if (!parentDatasetPermissions.includes('readDescription')) {
      throw new Error(`[noretry] missing permission on the initialization dataset "${parentDataset.slug}" (${parentDataset.id})`)
    }
    const hasAttachments = parentDataset.schema?.find(p => p['x-refersTo'] === 'http://schema.org/DigitalDocument')

    let count = 0
    let attachments: any[] = []
    let metadataAttachments: any[] = []

    if (dataset.initFrom.parts.includes('data')) {
      if (parentDataset.isMetaOnly) {
        throw new Error(`[noretry] the initialization dataset "${parentDataset.slug}" (${parentDataset.id}) only contains metadata, its data cannot be copied`)
      }
      if (!parentDatasetPermissions.includes('readLines')) {
        throw new Error(`[noretry] missing permission on the initialization dataset "${parentDataset.slug}" (${parentDataset.id})`)
      }
      count += parentDataset.count ?? 0

      if (hasAttachments && !parentDatasetPermissions.includes('downloadAttachment')) {
        throw new Error(`[noretry] missing permission on the initialization dataset "${parentDataset.slug}" (${parentDataset.id})`)
      }
      if (hasAttachments) {
        count += attachments.length
        if (!parentDataset.isVirtual) {
          attachments = await lsAttachments(parentDataset)
        }
      }
    }

    if (dataset.initFrom.parts.includes('metadataAttachments')) {
      if (!parentDatasetPermissions.includes('downloadMetadataAttachment')) {
        throw new Error(`[noretry] missing permission on the initialization dataset "${parentDataset.slug}" (${parentDataset.id})`)
      }
      metadataAttachments = await lsMetadataAttachments(parentDataset)
      count += metadataAttachments.length
    }

    const progress = taskProgress(dataset.id, eventsPrefix, count)

    if (dataset.initFrom.parts.includes('schema')) {
      if (dataset.initFrom.parts.includes('extensions')) {
        patch.schema = (parentDataset.schema ?? []).filter(p => !p['x-calculated'] || p['x-extension'])
      } else {
        patch.schema = (parentDataset.schema ?? []).filter(p => !p['x-calculated'] && !p['x-extension'])
      }
      patch.schema = patch.schema.map(p => {
        const newProperty = { ...p }
        delete newProperty.enum
        delete newProperty['x-cardinality']
        const fileProp = parentDataset.file?.schema?.find(fp => fp.key === p.key)
        if (fileProp && dataset.isRest) {
          if (fileProp.dateFormat) newProperty.dateFormat = fileProp.dateFormat
          if (fileProp.dateTimeFormat) newProperty.dateTimeFormat = fileProp.dateTimeFormat
        }
        // the analysis of a file would overwrite the copied type with a narrower detected one
        // (digits in a text column, integers in a number column): force the types that can
        // hold any value the detection could find, the others would lose data and stay detected
        if (!dataset.isRest && !dataset.isVirtual && !newProperty['x-transform']?.type) {
          if ((newProperty.type === 'string' && !newProperty.format) || newProperty.type === 'number') {
            newProperty['x-transform'] = { ...newProperty['x-transform'], type: newProperty.type }
          }
        }
        return newProperty
      })

      // a few extra properties implicitly accompany the schema
      if (parentDataset.primaryKey?.length) patch.primaryKey = parentDataset.primaryKey
      if (parentDataset.attachmentsAsImage) patch.attachmentsAsImage = parentDataset.attachmentsAsImage
      if (parentDataset.timeZone) patch.timeZone = parentDataset.timeZone
      if (parentDataset.projection) patch.projection = parentDataset.projection
      if (parentDataset.conformsTo) patch.conformsTo = parentDataset.conformsTo
    }

    if (dataset.initFrom.parts.includes('extensions')) {
      patch.extensions = parentDataset.extensions
    }
    const metadataParts = copiedMetadataKeys.filter(key => dataset.initFrom!.parts.includes(key))
    if (metadataParts.length) {
      // topics and custom metadata keys are defined in the owner's settings: from another account keep only the known ones
      const sameAccount = parentDataset.owner.type === dataset.owner.type && parentDataset.owner.id === dataset.owner.id
      const settings = sameAccount ? null : await mongo.settings.findOne(rootSettingsFilter(dataset.owner), { projection: { topics: 1, datasetsMetadata: 1 } }) as Settings | null
      for (const key of metadataParts) {
        let value: any = parentDataset[key]
        if (value == null) continue
        if (!sameAccount && key === 'topics') {
          value = value.filter((topic: { id: string }) => settings?.topics?.some(t => t.id === topic.id))
        }
        if (!sameAccount && key === 'customMetadata') {
          // keep the values that fit a definition of the target account
          const validate = compileCustomMetadata(settings?.datasetsMetadata?.custom ?? [])
          value = Object.fromEntries(Object.entries(value).filter(([key, item]) => item != null && validate({ [key]: item })))
        }
        patch[key] = value
      }
    }
    if (dataset.initFrom.parts.includes('metadataAttachments')) {
      for (const metadataAttachment of metadataAttachments) {
        const newPath = metadataAttachmentPath(dataset, metadataAttachment)
        await filesStorage.copyFile(metadataAttachmentPath(parentDataset, metadataAttachment), newPath)
        await progress.inc()
      }
      patch.attachments = parentDataset.attachments
    }

    if (dataset.initFrom.parts.includes('data')) {
      const flatten = getFlattenNoCache(parentDataset)
      if (isVirtualDataset(parentDataset)) {
        // 'owner' is required to resolve the per-descendant attachment paths below
        parentDataset.descendants = await virtualDatasetsUtils.descendants(parentDataset, ['owner'])
      }
      if (isRestDataset(dataset)) {
        // from any kind of dataset to rest: copy data in bulk into the mongodb collection
        const select = (parentDataset.schema ?? []).filter(p => !p['x-calculated'] && !p['x-extension']).map(p => p.key)
        if (hasAttachments && parentDataset.isVirtual) select.push('_attachment_url')
        for await (const hits of iterHits(parentDataset, { size: 1000, select: select.join(',') })) {
          if (hasAttachments && parentDataset.isVirtual) {
            for (const hit of hits) {
              if (hit._source._attachment_url) {
                attachments.push(hit._source._attachment_url)
                delete hit._source._attachment_url
              }
            }
          }
          const transactions: DatasetLineAction[] = hits.map(hit => ({ _action: 'create', _id: hit._id, ...flatten(hit._source) }))
          await applyTransactions(dataset, pseudoSessionState, transactions)
          await progress.inc(transactions.length)
        }
      } else if (parentDataset.file) {
        // from file to file: copy data files
        patch.file = parentDataset.file
        patch.originalFile = parentDataset.originalFile
        patch.status = 'analyzed'
        await filesStorage.copyFile(datasetUtils.originalFilePath(parentDataset), datasetUtils.originalFilePath({ ...dataset, ...patch }))
        if (datasetUtils.originalFilePath(parentDataset) !== datasetUtils.filePath(parentDataset)) {
          await filesStorage.copyFile(datasetUtils.filePath(parentDataset), datasetUtils.filePath({ ...dataset, ...patch }))
        }
        await progress.inc(parentDataset.count)
      } else {
        // from rest or virtual to file: make export and use as data file

        const fileName = parentDataset.slug + '.csv'
        const filePath = path.join(datasetUtils.loadingDir(dataset), fileName)

        // creating empty file before streaming seems to fix some weird bugs with NFS

        let inputStreams
        if (isRestDataset(parentDataset)) inputStreams = await restUtils.readStreams(parentDataset)
        else if (isVirtualDataset(parentDataset)) {
          const select = parentDataset.schema.filter(p => !p['x-calculated'] && !p['x-extension']).map(p => p.key)
          if (hasAttachments && parentDataset.isVirtual) select.push('_attachment_url')
          const iter = iterHits(parentDataset, { size: 1000, select: select.join(',') })
          inputStreams = [
            // tight hwm: see comment at api-compat/ods/index.ts — keep ~1-2 batches in flight
            // rather than the default 16 to bound per-stream retained memory.
            Readable.from(iter, { highWaterMark: 2 }),
            new Transform({
              objectMode: true,
              writableHighWaterMark: 2,
              transform (hits, encoding, callback) {
                for (const hit of hits) {
                  if (hasAttachments && parentDataset.isVirtual && hit._source._attachment_url) {
                    attachments.push(hit._source._attachment_url)
                    delete hit._source._attachment_url
                  }
                  this.push(flatten(hit._source))
                }
                callback()
              }
            })
          ]
        } else {
          throw new Error('dataset cannot be used to init data')
        }
        // when extensions are kept on the target, their columns must be excluded from the
        // intermediate CSV: they'll be (re)computed by the extension step on the new file.
        // otherwise the CSV header contains the x-extension keys, file analysis sees them
        // as empty columns and they collide with the keys the extension would produce.
        const csvSelect = (patch.schema ?? dataset.schema ?? [])
          .filter(p => !p['x-calculated'] && !p['x-extension'])
          .map(p => p.key)
          .join(',')
        const readStream = compose(
          ...inputStreams,
          new Transform({
            objectMode: true,
            async transform (item, encoding, callback) {
              try {
                await progress.inc()
                this.push(item)
                callback()
              } catch (err: any) {
                callback(err)
              }
            }
          }),
          ...(await import('../../datasets/utils/outputs.ts')).csvStreams({ ...dataset, ...patch }, { select: csvSelect })
        )
        await filesStorage.writeStream(readStream, filePath)
        const loadedFileStats = await filesStorage.fileStats(filePath)

        patch.status = 'loaded'
        patch.loaded = {
          dataset: {
            name: fileName,
            size: loadedFileStats.size,
            mimetype: 'text/csv',
            explicitEncoding: 'UTF-8'
          }
        }
      }
    }

    // also copy attachments
    if (attachments.length) {
      for (const attachment of attachments) {
        let relPath = attachment
        let copyPath = attachmentPath(parentDataset, attachment)
        if (isVirtualDataset(parentDataset)) {
          if (!parentDataset.descendants) {
            // 'owner' is required to resolve the per-descendant attachment paths below
            parentDataset.descendants = await virtualDatasetsUtils.descendants(parentDataset, ['owner'])
          }
          const pathParts = new URL(attachment).pathname.split('/')
          const descendant = parentDataset.descendants.find(d => d.id === pathParts[5])
          if (!descendant) continue
          relPath = pathParts.slice(7).join('/')
          copyPath = attachmentPath(descendant, relPath)
        }
        const newPath = attachmentPath(dataset, relPath)
        await filesStorage.copyFile(copyPath, newPath)
        await progress.inc()
      }
    }

    if (dataset.draftReason) {
      const datasetFull = await mongo.db.collection('datasets').findOne({ id: dataset.id })
      const datasetFullPatch: Partial<DatasetInternal> = { initFrom: null }
      // we apply schema not only to the draft but also to the main dataset info so that file validation rules apply correctly
      if (patch.schema) datasetFullPatch.schema = patch.schema
      await datasetsService.applyPatch(datasetFull, datasetFullPatch)
    } else {
      patch.initFrom = null
    }
  }

  // a file dataset changed into a REST dataset (POST /datasets/{id}/type) copied its own lines: its file goes, before the new status makes it look like a file dataset to the workers
  if (dataset.initFrom?.dataset === dataset.id && dataset.file) {
    await mongo.datasets.updateOne({ id: dataset.id }, { $unset: { file: '', originalFile: '' } })
    await filesStorage.removeDir(datasetUtils.dataFilesDir(dataset))
    await filesStorage.removeDir(datasetUtils.loadingDir(dataset))
    delete dataset.file
    delete dataset.originalFile
  }
  await datasetsService.applyPatch(dataset, patch)
  if (!dataset.draftReason) await updateStorage(dataset)
  debug('done')
}

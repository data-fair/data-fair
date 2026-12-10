// convert from tabular data to csv or geographical data to geojson

import path from 'path'
import fs, { ensureFile } from 'fs-extra'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import pump from '../../misc/utils/pipe.ts'
import { compose } from 'node:stream'
import tmp from 'tmp-promise'
import mime from 'mime-types'
import resolvePath from 'resolve-path'
import { displayBytes } from '../../misc/utils/bytes.ts'
import { updateStorage } from '../../datasets/utils/storage.ts'
import * as datasetUtils from '../../datasets/utils/index.ts'
import * as fieldsSniffer from '../../datasets/utils/fields-sniffer.ts'
import * as limits from '../../limits/service.ts'
import * as datasetService from '../../datasets/service.ts'
import { fsyncFile, tmpDir as mainTmpDir } from '../../datasets/utils/files.ts'
import * as i18nUtils from '../../../i18n/utils.ts'
import config from '#config'
import debugLib from 'debug'
import log from '@data-fair/lib-node/log.js'
import type { DatasetInternal, FileDataset } from '#types'
import { mimeTypeStream } from '../../datasets/utils/mime-type-stream.ts'
import { unzipFromStorage, unzipIntoStorage } from '../../misc/utils/unzip.ts'
import { detectEncoding } from '../../misc/utils/detect-encoding.ts'
import filesStorage from '#files-storage'
import { createWriteStream } from 'node:fs'
import { getOgrInputOptions, getOgrEnv } from '../../misc/utils/ogr.ts'
import { findProjection } from '../../projections/registry.ts'
import { MAX_FEATURE_VERTICES } from '../../datasets/utils/geojson-feature-size.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const eventsPrefix = 'normalize'

const csvStringifyOptions = {
  bom: true,
  header: true,
  // quoted_string to prevent bugs with strings containing \r or other edge cases
  quoted_string: true,
  cast: {
    boolean: (value) => {
      if (value) return '1'
      if (value === false) return '0'
      return ''
    }
  }
}

export default async function (dataset: FileDataset) {
  const debug = debugLib(`worker:file-normalizer:${dataset.id}`)
  const originalFilePath = datasetUtils.originalFilePath(dataset)
  const baseName = path.parse(dataset.originalFile.name).name
  await fs.ensureDir(mainTmpDir)
  const tmpDir = (await tmp.dir({ tmpdir: mainTmpDir, unsafeCleanup: true, prefix: 'normalizer-' })).path

  try {
    if (!await filesStorage.fileExists(originalFilePath)) {
      // we should not have to do this
      // this is a weird thing, maybe an unsolved race condition ?
      // let's wait a bit and try again to mask this problem temporarily
      log.error('file missing when normalizer started working ' + originalFilePath, { code: 'normalizer-missing-file' })
      await new Promise(resolve => setTimeout(resolve, 10000))
    }

    let shapefile: string | undefined
    let mapinfo: string | undefined
    if (dataset.originalFile.mimetype === 'application/zip') {
      debug('decompress', dataset.originalFile.mimetype, originalFilePath, tmpDir)
      const files = (await unzipFromStorage(originalFilePath, tmpDir)).filter(p => path.basename(p).toLowerCase() !== 'thumbs.db')
      const filePaths = files.map(f => ({ path: f, parsed: path.parse(f) }))

      // Check if this archive is actually a shapefile or a mapingosource
      const shpFile = filePaths.find(f => f.parsed.ext.toLowerCase().endsWith('.shp'))
      const mapinfoFile = filePaths.find(f => f.parsed.ext.toLowerCase().endsWith('.tab'))
      if (shpFile &&
        filePaths.find(f => f.parsed.name === shpFile.parsed.name && f.parsed.ext.toLowerCase().endsWith('.shx')) &&
        filePaths.find(f => f.parsed.name === shpFile.parsed.name && f.parsed.ext.toLowerCase().endsWith('.dbf'))) {
        shapefile = resolvePath(tmpDir, shpFile.path)
      } else if (mapinfoFile &&
        filePaths.find(f => f.parsed.name === mapinfoFile.parsed.name && f.parsed.ext.toLowerCase().endsWith('.map')) &&
        filePaths.find(f => f.parsed.name === mapinfoFile.parsed.name && f.parsed.ext.toLowerCase().endsWith('.id')) &&
        filePaths.find(f => f.parsed.name === mapinfoFile.parsed.name && f.parsed.ext.toLowerCase().endsWith('.dat'))) {
        mapinfo = resolvePath(tmpDir, mapinfoFile.path)
      } else if (filePaths.length === 1 && datasetUtils.basicTypes.includes(mime.lookup(filePaths[0].parsed.base) as string)) {
        // case of a single data file in an archive
        const filePath = resolvePath(datasetUtils.dataFilesDir(dataset), filePaths[0].parsed.base)
        await filesStorage.moveFromFs(resolvePath(tmpDir, files[0]), filePath)
        dataset.file = {
          name: filePaths[0].parsed.base,
          size: (await filesStorage.fileStats(filePath)).size,
          mimetype: mime.lookup(filePaths[0].parsed.base) as string,
          // zip preserves the original bytes: the encoding detection performed on the compressed
          // archive by the file storer is meaningless, detect from the extracted content instead
          encoding: dataset.originalFile.explicitEncoding ?? detectEncoding(await filesStorage.fileSample(filePath)),
          schema: []
        }
      } else {
        if (await filesStorage.pathExists(datasetUtils.attachmentsDir(dataset))) {
          throw httpError(400, '[noretry] You uploaded a zip file as the main data file, but attachments were also uploaded.')
        }
        // await filesStorage.moveDirFromFs(tmpDir, datasetUtils.attachmentsDir(dataset))
        await unzipIntoStorage(originalFilePath, datasetUtils.attachmentsDir(dataset))
        const csvFilePath = resolvePath(datasetUtils.dataFilesDir(dataset), baseName + '.csv')
        // Either there is a data.csv in this archive and we use it as the main source for data related to the files, or we create it
        const csvContent = 'file\n' + files.map(f => `"${f}"`).join('\n') + '\n'
        await filesStorage.writeString(csvFilePath, csvContent)
        dataset.file = {
          name: path.parse(dataset.originalFile.name).name + '.csv',
          size: (await filesStorage.fileStats(csvFilePath)).size,
          mimetype: 'text/csv',
          encoding: 'utf-8',
          schema: []
        }
        if (!dataset.schema.find(f => f.key === 'file')) {
          const concept = i18nUtils.vocabulary[config.i18n.defaultLocale as 'en' | 'fr']['http://schema.org/DigitalDocument']
          dataset.schema.push({
            key: 'attachment',
            'x-originalName': 'attachment',
            type: 'string',
            title: concept.title,
            description: concept.description,
            'x-refersTo': 'http://schema.org/DigitalDocument'
          })
        }
      }
    }

    if (dataset.originalFile.mimetype === 'application/gzip') {
      const zlib = await import('node:zlib')

      const basicTypeFileName = dataset.originalFile.name.slice(0, dataset.originalFile.name.length - 3)
      const filePath = resolvePath(datasetUtils.dataFilesDir(dataset), basicTypeFileName)
      const readStream = compose((await filesStorage.readStream(originalFilePath)).body, zlib.createGunzip())
      await filesStorage.writeStream(readStream, filePath)
      const stats = await filesStorage.fileStats(filePath)
      dataset.file = {
        name: basicTypeFileName,
        size: stats.size,
        mimetype: mime.lookup(basicTypeFileName) as string,
        // same as the zip case: gzip preserves the original bytes, detect from the extracted content
        encoding: dataset.originalFile.explicitEncoding ?? detectEncoding(await filesStorage.fileSample(filePath)),
        schema: []
      }
    }

    if (datasetUtils.isJsonType(dataset.originalFile.mimetype)) {
      const { stringify: csvStrStream } = await import('csv-stringify')
      const filePath = resolvePath(datasetUtils.dataFilesDir(dataset), baseName + '.csv')
      const readStream = compose(
        (await filesStorage.readStream(originalFilePath)).body,
        mimeTypeStream(dataset.originalFile.mimetype).parser(),
        csvStrStream(csvStringifyOptions)
      )

      await filesStorage.writeStream(readStream, filePath)
      const stats = await filesStorage.fileStats(filePath)
      dataset.file = {
        name: baseName + '.csv',
        size: stats.size,
        mimetype: 'text/csv',
        encoding: 'utf-8',
        schema: []
      }
    } else if (datasetUtils.calendarTypes.has(dataset.originalFile.mimetype)) {
      // TODO : store these file size limits in config file ?
      if (dataset.originalFile.size > config.defaultLimits.maxSpreadsheetSize) {
        throw httpError(400, `[noretry] A file in this format cannot exceed ${displayBytes(config.defaultLimits.maxSpreadsheetSize)}. You can however convert it to CSV with an external tool and upload it again.`)
      }
      const icalendar = await import('../../misc/utils/icalendar.ts')
      const { stringify: csvStrStream } = await import('csv-stringify')

      const { eventsStream, infos } = await icalendar.parse(originalFilePath)
      const filePath = resolvePath(datasetUtils.dataFilesDir(dataset), baseName + '.csv')
      const columns = ['DTSTART', 'DTEND', 'SUMMARY', 'LOCATION', 'CATEGORIES', 'STATUS', 'DESCRIPTION', 'TRANSP', 'SEQUENCE', 'GEO', 'URL']
      const readStream = compose(eventsStream, csvStrStream({ ...csvStringifyOptions, columns }))
      await filesStorage.writeStream(readStream, filePath)
      const stats = await filesStorage.fileStats(filePath)
      dataset.file = {
        name: baseName + '.csv',
        size: stats.size,
        mimetype: 'text/csv',
        encoding: 'utf-8',
        schema: []
      }
      icalendar.prepareSchema(dataset, infos)
      dataset.analysis = { escapeKeyAlgorithm: 'legacy' }
    } else if (datasetUtils.parquetTypes.has(dataset.originalFile.mimetype)) {
      const { parquetToCsv } = await import('../../../../parquet-writer/index.js')
      // parquet needs random access (its schema is in the footer): read a local copy
      const srcFile = await tmp.tmpName({ tmpdir: tmpDir })
      await ensureFile(srcFile)
      await pump((await filesStorage.readStream(originalFilePath)).body, createWriteStream(srcFile))
      await fsyncFile(srcFile)
      const csvFile = await tmp.tmpName({ tmpdir: tmpDir })
      // parquet compresses without practical bound: stop the csv at the storage left to the owner
      const ownerRemaining = (await limits.remaining(dataset.owner)).storage
      const datasetLimit = config.defaultLimits.datasetStorage
      const datasetLimitApplies = datasetLimit !== -1 && (ownerRemaining === -1 || datasetLimit <= ownerRemaining)
      const maxBytes = datasetLimitApplies ? datasetLimit : (ownerRemaining === -1 ? undefined : ownerRemaining)
      let result: Awaited<ReturnType<typeof parquetToCsv>>
      try {
        result = await parquetToCsv(srcFile, csvFile, maxBytes, MAX_FEATURE_VERTICES)
      } catch (err: any) {
        if (err.message?.startsWith('csv output exceeds the size limit')) {
          if (datasetLimitApplies) {
            throw httpError(413, `[noretry] Once converted to CSV, this parquet file exceeds the disk space limit of a dataset (${displayBytes(datasetLimit)}).`)
          }
          throw httpError(429, `[noretry] Once converted to CSV, this parquet file exceeds the remaining storage space (${displayBytes(maxBytes as number)}).`)
        }
        throw httpError(400, `[noretry] Failed to read the parquet file: ${err.message}`)
      }
      // a GeoParquet geometry column is written as GeoJSON, projected like the crs of a geojson file
      if (result.geometryCrs) {
        const projection = findProjection(result.geometryCrs)
        if (!projection) throw httpError(400, `[noretry] The projection ${result.geometryCrs} of the geometry column "${result.geometry}" is not supported.`)
        dataset.projection = { code: projection.code, title: projection.title }
      }
      const filePath = resolvePath(datasetUtils.dataFilesDir(dataset), baseName + '.csv')
      await filesStorage.moveFromFs(csvFile, filePath)
      const stats = await filesStorage.fileStats(filePath)
      dataset.file = {
        name: baseName + '.csv',
        size: stats.size,
        mimetype: 'text/csv',
        encoding: 'utf-8',
        // types declared by the parquet schema, applied over the sniffed ones by analyze-csv
        schema: result.fields.map(f => ({
          key: fieldsSniffer.escapeKey(f.name, dataset.analysis?.escapeKeyAlgorithm),
          'x-originalName': f.name,
          type: f.type,
          ...(f.format && { format: f.format }),
          ...(f.separator && { separator: f.separator }),
          ...(f.name === result.geometry && {
            'x-refersTo': result.geometryCrs ? 'http://data.ign.fr/def/geometrie#Geometry' : 'https://purl.org/geojson/vocab#geometry'
          })
        }))
      }
    } else if (datasetUtils.tabularTypes.has(dataset.originalFile.mimetype)) {
      if (dataset.originalFile.size > config.defaultLimits.maxSpreadsheetSize) {
        throw httpError(400, `[noretry] A file in this format cannot exceed ${displayBytes(config.defaultLimits.maxSpreadsheetSize)}. You can however convert it to CSV with an external tool and upload it again.`)
      }
      const { sheetToCsv } = await import('../../../../xlsx-reader/index.js')
      const tmpFile = await tmp.file({ tmpdir: tmpDir })
      await fs.ensureFile(tmpFile.path)
      await pump((await filesStorage.readStream(originalFilePath)).body, fs.createWriteStream(tmpFile.path))
      await fsyncFile(tmpFile.path)
      const filePath = resolvePath(datasetUtils.dataFilesDir(dataset), baseName + '.csv')
      const csvTmpFile = await tmp.file({ tmpdir: tmpDir })
      await sheetToCsv(tmpFile.path, csvTmpFile.path, dataset.originalFile.normalizeOptions)
      await filesStorage.writeStream(fs.createReadStream(csvTmpFile.path), filePath)
      await csvTmpFile.cleanup()
      const stats = await filesStorage.fileStats(filePath)
      dataset.file = {
        name: path.parse(dataset.originalFile.name).name + '.csv',
        size: stats.size,
        mimetype: 'text/csv',
        encoding: 'utf-8',
        schema: []
      }
      await tmpFile.cleanup()
    } else if (shapefile || mapinfo || datasetUtils.geographicalTypes.has(dataset.originalFile.mimetype)) {
      if (config.ogr2ogr.skip) {
        throw httpError(400, '[noretry] Shapefile files are not supported on this service.')
      }
      if (dataset.originalFile.size > config.defaultLimits.maxSpreadsheetSize) {
        // this rule is deactivated as ogr2ogr actually seems to take a negligible amount of RAM
        // for the transformation we use it for
        // throw httpError(400, `[noretry] A file in this format cannot exceed ${displayBytes(config.defaultLimits.maxSpreadsheetSize)}. You can however convert it to CSV with an external tool and upload it again.`)
      }
      const ogrOptions = ['-lco', 'RFC7946=YES', '-t_srs', 'EPSG:4326', ...getOgrInputOptions({ shapefile, mapinfo, mimetype: dataset.originalFile.mimetype })]
      if (dataset.originalFile.mimetype === 'application/gpx+xml') {
        // specify the layers we want to keep from gpx files (tracks and routes), and rename the output geojson layer
        ogrOptions.push('-nln')
        ogrOptions.push(dataset.id)
        ogrOptions.push('tracks')
        ogrOptions.push('routes')
      }

      const tmpFile = await tmp.tmpName({ tmpdir: tmpDir })
      let srcFile = shapefile ?? mapinfo
      if (!srcFile) {
        srcFile = await tmp.tmpName({ tmpdir: tmpDir })
        await ensureFile(srcFile)
        await pump((await filesStorage.readStream(originalFilePath)).body, createWriteStream(srcFile))
        await fsyncFile(srcFile)
      }
      // using the .shp file instead of the zip seems to help support more shapefiles for some reason
      await execFileAsync('ogr2ogr', ['-f', 'GeoJSON', '-skipfailures', tmpFile, srcFile, ...ogrOptions], {
        env: getOgrEnv(),
        timeout: config.ogr2ogr.timeout,
        maxBuffer: 50 * 1024 * 1024
      })
      const filePath = resolvePath(datasetUtils.dataFilesDir(dataset), baseName + '.geojson')
      await filesStorage.moveFromFs(tmpFile, filePath)
      const stats = await filesStorage.fileStats(filePath)
      dataset.file = {
        name: path.parse(dataset.originalFile.name).name + '.geojson',
        size: stats.size,
        mimetype: 'application/geo+json',
        encoding: 'utf-8',
        schema: []
      }
    }
  } finally {
    if (await fs.exists(tmpDir)) await fs.remove(tmpDir)
  }

  if (!dataset.file) {
    throw httpError(400, `[noretry] The format of this file is not supported (${dataset.originalFile.mimetype}).`)
  }

  dataset.status = 'normalized'

  const patch: Partial<DatasetInternal> = { status: dataset.status, file: dataset.file, schema: dataset.schema }
  if (dataset.timeZone) patch.timeZone = dataset.timeZone
  if (dataset.projection) patch.projection = dataset.projection
  if (dataset.analysis) patch.analysis = dataset.analysis

  await datasetService.applyPatch(dataset, patch)
  if (!dataset.draftReason) await updateStorage(dataset, { checkRemaining: true, esUnavailable: true })
}

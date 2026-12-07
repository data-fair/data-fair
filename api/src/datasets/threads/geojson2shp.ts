import log from '@data-fair/lib-node/log.js'
import { truncateLogValue } from '../../misc/utils/log-fields.ts'
import fs from 'fs-extra'
import _config from 'config'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { spawn } from 'node:child_process'
import { rawEsBuffer2geojson, rawEsBuffer2wkt } from '../../datasets/utils/geo-features.ts'
import tmp from 'tmp-promise'
import { getOgrEnv } from '../../misc/utils/ogr.ts'
import type { ApiConfig } from '#config'

// no #config in this thread: it would validate again what the main process already validated
const config = _config as unknown as ApiConfig

type Params = { geojson?: string, rawBuffers?: Uint8Array[][], bbox?: any, baseName: string, tmpDir: string, dataset?: any }

// format=wkt render (named piscina export sharing this pool, run via { name: 'wkt' }): parse the
// TRANSFERRED raw ES responses (one per chunk of the page) and serialize the page to WKT exactly like geo.result2wkt did on the main
// thread (~220ms of sync CPU for a 10k-polygon page). count + lastHitSort go back so read.ts reproduces
// the exact Link header the buffered path emitted.
export const wkt = ({ rawBuffers }: { rawBuffers: Uint8Array[][] }) => rawEsBuffer2wkt(rawBuffers)

export default async (params: Params) => {
  if (config.ogr2ogr.skip) {
    throw httpError(400, '[noretry] Shapefile files are not supported on this service.')
  }

  // Zero-copy raw-buffer path (mirror of geojson2pbf's rawBuffers branch): the main thread transferred the
  // raw ES response bytes here — parse them, build geojson (rawEsBuffer2geojson is config-free, safe in a
  // worker) then JSON.stringify with bbox appended LAST. This yields a string byte-identical to the old
  // main-thread `JSON.stringify({ ...result2geojson(esResponse, flatten), bbox })`, so ogr2ogr's input (and
  // thus the shapefile) is unchanged.
  let geojsonStr: string
  if (params.rawBuffers) {
    // shapefile has no list field type (GDAL >= 3.13 aborts on it): join multi-valued columns with their separator
    const { geojson } = rawEsBuffer2geojson(params.rawBuffers, params.dataset, false)
    geojson.bbox = params.bbox // appended LAST — matches the old main-thread key order (type/total/features/bbox)
    geojsonStr = JSON.stringify(geojson)
  } else {
    geojsonStr = params.geojson as string
  }

  const tmpD = (await tmp.tmpName({ prefix: 'geojson2shp-', tmpdir: params.tmpDir }))
  await fs.ensureDir(tmpD)
  const tmpFile = `${tmpD}/${params.baseName}.shz`

  const opts: string[] = [
    '-if', 'GeoJSON',
    '-lco', 'ENCODING=UTF-8',
    '-f', 'ESRI Shapefile', tmpFile,
    // read from stdin
    // we also tried to write to stdout but it doesn't work as shapefile output is not sequential
    '/vsistdin/'
  ]

  const ogr = spawn('ogr2ogr', opts, { env: getOgrEnv() })
  return await new Promise((resolve, reject) => {
    ogr.stderr.on('data', (data) => {
      log.warn('geojson2shp stderr', { code: 'geojson2shp-stderr', stderr: truncateLogValue(data.toString()) })
    })
    ogr.on('close', async (code) => {
      if (code === 0) {
        try {
          resolve(await fs.readFile(tmpFile))
        } catch (err) {
          reject(err)
        }
      } else {
        reject(new Error(`ogr2ogr exited with code ${code}`))
      }
      try {
        await fs.remove(tmpD)
      } catch (err) {}
    })
    ogr.stdin.write(geojsonStr)
    ogr.stdin.end()
  })
}

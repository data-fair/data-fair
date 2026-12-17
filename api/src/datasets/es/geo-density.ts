import config from '#config'
import es from '#es'
import { aliasName } from './commons.ts'
import { type EsAbortContext, timedEsCall } from './abort.ts'
import { densityAggs, densityFromAggs, type GeoDensity } from '../utils/geo-density.ts'

// count: the line count the density was computed on (see densityIsFresh)
export type StoredGeoDensity = GeoDensity & { computedAt: string, count: number }

// One request, one geotile_grid per zoom (utils/geo-density.ts). About 0.2 s of ES time per million
// documents (measured, see docs/architecture/map-tiles.md): run at finalize after the bbox, with the
// same short timeout and partial results allowed.
export const geoDensity = async (dataset: any, timeout: string = '10s', abortContext?: EsAbortContext): Promise<StoredGeoDensity> => {
  const maxPageSize: number = config.elasticsearch.maxPageSize
  const count: number = dataset.count ?? 0
  const esResponse: any = await timedEsCall(abortContext, () => es.client.search({
    index: aliasName(dataset),
    size: 0,
    track_total_hits: false,
    aggs: densityAggs(count, maxPageSize) as any,
    timeout,
    allow_partial_search_results: true
  }, abortContext))
  return { ...densityFromAggs(esResponse.aggregations ?? {}, maxPageSize), computedAt: new Date().toISOString(), count }
}

import crypto from 'crypto'
import config from '#config'
import es from '#es'
import * as datasetUtils from '../utils/index.ts'
import { aliasName } from './commons.ts'
import { aliasIndices, aliasSwitchActions, buildIndexMappings, currentIndexShape, NEW_INDEX_SHAPE, textAnalyzers, type IndexShape } from './operations.ts'
import { computeFinalizeWarnings, pickPrimaryCode, computeIgnoredKeywordFields, recommendedNbShards, type WarningCode } from './diagnose-warnings.ts'
import log from '@data-fair/lib-node/log.js'
import debugModule from 'debug'

const debug = debugModule('manage-indices')

/**
 * Build the ES index definition (settings + mappings) of a dataset.
 *
 * `shape` defaults to the dataset's CURRENT index shape, which keeps that index homogeneous: a
 * column added to a legacy index is emitted legacy-shaped. Only a fresh index passes NEW_INDEX_SHAPE.
 */
export const indexDefinition = async (dataset: any, shape: IndexShape = currentIndexShape(dataset)) => {
  const body = JSON.parse(JSON.stringify(indexBase(dataset)))
  const jsProps = await datasetUtils.extendedSchema(null, dataset, false)
  const analyzers = textAnalyzers(config.elasticsearch.defaultAnalyzer)
  body.mappings.properties = buildIndexMappings(dataset, jsProps, analyzers, shape).properties
  return body
}

export function indexPrefix (dataset: any) {
  return `${config.indicesPrefix}-${dataset.id}-${crypto.createHash('sha1').update(dataset.id).digest('hex').slice(0, 12)}`
}

const primaryStoreSize = async (dataset: any): Promise<number> => {
  try {
    const indices = await es.client.cat.indices({ index: aliasName({ ...dataset, draftReason: null }), format: 'json', bytes: 'b', h: 'pri.store.size' })
    return Number(indices[0]?.['pri.store.size']) || 0
  } catch (err: any) {
    if (err.statusCode !== 404) throw err
    return 0
  }
}

// a fresh index always carries the new shape; the caller MUST persist `_indexShape:
// NEW_INDEX_SHAPE` once the index is in use (switchAlias) or the stamp and the mapping disagree
// `bulkLoad`: the index is about to receive a full reindex, before any alias points to it. It is
// created without replicas nor periodic refresh, which roughly halves the write load of the cluster
// and avoids small segments, as elasticsearch advises for bulk loads. The caller MUST call
// endBulkLoad before switchAlias.
export const initDatasetIndex = async (dataset: any, { bulkLoad = false } = {}) => {
  const tempId = `${indexPrefix(dataset)}-${Date.now()}`
  const body = await indexDefinition(dataset, NEW_INDEX_SHAPE)
  // a rebuild also weighs the production index, often heavier than the CSV-equivalent indexed size
  body.settings.index.number_of_shards = recommendedNbShards(dataset, await primaryStoreSize(dataset), config.elasticsearch.maxShardSize)
  if (bulkLoad) {
    body.settings.index.number_of_replicas = 0
    body.settings.index.refresh_interval = '-1'
  }
  const res = await es.client.indices.create({
    index: tempId,
    body,
    timeout: '60s'
  })
  if (!res.acknowledged) throw new Error('failed to get cluster acknowledgement after creating index ' + tempId)
  return tempId
}

// this method will routinely throw errors
// we just try in case elasticsearch considers the new mapping compatible
// so that we might optimize and reindex only when necessary
// NB: both definitions below use the default shape, i.e. each dataset's own `_indexShape` — so
// callers must pass a dataset object that actually carries it.
export const updateDatasetMapping = async (dataset: any, oldDataset?: any) => {
  const index = aliasName(dataset)
  const newMapping = (await indexDefinition(dataset)).mappings
  if (oldDataset) {
    // new inner fields do not trigger an error in ES but they are ignored if we don't fully reindex
    const oldMapping = (await indexDefinition(oldDataset)).mappings
    for (const key of Object.keys(oldMapping.properties)) {
      const oldProperty = oldMapping.properties[key]
      const newProperty = newMapping.properties[key]
      if (newProperty && newProperty.fields) {
        for (const innerKey of Object.keys(newProperty.fields)) {
          if (!(oldProperty.fields && oldProperty.fields[innerKey])) {
            throw new Error(`the inner field ${key}/${innerKey} is added, simple mapping update will not work`)
          }
        }
      }
      // copy_to is not updatable on an existing field, and existing rows are not re-copied;
      // a changed copy_to (e.g. the dataset dropping below the "wide" threshold) only takes
      // effect on a full reindex -> force one
      if (newProperty && JSON.stringify([].concat(oldProperty.copy_to ?? []).sort()) !== JSON.stringify([].concat(newProperty.copy_to ?? []).sort())) {
        throw new Error(`the copy_to of field ${key} changed, simple mapping update will not work`)
      }
    }
    // a freshly-added column carrying a copy_to (e.g. crossing the "wide" threshold by adding columns)
    // is not in the loop above, so also force a reindex whenever the _search catch-all field appears.
    // Both sides are classified in the units of the index being patched, so this observes a real
    // crossing (see hasManyQSearchFields).
    if (newMapping.properties._search && !oldMapping.properties._search) {
      throw new Error('the _search catch-all field is added, simple mapping update will not work')
    }
  }
  const res = await es.client.indices.putMapping({
    index,
    body: newMapping,
    timeout: '60s'
  })
  if (!res.acknowledged) throw new Error('failed to get cluster acknowledgement after updating index mapping ' + index)
}

// the indices an alias references, [] when it does not exist (see aliasIndices)
const readAliasIndices = async (alias: string) => {
  return aliasIndices(await es.client.cat.aliases({ name: alias, format: 'json', h: 'alias,index' }) as any[], alias)
}

const getAliases = async (dataset: any) => ({
  prodIndices: await readAliasIndices(aliasName({ ...dataset, draftReason: null })),
  draftIndices: await readAliasIndices(aliasName({ ...dataset, draftReason: true }))
})

// back to the settings of a searched index after a bulk load (see initDatasetIndex): the replicas
// are rebuilt in the background, the primaries serve the searches meanwhile
export const endBulkLoad = async (index: string) => {
  const res = await es.client.indices.putSettings({
    index,
    // null resets to the default, which keeps the search-idle optimization an explicit '1s' would
    // disable; the client types do not allow it
    settings: { index: { number_of_replicas: config.elasticsearch.nbReplicas, refresh_interval: null as unknown as string } },
    timeout: '60s'
  })
  if (!res.acknowledged) throw new Error('failed to get cluster acknowledgement after restoring the settings of index ' + index)
  await es.client.indices.refresh({ index })
}

// deletion failures can happen during ES snapshots
// it is acceptable to tolerate these errors, log them and do some cleanup later
// (the hourly sweep of orphan indices deletes what is left)
export const safeDeleteIndex = async (index: any) => {
  try {
    await es.client.indices.delete({ index })
  } catch (err) {
    log.error('failed to delete an elasticsearch index', { code: 'es-delete-index', err })
  }
}

// delete indices and aliases of a dataset
export const deleteIndex = async (dataset: any) => {
  const { prodIndices } = await getAliases(dataset)

  if (dataset.draftReason) {
    // in case of a draft dataset, delete all indices not used by the production alias
    const previousIndices = await es.client.indices.get({ index: `${indexPrefix(dataset)}-*`, ignore_unavailable: true })
    for (const index in previousIndices) {
      if (prodIndices.includes(index)) continue
      await safeDeleteIndex(index)
    }
  } else {
    await safeDeleteIndex(`${indexPrefix(dataset)}-*`)
  }
}

// replace the index referenced by a dataset's alias
// (`alsoRemove`: alias removals made in the same atomic update)
export const switchAlias = async (dataset: any, tempId: any, alsoRemove: { alias: string, index: string }[] = []) => {
  const name = aliasName(dataset)
  debug(`switch dataset index alias ${name} -> ${tempId}`)
  // removing with index=* seems to create strange behaviors when other indices have some operations
  await updateAliases(name, tempId, aliasSwitchActions(name, await readAliasIndices(name), tempId, alsoRemove))

  // the alias must reference tempId alone: an index the read above missed (or that got the alias in
  // between) is still referenced next to it, its lines then returned twice by every search. The
  // orphan sweep never sees it (it has an alias): removed now by a second update, a remove that finds
  // no alias is ignored.
  const leftover = aliasSwitchActions(name, await readAliasIndices(name), tempId)
  if (leftover.length) {
    log.warn('elasticsearch alias still referenced other indices after its switch, removing them', { code: 'es-alias-leftover', name, tempId, actions: leftover })
    await updateAliases(name, tempId, leftover)
  }

  await clearAliases(dataset)
}

const updateAliases = async (name: string, tempId: string, actions: ReturnType<typeof aliasSwitchActions>) => {
  if (!actions.length) return
  let res
  try {
    res = await es.client.indices.updateAliases({
      body: { actions },
      timeout: '60s'
    })
  } catch (err) {
    log.error('failed to replace index alias', { code: 'es-replace-alias', name, tempId, err })
    throw new Error('[noretry] failed to replace index alias')
  }
  if (!res.acknowledged) throw new Error('[noretry] failed to get cluster acknowledgement after updating aliases ' + name)
}

// Best effort, never fails the task: delete the indices of this dataset referenced by neither the
// draft nor the production alias, to free their space now. What it leaves (a failed delete, an
// unexpected alias state) is deleted by the hourly sweep of orphan indices once 24h old.
const clearAliases = async (dataset: any) => {
  try {
    const { prodIndices, draftIndices } = await getAliases(dataset)
    debug('full aliases after update', prodIndices, draftIndices)
    // the alias just switched is missing from the read: deleting from it could hit the index in use
    if (!(dataset.draftReason ? draftIndices : prodIndices).length) {
      log.warn('elasticsearch alias missing right after its switch, its old indices are left to the orphan sweep', { code: 'es-clear-aliases', datasetId: dataset.id })
      return
    }
    const indices = await es.client.indices.get({ index: `${indexPrefix(dataset)}-*`, ignore_unavailable: true })
    for (const index in indices) {
      if (prodIndices.includes(index)) continue
      if (draftIndices.includes(index)) continue
      debug('remove index not referenced by an alias', index)
      await safeDeleteIndex(index)
    }
  } catch (err) {
    log.warn('failed to clear the old elasticsearch indices of a dataset, left to the orphan sweep', { code: 'es-clear-aliases', datasetId: dataset.id, err })
  }
}

// move an index from the draft alias to the production alias
export const validateDraftAlias = async (dataset: any) => {
  debug('validate draft alias of dataset', dataset.id)
  let { draftIndices } = await getAliases(dataset)
  if (draftIndices.length !== 1) {
    await new Promise(resolve => setTimeout(resolve, 2000))
    // I don't really understand why but it seems like wa have some consistency issues where draftAlias is not always immediately available
    draftIndices = (await getAliases(dataset)).draftIndices
    if (draftIndices.length !== 1) {
      throw new Error('[noretry] no draft alias to validate')
    }
  }
  debug('existing draft alias', draftIndices)

  // the draft alias is removed in the same update that adds the production one: removed alone first,
  // a crash in between would leave the validated index referenced by no alias, swept as an orphan
  const draftIndex = draftIndices[0]
  await switchAlias({ ...dataset, draftReason: null }, draftIndex, [{ alias: aliasName({ ...dataset, draftReason: true }), index: draftIndex }])
}

// exported so raw-ES test fixtures (e.g. the mixed-shape fleet harness) can derive real index
// settings without hand-copying the analyzer/filter definitions.
export const indexBase = (dataset: any) => {
  const indexSettings: any = {
    'mapping.total_fields.limit': 3000,
    number_of_shards: recommendedNbShards(dataset, 0, config.elasticsearch.maxShardSize),
    number_of_replicas: config.elasticsearch.nbReplicas
  }
  // used for testing
  if (process.env.READ_ONLY_ES_INDEX === 'true') {
    indexSettings['blocks.read_only_allow_delete'] = true
  }
  return {
    settings: {
      index: indexSettings,
      analysis: {
        normalizer: {
          // sorting ignores case and diacritics variations
          insensitive_normalizer: {
            type: 'custom',
            filter: ['lowercase', 'asciifolding']
          }
        },
        filter: {
          french_elision: {
            type: 'elision',
            articles_case: true,
            articles: [
              'l', 'm', 't', 'qu', 'n', 's',
              'j', 'd', 'c', 'jusqu', 'quoiqu',
              'lorsqu', 'puisqu'
            ]
          },
          french_stop: {
            type: 'stop',
            stopwords: '_french_'
          },
          french_stemmer: {
            type: 'stemmer',
            language: 'light_french'
          }
        },
        analyzer: {
          // copy of https://www.elastic.co/guide/en/elasticsearch/reference/current/analysis-lang-analyzer.html#french-analyzer
          // but insensitive to diacritics
          custom_french: {
            tokenizer: 'standard',
            filter: [
              'french_elision',
              'lowercase',
              'french_stop',
              'french_stemmer',
              'asciifolding'
            ]
          },
          // index-time analyzer of the new-shape single `.text` field: every token indexed as BOTH
          // its original form and its stem at the same position (Lucene keyword_repeat pattern).
          // Filter order is load-bearing, do not reorder: keyword_repeat must precede the stemmer
          // (which skips the keyword-marked copy), remove_duplicates must follow it (collapses the
          // pair when stemming was a no-op), asciifolding runs last as in custom_french.
          custom_french_repeat: {
            tokenizer: 'standard',
            filter: [
              'french_elision', 'lowercase', 'keyword_repeat',
              'french_stop', 'french_stemmer', 'remove_duplicates', 'asciifolding'
            ]
          },
          // exact-side of the boost clause: same normalization as the indexed ORIGINAL tokens, no
          // stemming, no stopword removal. NEVER replace with bare 'standard' — it does not fold,
          // so accented query terms would miss the folded postings.
          custom_french_exact: {
            tokenizer: 'standard',
            filter: ['french_elision', 'lowercase', 'asciifolding']
          }
        }
      }
    },
    mappings: { dynamic: 'strict' }
  }
}

export const datasetInfos = async (dataset: any) => {
  if (dataset.isVirtual) return {}
  // const indices = await client.indices.get({index: `${indexPrefix(dataset)}-*`})
  const indices = await es.client.cat.indices({
    index: `${indexPrefix(dataset)}-*`,
    format: 'json',
    bytes: 'b',
    h: 'health,status,index,uuid,pri,rep,docs.count,docs.deleted,store.size,pri.store.size,pri.segments.count'
  })
  for (const index of indices) {
    index.definition = (await es.client.indices.get({ index: index.index }))[index.index]
  }
  let alias
  try {
    alias = await es.client.indices.getAlias({ index: aliasName(dataset) })
  } catch (err) {
    if (err.statusCode !== 404) throw err
  }
  const aliasedIndexName = Object.keys(alias ?? {})[0]
  const index = indices.find(index => index.index === aliasedIndexName)
  let ignoredFields: string[] = []
  if (index) {
    try {
      const ignoredRes: any = await es.client.search({
        index: aliasName(dataset),
        size: 0,
        aggs: { ignored: { terms: { field: '_ignored', size: 200 } } }
      })
      ignoredFields = (ignoredRes.aggregations?.ignored?.buckets ?? []).map((b: any) => b.key)
    } catch { /* best-effort diagnostic — never fail datasetInfos over it */ }
  }
  return {
    aliasName: aliasName(dataset),
    indexPrefix: indexPrefix(dataset),
    indices,
    alias,
    index,
    ignoredFields
  }
}

export const datasetFinalizeDiagnostics = async (dataset: any): Promise<{ esWarning: WarningCode | null, ignoredKeywordFields: string[] }> => {
  if (dataset.isVirtual || dataset.isMetaOnly || dataset.status === 'draft' || dataset.status === 'error') {
    return { esWarning: null, ignoredKeywordFields: [] }
  }
  const esInfos = await datasetInfos(dataset)
  return {
    esWarning: pickPrimaryCode(computeFinalizeWarnings(dataset, esInfos, config.elasticsearch)),
    ignoredKeywordFields: computeIgnoredKeywordFields(dataset, esInfos)
  }
}

// kept for any caller that only needs the primary code
export const datasetWarning = async (dataset: any): Promise<WarningCode | null> => (await datasetFinalizeDiagnostics(dataset)).esWarning

// Lightweight standalone helper for backfill: runs only the _ignored terms agg, no heavier index-metadata fetches.
// Returns [] only for genuine missing-index errors (404 / index_not_found_exception) so the backfill
// can safely mark the dataset as processed. Any other error (transient ES failure, etc.) is re-thrown
// so the upgrade script's per-dataset handler logs+skips it, leaving _esIgnoredKeywordFields unset
// for a retry on the next deploy.
export const getIgnoredKeywordFields = async (dataset: any): Promise<string[]> => {
  if (dataset.isVirtual) return []
  try {
    const res: any = await es.client.search({
      index: aliasName(dataset),
      size: 0,
      aggs: { ignored: { terms: { field: '_ignored', size: 200 } } }
    })
    const ignoredFields = (res.aggregations?.ignored?.buckets ?? []).map((b: any) => b.key)
    return computeIgnoredKeywordFields(dataset, { ignoredFields })
  } catch (err: any) {
    // 404 / index_not_found_exception: the index doesn't exist yet — treat as no ignored fields
    if (err?.meta?.statusCode === 404 || err?.statusCode === 404) return []
    throw err
  }
}

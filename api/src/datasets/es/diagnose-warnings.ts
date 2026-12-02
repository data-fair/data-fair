// Pure functions only. No es client / mongo / node-config imports here.
// Inputs: a dataset object, the esInfos snapshot returned by manage-indices.datasetInfos(),
// and the relevant elasticsearch config subtree. Outputs: a Warning[].

import { hasManyQSearchFields, currentIndexShape, isLengthLimitedKeyword, hasCapability, classifyIndex, ORPHAN_INDEX_GRACE_MS, type IndexState } from './operations.ts'

export type WarningSeverity = 'info' | 'warning' | 'error'

export type WarningCode =
  | 'MissingIndex'
  | 'IndexHealthRed'
  | 'MissingIndexSettings'
  | 'IgnoredKeywordValues'
  | 'ShardingRecommended'
  | 'MissingSearchOnWide'
  | 'MappingNearLimit'
  | 'ReplicaDrift'
  | 'HighSegmentCount'
  | 'LargeDeletedDocsRatio'
  | 'ShardSizeOutOfBand'
  | 'OrphanIndices'

export interface Warning {
  code: WarningCode
  severity: WarningSeverity
  message: string
  details?: Record<string, unknown>
}

export interface DiagnoseThresholds {
  segmentsPerShardWarn: number
  deletedRatioWarn: number
  mappingFieldsLimitWarn: number
  minShardSize: number
}

export interface DiagnoseConfig {
  nbReplicas: number
  maxShardSize: number
  diagnose: DiagnoseThresholds
}

// Highest-priority code first. Used by pickPrimaryCode and also drives the order
// in which the rich list of warnings is returned to the caller.
export const WARNING_PRIORITY: readonly WarningCode[] = [
  'MissingIndex',
  'IndexHealthRed',
  'MissingIndexSettings',
  'IgnoredKeywordValues',
  'ShardingRecommended',
  'MissingSearchOnWide',
  'MappingNearLimit',
  'ReplicaDrift',
  'HighSegmentCount',
  'LargeDeletedDocsRatio',
  'ShardSizeOutOfBand',
  'OrphanIndices'
] as const

// Schema columns (length-limited keyword) that ES actually dropped values from — detected via the
// `_ignored` metadata field (collected into esInfos.ignoredFields). The main keyword field is `key`;
// its case-insensitive twin is `key.keyword_insensitive`; either appearing means the column truncated.
// Includes wildcard-capable columns (their queries still need routing to `.wildcard`).
export const computeIgnoredKeywordFields = (dataset: any, esInfos: any): string[] => {
  const ignored = new Set<string>(esInfos?.ignoredFields ?? [])
  if (!ignored.size) return []
  return (dataset?.schema ?? [])
    .filter((p: any) => isLengthLimitedKeyword(p) && (ignored.has(p.key) || ignored.has(p.key + '.keyword_insensitive')))
    .map((p: any) => p.key)
}

// A flagged column is worth warning about when truncation actually breaks an operation it still
// offers. The `.wildcard` routing repairs exact/existence/prefix/range filtering, but it does NOT
// repair sorting or grouping — those read the truncated keyword / keyword_insensitive fields. So a
// column is "actionable" when it lacks a wildcard alternative (filtering still degraded) OR still
// advertises the sort/group capabilities (`values`) or case-insensitive sort (`insensitive`).
export const isIgnoredColumnActionable = (prop: any): boolean =>
  !hasCapability(prop, 'wildcard') || hasCapability(prop, 'values') || hasCapability(prop, 'insensitive')

const skipDataset = (dataset: any): boolean => {
  if (!dataset) return true
  if (dataset.isVirtual || dataset.isMetaOnly) return true
  return false
}

const sortByPriority = (warnings: Warning[]): Warning[] => {
  return [...warnings].sort((a, b) =>
    WARNING_PRIORITY.indexOf(a.code) - WARNING_PRIORITY.indexOf(b.code)
  )
}

// the only sizing formula: a diagnostic differing from initDatasetIndex would never clear on reindex
export const recommendedNbShards = (dataset: any, priStoreSize: number, maxShardSize: number): number => {
  return Math.max(1, Math.ceil(Math.max(dataset.storage?.indexed?.size || 0, priStoreSize) / maxShardSize))
}

const finalizeChecks = (dataset: any, esInfos: any, config: DiagnoseConfig): Warning[] => {
  const warnings: Warning[] = []

  if (!esInfos.index) {
    warnings.push({
      code: 'MissingIndex',
      severity: 'error',
      message: 'no Elasticsearch index found for this dataset'
    })
    return warnings
  }

  if (esInfos.index.health === 'red') {
    warnings.push({
      code: 'IndexHealthRed',
      severity: 'error',
      message: 'index health is red'
    })
  }

  const indexSettings = esInfos.index.definition?.settings?.index
  if (!indexSettings?.number_of_shards) {
    warnings.push({
      code: 'MissingIndexSettings',
      severity: 'error',
      message: 'index settings (number_of_shards) are missing'
    })
    return warnings
  }

  const currentNbShards = Number(indexSettings.number_of_shards)
  // `_cat/indices` answers null when primaries are unavailable, and Number(null) would read as empty
  const priStoreSize = esInfos.index['pri.store.size']
  if (priStoreSize !== undefined && priStoreSize !== null) {
    const recommended = recommendedNbShards(dataset, Number(priStoreSize), config.maxShardSize)
    if (currentNbShards !== recommended) {
      warnings.push({
        code: 'ShardingRecommended',
        severity: 'warning',
        message: `current shard count ${currentNbShards} differs from recommended ${recommended}`,
        details: { currentNbShards, recommendedNbShards: recommended }
      })
    }
  }

  const properties = esInfos.index.definition?.mappings?.properties ?? {}
  // compared against the LIVE mapping, so it must classify with that mapping's own shape — else a
  // correctly-narrow legacy index is reported as missing a `_search` it should never have had
  if (hasManyQSearchFields(dataset.schema, currentIndexShape(dataset)) && !properties._search) {
    warnings.push({
      code: 'MissingSearchOnWide',
      severity: 'warning',
      message: 'wide dataset is missing the _search catch-all field; reindex to apply the optimization'
    })
  }

  const flagged = computeIgnoredKeywordFields(dataset, esInfos)
  const actionable = flagged.filter((key: string) => {
    const p = (dataset.schema ?? []).find((f: any) => f.key === key)
    return p && isIgnoredColumnActionable(p)
  })
  if (actionable.length) {
    warnings.push({
      code: 'IgnoredKeywordValues',
      severity: 'warning',
      message: `column(s) ${actionable.join(', ')} contain values longer than 200 characters; such values are silently excluded from exact-match filtering, sorting and grouping. Review the technical capabilities configured on these columns.`,
      details: { columns: actionable }
    })
  }

  const limit = Number(indexSettings['mapping.total_fields.limit'] ?? 1000)
  const fields = Object.keys(properties).length
  if (fields / limit > config.diagnose.mappingFieldsLimitWarn) {
    warnings.push({
      code: 'MappingNearLimit',
      severity: 'warning',
      message: `${fields} mapped fields exceeds ${Math.round(config.diagnose.mappingFieldsLimitWarn * 100)}% of the limit (${limit})`,
      details: { fields, limit }
    })
  }

  const currentReplicas = Number(indexSettings.number_of_replicas)
  if (!Number.isNaN(currentReplicas) && currentReplicas !== config.nbReplicas) {
    warnings.push({
      code: 'ReplicaDrift',
      severity: 'info',
      message: `index has ${currentReplicas} replicas but config expects ${config.nbReplicas}`,
      details: { current: currentReplicas, expected: config.nbReplicas }
    })
  }

  return warnings
}

const realtimeChecks = (dataset: any, esInfos: any, config: DiagnoseConfig): Warning[] => {
  const warnings: Warning[] = []
  if (!esInfos.index) return warnings
  const indexSettings = esInfos.index.definition?.settings?.index
  if (!indexSettings?.number_of_shards) return warnings
  const nbShards = Number(indexSettings.number_of_shards)

  const segments = Number(esInfos.index['pri.segments.count'])
  if (!Number.isNaN(segments) && nbShards > 0) {
    const segmentsPerShard = segments / nbShards
    if (segmentsPerShard > config.diagnose.segmentsPerShardWarn) {
      warnings.push({
        code: 'HighSegmentCount',
        severity: 'warning',
        message: `${segmentsPerShard.toFixed(1)} segments per shard exceeds threshold ${config.diagnose.segmentsPerShardWarn}; a force_merge may help`,
        details: { segmentsPerShard, segments, nbShards }
      })
    }
  }

  const docsCount = Number(esInfos.index['docs.count'])
  const docsDeleted = Number(esInfos.index['docs.deleted'])
  if (!Number.isNaN(docsCount) && !Number.isNaN(docsDeleted)) {
    const total = docsCount + docsDeleted
    if (total > 1000) {
      const ratio = docsDeleted / total
      if (ratio > config.diagnose.deletedRatioWarn) {
        warnings.push({
          code: 'LargeDeletedDocsRatio',
          severity: 'warning',
          message: `${(ratio * 100).toFixed(1)}% of documents are deleted; consider reindexing to reclaim space`,
          details: { ratio, docsCount, docsDeleted }
        })
      }
    }
  }

  const priBytes = Number(esInfos.index['pri.store.size'])
  if (!Number.isNaN(priBytes) && nbShards > 1) {
    const avgShardSize = priBytes / nbShards
    if (avgShardSize > config.maxShardSize) {
      warnings.push({
        code: 'ShardSizeOutOfBand',
        severity: 'warning',
        message: `average shard size ${avgShardSize.toFixed(0)} bytes exceeds maxShardSize ${config.maxShardSize}`,
        details: { avgShardSize, maxShardSize: config.maxShardSize, nbShards }
      })
    } else if (avgShardSize < config.diagnose.minShardSize) {
      warnings.push({
        code: 'ShardSizeOutOfBand',
        severity: 'warning',
        message: `average shard size ${avgShardSize.toFixed(0)} bytes is below minShardSize ${config.diagnose.minShardSize}`,
        details: { avgShardSize, minShardSize: config.diagnose.minShardSize, nbShards }
      })
    }
  }

  return warnings
}

export interface OrphanContext {
  now: number
  graceMs: number
  // the dataset is locked by a running task
  locked: boolean
}

const HOUR = 60 * 60 * 1000

const orphanPhrase = (s: IndexState): string => {
  if (s.state === 'orphan') return 'deleted by the next hourly sweep'
  if (s.state === 'pending' && s.locked) return 'kept while a task runs on the dataset'
  if (s.state === 'pending' && s.deleteInMs !== null) return `deleted automatically in ${Math.max(1, Math.ceil(s.deleteInMs / HOUR))}h`
  return 'kept, creation date unknown'
}

// The states of the sweep (classifyIndex) for the indices of this dataset, which exists. Checked
// even without an aliased index: a first indexing that died leaves only an index without alias.
const orphanChecks = (esInfos: any, ctx: OrphanContext): Warning[] => {
  const indices = []
  for (const i of esInfos.indices ?? []) {
    // the production and draft indices share the dataset's prefix: an index referenced by any alias
    // (e.g. the draft one while this is the production view) is not an orphan
    if (i.index === esInfos.index?.index) continue
    const rawCreatedAt = i.definition?.settings?.index?.creation_date
    const createdAt = rawCreatedAt == null ? NaN : Number(rawCreatedAt)
    const state = classifyIndex({ index: i.index, createdAt, aliases: Object.keys(i.definition?.aliases ?? {}) }, true, ctx.locked, ctx.now, ctx.graceMs)
    if (state.state === 'ok') continue
    const age = ctx.now - createdAt
    indices.push({
      index: i.index as string,
      state: state.state,
      reason: state.reason,
      ageMs: Number.isNaN(age) ? null : age,
      deleteInMs: state.state === 'orphan' ? 0 : state.deleteInMs,
      locked: state.state === 'pending' && state.locked,
      phrase: orphanPhrase(state)
    })
  }
  if (!indices.length) return []
  const counts = new Map<string, number>()
  for (const i of indices) counts.set(i.phrase, (counts.get(i.phrase) ?? 0) + 1)
  const parts = [...counts].map(([phrase, n]) => `${n} ${phrase}`)
  return [{
    code: 'OrphanIndices',
    severity: 'info',
    message: `${indices.length} index(es) of this dataset referenced by no alias: ${parts.join(', ')}`,
    details: {
      orphans: indices.map(i => i.index),
      indices: indices.map(({ phrase, ...i }) => i)
    }
  }]
}

export const computeFinalizeWarnings = (
  dataset: any,
  esInfos: any,
  config: DiagnoseConfig
): Warning[] => {
  if (skipDataset(dataset)) return []
  if (!esInfos || Object.keys(esInfos).length === 0) return []
  return sortByPriority(finalizeChecks(dataset, esInfos, config))
}

export const computeRealtimeWarnings = (
  dataset: any,
  esInfos: any,
  config: DiagnoseConfig,
  orphanContext: OrphanContext = { now: Date.now(), graceMs: ORPHAN_INDEX_GRACE_MS, locked: false }
): Warning[] => {
  if (skipDataset(dataset)) return []
  if (!esInfos || Object.keys(esInfos).length === 0) return []
  return sortByPriority([
    ...finalizeChecks(dataset, esInfos, config),
    ...realtimeChecks(dataset, esInfos, config),
    ...orphanChecks(esInfos, orphanContext)
  ])
}

export const pickPrimaryCode = (warnings: Warning[]): WarningCode | null => {
  if (warnings.length === 0) return null
  return sortByPriority(warnings)[0].code
}

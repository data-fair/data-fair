import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import {
  computeFinalizeWarnings,
  computeRealtimeWarnings,
  pickPrimaryCode,
  recommendedNbShards,
  WARNING_PRIORITY
} from '../../../api/src/datasets/es/diagnose-warnings.ts'

const baseEsConfig = {
  nbReplicas: 1,
  maxShardSize: 10_000_000_000,
  diagnose: {
    segmentsPerShardWarn: 30,
    deletedRatioWarn: 0.2,
    mappingFieldsLimitWarn: 0.8,
    minShardSize: 1_000_000_000
  }
}

test.describe('diagnose-warnings', () => {
  test('virtual / meta-only dataset short-circuits to empty', () => {
    assert.deepEqual(computeFinalizeWarnings({ isVirtual: true } as any, {}, baseEsConfig), [])
    assert.deepEqual(computeRealtimeWarnings({ isVirtual: true } as any, {}, baseEsConfig), [])
    assert.deepEqual(computeFinalizeWarnings({ isMetaOnly: true } as any, {}, baseEsConfig), [])
    assert.deepEqual(computeRealtimeWarnings({ isMetaOnly: true } as any, {}, baseEsConfig), [])
  })

  test('empty esInfos returns no warnings', () => {
    assert.deepEqual(computeFinalizeWarnings({ schema: [] } as any, {}, baseEsConfig), [])
    assert.deepEqual(computeRealtimeWarnings({ schema: [] } as any, {}, baseEsConfig), [])
  })

  test('WARNING_PRIORITY contains every code', () => {
    const codes = [
      'MissingIndex', 'IndexHealthRed', 'MissingIndexSettings', 'ShardingRecommended',
      'MissingSearchOnWide', 'MappingNearLimit', 'ReplicaDrift',
      'HighSegmentCount', 'LargeDeletedDocsRatio', 'ShardSizeOutOfBand', 'OrphanIndices'
    ]
    for (const code of codes) assert.ok(WARNING_PRIORITY.includes(code as any), `missing priority for ${code}`)
  })

  test('pickPrimaryCode returns null on empty array', () => {
    assert.equal(pickPrimaryCode([]), null)
  })
})

test.describe('existing finalize-time codes', () => {
  const wideDataset = (extra: any = {}) => ({
    schema: [{ key: 'a', type: 'string' }],
    storage: { indexed: { size: 1_000_000 } },
    ...extra
  })

  test('MissingIndex fires when esInfos.index is missing', () => {
    const w = computeFinalizeWarnings(wideDataset(), { indices: [] }, baseEsConfig)
    assert.equal(w.length, 1)
    assert.equal(w[0].code, 'MissingIndex')
    assert.equal(w[0].severity, 'error')
  })

  test('IndexHealthRed fires when index.health === "red"', () => {
    const esInfos = {
      indices: [],
      index: {
        health: 'red',
        definition: { settings: { index: { number_of_shards: '1', number_of_replicas: '1' } }, mappings: { properties: {} } }
      }
    }
    const w = computeFinalizeWarnings(wideDataset(), esInfos, baseEsConfig)
    assert.ok(w.find(x => x.code === 'IndexHealthRed' && x.severity === 'error'))
  })

  test('MissingIndexSettings fires when settings.index.number_of_shards is missing', () => {
    const esInfos = {
      indices: [],
      index: { health: 'green', definition: { settings: { index: {} }, mappings: { properties: {} } } }
    }
    const w = computeFinalizeWarnings(wideDataset(), esInfos, baseEsConfig)
    assert.ok(w.find(x => x.code === 'MissingIndexSettings' && x.severity === 'error'))
  })

  const shardedIndex = (nbShards: string, priStoreSize: string) => ({
    indices: [],
    index: {
      health: 'green',
      'pri.store.size': priStoreSize,
      definition: {
        settings: { index: { number_of_shards: nbShards, number_of_replicas: '1' } },
        mappings: { properties: {} }
      }
    }
  })

  test('ShardingRecommended compares the shard count with the physical index size', () => {
    // recommended = ceil(50go / maxShardSize=10go) = 5 ; current = 1 -> mismatch
    const w = computeFinalizeWarnings(wideDataset(), shardedIndex('1', '50000000000'), baseEsConfig)
    const sr = w.find(x => x.code === 'ShardingRecommended')
    assert.ok(sr)
    assert.equal(sr!.severity, 'warning')
    assert.equal(sr!.details!.currentNbShards, 1)
    assert.equal(sr!.details!.recommendedNbShards, 5)
  })

  test('ShardingRecommended ignores the CSV-equivalent indexed size of a heavier geo index', () => {
    const dataset = wideDataset({ storage: { indexed: { size: 7_841_523_468, parts: ['lines'] } } })
    const w = computeFinalizeWarnings(dataset, shardedIndex('2', '18745488673'), baseEsConfig)
    assert.equal(w.find(x => x.code === 'ShardingRecommended'), undefined)
  })

  // storage.indexed counts attachments at their file size, far above what the index keeps of them
  test('ShardingRecommended stays quiet once reindexed when the index is lighter than indexed size', () => {
    const dataset = wideDataset({ storage: { indexed: { size: 15_000_000_000, parts: ['lines', 'attachments'] } } })
    const w = computeFinalizeWarnings(dataset, shardedIndex('2', '8000000000'), baseEsConfig)
    assert.equal(w.find(x => x.code === 'ShardingRecommended'), undefined)
  })

  test('ShardingRecommended is skipped when ES reports a null index size', () => {
    const w = computeFinalizeWarnings(wideDataset(), shardedIndex('2', null as any), baseEsConfig)
    assert.equal(w.find(x => x.code === 'ShardingRecommended'), undefined)
  })

  test('ShardingRecommended is skipped when the index size is unknown', () => {
    const w = computeFinalizeWarnings(wideDataset(), shardedIndex('2', undefined as any), baseEsConfig)
    assert.equal(w.find(x => x.code === 'ShardingRecommended'), undefined)
  })

  test('recommendedNbShards keeps at least one shard, rounds up and takes the larger size', () => {
    assert.equal(recommendedNbShards({}, 0, 10), 1)
    assert.equal(recommendedNbShards({}, 10, 10), 1)
    assert.equal(recommendedNbShards({}, 11, 10), 2)
    assert.equal(recommendedNbShards({ storage: { indexed: { size: 11 } } }, 5, 10), 2)
    assert.equal(recommendedNbShards({ storage: { indexed: { size: 5 } } }, 11, 10), 2)
  })

  // the case the sizing costs: a replaced file keeps the old count until the warned reindex clears it
  test('ShardingRecommended clears after the reindex of a dataset that shrank', () => {
    const dataset = wideDataset({ storage: { indexed: { size: 1_000_000_000, parts: ['lines'] } } })
    const before = computeFinalizeWarnings(dataset, shardedIndex('4', '1000000000'), baseEsConfig)
    assert.equal(before.find(x => x.code === 'ShardingRecommended')!.details!.recommendedNbShards, 1)
    const after = computeFinalizeWarnings(dataset, shardedIndex('1', '1000000000'), baseEsConfig)
    assert.equal(after.find(x => x.code === 'ShardingRecommended'), undefined)
  })
})

test.describe('MissingSearchOnWide', () => {
  // the warning compares against the LIVE mapping, so wideness is classified with the shape that
  // mapping was emitted with: these unstamped datasets are legacy (2 analyzed inner sub-fields per
  // string column, threshold 30) -> 20 string columns = 40 inner fields, wide either way.
  const wideSchema = Array.from({ length: 20 }, (_, i) => ({ key: `c${i}`, type: 'string' }))
  const baseDataset = { schema: wideSchema, storage: { indexed: { size: 1_000_000 } } }
  const goodSettings = { settings: { index: { number_of_shards: '1', number_of_replicas: '1' } } }

  test('fires when wide dataset mapping lacks _search', () => {
    const esInfos = {
      indices: [],
      index: { health: 'green', definition: { ...goodSettings, mappings: { properties: { c0: {} } } } }
    }
    const w = computeFinalizeWarnings(baseDataset, esInfos, baseEsConfig)
    const item = w.find(x => x.code === 'MissingSearchOnWide')
    assert.ok(item)
    assert.equal(item!.severity, 'warning')
  })

  test('does not fire when _search is present', () => {
    const esInfos = {
      indices: [],
      index: { health: 'green', definition: { ...goodSettings, mappings: { properties: { c0: {}, _search: { type: 'text' } } } } }
    }
    const w = computeFinalizeWarnings(baseDataset, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'MissingSearchOnWide'), undefined)
  })

  test('does not fire when schema is narrow', () => {
    const narrow = { schema: [{ key: 'a', type: 'string' }], storage: { indexed: { size: 1_000_000 } } }
    const esInfos = {
      indices: [],
      index: { health: 'green', definition: { ...goodSettings, mappings: { properties: { a: {} } } } }
    }
    const w = computeFinalizeWarnings(narrow, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'MissingSearchOnWide'), undefined)
  })

  // a scalar-heavy schema sits in the band where the two shapes disagree (20 <= 30 legacy,
  // 20 > 15 new). The legacy index it describes is correctly narrow — reporting it as missing a
  // field it should never have had would push the whole fleet to a pointless reindex.
  test('does not fire on a legacy index whose schema is only wide in new-shape units', () => {
    const band = { schema: Array.from({ length: 20 }, (_, i) => ({ key: `n${i}`, type: 'integer' })), storage: { indexed: { size: 1_000_000 } } }
    const esInfos = {
      indices: [],
      index: { health: 'green', definition: { ...goodSettings, mappings: { properties: { n0: {} } } } }
    }
    assert.equal(computeFinalizeWarnings(band, esInfos, baseEsConfig).find(x => x.code === 'MissingSearchOnWide'), undefined)
    // once rebuilt new-shape, the same schema IS wide and the missing catch-all is a real finding
    const rebuilt = { ...band, _indexShape: { singleTextField: true, wordAggField: true } }
    assert.ok(computeFinalizeWarnings(rebuilt, esInfos, baseEsConfig).find(x => x.code === 'MissingSearchOnWide'))
  })
})

test.describe('MappingNearLimit', () => {
  const settings = { index: { number_of_shards: '1', number_of_replicas: '1', 'mapping.total_fields.limit': 100 } }
  const baseDataset = { schema: [{ key: 'a', type: 'string' }], storage: { indexed: { size: 1_000_000 } } }

  test('fires above threshold', () => {
    const properties: Record<string, any> = {}
    for (let i = 0; i < 85; i++) properties[`f${i}`] = {}
    const esInfos = { indices: [], index: { health: 'green', definition: { settings, mappings: { properties } } } }
    const w = computeFinalizeWarnings(baseDataset, esInfos, baseEsConfig)
    const item = w.find(x => x.code === 'MappingNearLimit')
    assert.ok(item)
    assert.equal(item!.severity, 'warning')
    assert.equal(item!.details!.fields, 85)
    assert.equal(item!.details!.limit, 100)
  })

  test('does not fire below threshold', () => {
    const properties: Record<string, any> = {}
    for (let i = 0; i < 50; i++) properties[`f${i}`] = {}
    const esInfos = { indices: [], index: { health: 'green', definition: { settings, mappings: { properties } } } }
    const w = computeFinalizeWarnings(baseDataset, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'MappingNearLimit'), undefined)
  })
})

test.describe('ReplicaDrift', () => {
  const baseDataset = { schema: [{ key: 'a', type: 'string' }], storage: { indexed: { size: 1_000_000 } } }

  test('fires when replicas differ from config', () => {
    const esInfos = {
      indices: [],
      index: {
        health: 'green',
        definition: { settings: { index: { number_of_shards: '1', number_of_replicas: '0' } }, mappings: { properties: {} } }
      }
    }
    const w = computeFinalizeWarnings(baseDataset, esInfos, baseEsConfig) // config nbReplicas=1
    const item = w.find(x => x.code === 'ReplicaDrift')
    assert.ok(item)
    assert.equal(item!.severity, 'info')
    assert.equal(item!.details!.current, 0)
    assert.equal(item!.details!.expected, 1)
  })

  test('does not fire when replicas match', () => {
    const esInfos = {
      indices: [],
      index: {
        health: 'green',
        definition: { settings: { index: { number_of_shards: '1', number_of_replicas: '1' } }, mappings: { properties: {} } }
      }
    }
    const w = computeFinalizeWarnings(baseDataset, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'ReplicaDrift'), undefined)
  })
})

test.describe('HighSegmentCount', () => {
  const baseDataset = { schema: [{ key: 'a', type: 'string' }], storage: { indexed: { size: 1_000_000 } } }
  const goodIndex = (extra: any) => ({
    indices: [],
    index: {
      health: 'green',
      definition: { settings: { index: { number_of_shards: '2', number_of_replicas: '1' } }, mappings: { properties: {} } },
      ...extra
    }
  })

  test('fires when segments per shard exceeds threshold', () => {
    const esInfos = goodIndex({ 'pri.segments.count': '100', 'segments.count': '200' }) // 100 / 2 = 50 > 30, replicas ignored
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    const item = w.find(x => x.code === 'HighSegmentCount')
    assert.ok(item)
    assert.equal(item!.severity, 'warning')
    assert.equal(item!.details!.segmentsPerShard, 50)
  })

  test('does not fire in finalize-time evaluator', () => {
    const esInfos = goodIndex({ 'pri.segments.count': '100', 'segments.count': '200' })
    const w = computeFinalizeWarnings(baseDataset, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'HighSegmentCount'), undefined)
  })

  test('does not fire when segments per shard is below threshold', () => {
    const esInfos = goodIndex({ 'pri.segments.count': '10', 'segments.count': '70' }) // 10 / 2 = 5 < 30
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'HighSegmentCount'), undefined)
  })
})

test.describe('LargeDeletedDocsRatio', () => {
  const baseDataset = { schema: [{ key: 'a', type: 'string' }], storage: { indexed: { size: 1_000_000 } } }
  const idx = (extra: any) => ({
    indices: [],
    index: {
      health: 'green',
      definition: { settings: { index: { number_of_shards: '1', number_of_replicas: '1' } }, mappings: { properties: {} } },
      ...extra
    }
  })

  test('fires when deleted ratio exceeds threshold and total > 1000', () => {
    const esInfos = idx({ 'docs.count': '6000', 'docs.deleted': '4000' }) // ratio 0.4 > 0.2
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    const item = w.find(x => x.code === 'LargeDeletedDocsRatio')
    assert.ok(item)
    assert.equal(item!.severity, 'warning')
    assert.equal((item!.details!.ratio as number).toFixed(2), '0.40')
  })

  test('does not fire when total docs <= 1000', () => {
    const esInfos = idx({ 'docs.count': '500', 'docs.deleted': '400' })
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'LargeDeletedDocsRatio'), undefined)
  })

  test('does not fire when ratio below threshold', () => {
    const esInfos = idx({ 'docs.count': '9000', 'docs.deleted': '500' })
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'LargeDeletedDocsRatio'), undefined)
  })
})

test.describe('ShardSizeOutOfBand', () => {
  const baseDataset = { schema: [{ key: 'a', type: 'string' }], storage: { indexed: { size: 1_000_000 } } }
  const idx = (extra: any) => ({
    indices: [],
    index: {
      health: 'green',
      definition: { settings: { index: { number_of_shards: '2', number_of_replicas: '1' } }, mappings: { properties: {} } },
      ...extra
    }
  })

  test('fires when avg shard size above maxShardSize', () => {
    // 30gb / 2 shards = 15gb > 10gb maxShardSize
    const esInfos = idx({ 'pri.store.size': String(30 * 1_000_000_000) })
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    const item = w.find(x => x.code === 'ShardSizeOutOfBand')
    assert.ok(item)
    assert.equal(item!.details!.avgShardSize, 15 * 1_000_000_000)
  })

  test('fires when avg shard size below minShardSize', () => {
    // 100mb / 2 = 50mb < 1gb minShardSize
    const esInfos = idx({ 'pri.store.size': String(100_000_000), 'docs.count': '500' })
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    const item = w.find(x => x.code === 'ShardSizeOutOfBand')
    assert.ok(item)
  })

  test('does not fire when in band', () => {
    const esInfos = idx({ 'pri.store.size': String(3 * 1_000_000_000) }) // 3gb / 2 = 1.5gb, within [1gb, 10gb]
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'ShardSizeOutOfBand'), undefined)
  })

  test('skips check when only 1 shard and below min (single-shard small datasets are fine)', () => {
    const oneShard = idx({
      'pri.store.size': String(100_000_000)
    })
    oneShard.index.definition.settings.index.number_of_shards = '1'
    const w = computeRealtimeWarnings(baseDataset, oneShard, baseEsConfig)
    assert.equal(w.find(x => x.code === 'ShardSizeOutOfBand'), undefined)
  })
})

test.describe('OrphanIndices', () => {
  const baseDataset = { schema: [{ key: 'a', type: 'string' }], storage: { indexed: { size: 1_000_000 } } }

  test('fires when more than one index for this dataset', () => {
    const esInfos = {
      indices: [
        { index: 'dataset-test-abc-123' },
        { index: 'dataset-test-abc-456' },
        { index: 'dataset-test-abc-789' }
      ],
      index: {
        index: 'dataset-test-abc-789',
        health: 'green',
        definition: { settings: { index: { number_of_shards: '1', number_of_replicas: '1' } }, mappings: { properties: {} } }
      }
    }
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    const item = w.find(x => x.code === 'OrphanIndices')
    assert.ok(item)
    assert.equal(item!.severity, 'info')
    assert.deepEqual(item!.details!.orphans, ['dataset-test-abc-123', 'dataset-test-abc-456'])
  })

  test('does not count an index referenced by another alias, e.g. the draft one', () => {
    const esInfos = {
      indices: [
        { index: 'dataset-test-abc-123', definition: { aliases: { 'dataset-test_draft-abc': {} } } },
        { index: 'dataset-test-abc-789', definition: { aliases: { 'dataset-test-abc': {} } } }
      ],
      index: {
        index: 'dataset-test-abc-789',
        health: 'green',
        definition: { settings: { index: { number_of_shards: '1', number_of_replicas: '1' } }, mappings: { properties: {} } }
      }
    }
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'OrphanIndices'), undefined)
  })

  test('does not fire when only the aliased index exists', () => {
    const esInfos = {
      indices: [{ index: 'dataset-test-abc-789' }],
      index: {
        index: 'dataset-test-abc-789',
        health: 'green',
        definition: { settings: { index: { number_of_shards: '1', number_of_replicas: '1' } }, mappings: { properties: {} } }
      }
    }
    const w = computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig)
    assert.equal(w.find(x => x.code === 'OrphanIndices'), undefined)
  })

  const hour = 60 * 60 * 1000
  const now = 1_800_000_000_000
  const aliased = {
    index: 'dataset-test-abc-789',
    health: 'green',
    definition: { aliases: { 'dataset-test-abc': {} }, settings: { index: { number_of_shards: '1', number_of_replicas: '1', creation_date: String(now - 100 * hour) } }, mappings: { properties: {} } }
  }
  const unaliased = (name: string, createdAt: number) => ({ index: name, definition: { aliases: {}, settings: { index: { creation_date: String(createdAt) } } } })
  const orphanWarning = (esInfos: any, ctx: { locked?: boolean } = {}) =>
    computeRealtimeWarnings(baseDataset, esInfos, baseEsConfig, { now, graceMs: 24 * hour, locked: !!ctx.locked }).find(x => x.code === 'OrphanIndices')

  test('gives the state of each index and the real delay before the sweep', () => {
    const w = orphanWarning({
      indices: [unaliased('dataset-test-abc-1', now - 30 * hour), unaliased('dataset-test-abc-2', now - 19 * hour), aliased],
      index: aliased
    })
    assert.ok(w)
    assert.deepEqual(w.details!.orphans, ['dataset-test-abc-1', 'dataset-test-abc-2'])
    assert.deepEqual(w.details!.indices, [
      { index: 'dataset-test-abc-1', state: 'orphan', reason: 'no-alias', ageMs: 30 * hour, deleteInMs: 0, locked: false },
      { index: 'dataset-test-abc-2', state: 'pending', reason: 'no-alias', ageMs: 19 * hour, deleteInMs: 5 * hour, locked: false }
    ])
    assert.equal(w.message, '2 index(es) of this dataset referenced by no alias: 1 deleted by the next hourly sweep, 1 deleted automatically in 5h')
  })

  test('says an index is kept while a task runs on the dataset', () => {
    const w = orphanWarning({ indices: [unaliased('dataset-test-abc-1', now - 30 * hour), aliased], index: aliased }, { locked: true })
    assert.equal((w!.details!.indices as any[])[0].state, 'pending')
    assert.equal(w!.message, '1 index(es) of this dataset referenced by no alias: 1 kept while a task runs on the dataset')
  })

  test('fires when the dataset has no aliased index at all, e.g. a first indexing that died', () => {
    const w = orphanWarning({ indices: [unaliased('dataset-test-abc-1', now - 2 * hour)] })
    assert.ok(w)
    assert.deepEqual(w.details!.orphans, ['dataset-test-abc-1'])
  })
})

test.describe('pickPrimaryCode', () => {
  test('returns the highest-priority code regardless of input order', () => {
    const ws: any[] = [
      { code: 'OrphanIndices', severity: 'info', message: '' },
      { code: 'MissingIndex', severity: 'error', message: '' },
      { code: 'HighSegmentCount', severity: 'warning', message: '' }
    ]
    assert.equal(pickPrimaryCode(ws), 'MissingIndex')
  })

  test('returns null on empty', () => {
    assert.equal(pickPrimaryCode([]), null)
  })

  test('ordering: ShardingRecommended beats HighSegmentCount', () => {
    const ws: any[] = [
      { code: 'HighSegmentCount', severity: 'warning', message: '' },
      { code: 'ShardingRecommended', severity: 'warning', message: '' }
    ]
    assert.equal(pickPrimaryCode(ws), 'ShardingRecommended')
  })
})

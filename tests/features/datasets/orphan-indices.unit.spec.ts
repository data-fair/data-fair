import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { selectOrphanIndices, deletedDatasetsGuard, type OrphanIndex } from '../../../api/src/datasets/es/operations.ts'

const prefix = 'dataset-test'
const indexName = (datasetId: string, ts: number) =>
  `${prefix}-${datasetId}-${crypto.createHash('sha1').update(datasetId).digest('hex').slice(0, 12)}-${ts}`

const hour = 60 * 60 * 1000
const now = 1_800_000_000_000
const grace = 24 * hour
const old = now - 25 * hour

test.describe('selectOrphanIndices', () => {
  test('selects an old index referenced by no alias', () => {
    const index = indexName('ds1', old)
    const out = selectOrphanIndices([{ index, createdAt: old, aliases: [] }], prefix, new Set(['ds1']), new Set(), now, grace)
    assert.deepEqual(out, [{ index, datasetId: 'ds1', reason: 'no-alias' }])
  })

  test('keeps the production and the draft index', () => {
    const out = selectOrphanIndices([
      { index: indexName('ds1', old), createdAt: old, aliases: [`${prefix}-ds1`] },
      { index: indexName('ds1', old + 1), createdAt: old, aliases: [`${prefix}_draft-ds1`] }
    ], prefix, new Set(['ds1']), new Set(), now, grace)
    assert.deepEqual(out, [])
  })

  test('keeps a recent index: the temp index of a running indexing has no alias yet', () => {
    const recent = now - 23 * hour
    const out = selectOrphanIndices([{ index: indexName('ds1', recent), createdAt: recent, aliases: [] }], prefix, new Set(['ds1']), new Set(), now, grace)
    assert.deepEqual(out, [])
  })

  test('keeps the indices of a locked dataset', () => {
    const out = selectOrphanIndices([{ index: indexName('ds1', old), createdAt: old, aliases: [] }], prefix, new Set(['ds1']), new Set(['ds1']), now, grace)
    assert.deepEqual(out, [])
  })

  test('selects every index of a deleted dataset, aliased or not', () => {
    const aliased = indexName('gone', old)
    const out = selectOrphanIndices([{ index: aliased, createdAt: old, aliases: [`${prefix}-gone`] }], prefix, new Set(), new Set(), now, grace)
    assert.deepEqual(out, [{ index: aliased, datasetId: 'gone', reason: 'dataset-deleted' }])
  })

  test('ignores an index not named after a dataset, or without a creation date', () => {
    const out = selectOrphanIndices([
      { index: `${prefix}-ds1-notahash-123`, createdAt: old, aliases: [] },
      { index: 'other-index', createdAt: old, aliases: [] },
      { index: indexName('ds1', old), createdAt: NaN, aliases: [] }
    ], prefix, new Set(['ds1']), new Set(), now, grace)
    assert.deepEqual(out, [])
  })

  test('dataset ids containing dashes', () => {
    const index = indexName('a-b-c', old)
    const out = selectOrphanIndices([{ index, createdAt: old, aliases: [] }], prefix, new Set(['a-b-c']), new Set(), now, grace)
    assert.deepEqual(out, [{ index, datasetId: 'a-b-c', reason: 'no-alias' }])
  })
})

test.describe('deletedDatasetsGuard', () => {
  const orphans = (n: number, reason: OrphanIndex['reason']) =>
    Array.from({ length: n }, (_, i) => ({ index: `i${reason}${i}`, datasetId: `d${i}`, reason }))

  test('lets a few deletions for deleted datasets through', () => {
    const selected = [...orphans(10, 'dataset-deleted'), ...orphans(3, 'no-alias')]
    const out = deletedDatasetsGuard(selected, 20)
    assert.equal(out.refused, false)
    assert.equal(out.orphans.length, 13)
  })

  test('lets a small share of a large fleet through', () => {
    assert.equal(deletedDatasetsGuard(orphans(50, 'dataset-deleted'), 1000).refused, false)
  })

  test('refuses the deleted datasets reason when the database looks wrong, keeps the no-alias ones', () => {
    const selected = [...orphans(900, 'dataset-deleted'), ...orphans(3, 'no-alias')]
    const out = deletedDatasetsGuard(selected, 1000)
    assert.equal(out.refused, true)
    assert.equal(out.nbDeleted, 900)
    assert.deepEqual(out.orphans.map(o => o.reason), ['no-alias', 'no-alias', 'no-alias'])
  })
})

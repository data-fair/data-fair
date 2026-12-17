import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { selectOrphanIndices, deletedDatasetsGuard, classifyDatasetIndices, joinIndexAliases, aliasIndices, aliasSwitchActions, type OrphanIndex } from '../../../api/src/datasets/es/operations.ts'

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

test.describe('classifyDatasetIndices', () => {
  const classify = (candidates: any[], existing: string[], locked: string[] = []) =>
    classifyDatasetIndices(candidates, prefix, new Set(existing), new Set(locked), now, grace)
      .map(({ index, datasetId, state, reason, deleteInMs, locked }: any) => ({ index, datasetId, state, reason, deleteInMs, locked }))

  test('an aliased index of an existing dataset is ok', () => {
    const index = indexName('ds1', old)
    assert.deepEqual(classify([{ index, createdAt: old, aliases: [`${prefix}-ds1`] }], ['ds1']), [
      { index, datasetId: 'ds1', state: 'ok', reason: undefined, deleteInMs: undefined, locked: undefined }
    ])
  })

  test('an old index referenced by no alias is an orphan', () => {
    const index = indexName('ds1', old)
    assert.deepEqual(classify([{ index, createdAt: old, aliases: [] }], ['ds1']), [
      { index, datasetId: 'ds1', state: 'orphan', reason: 'no-alias', deleteInMs: undefined, locked: undefined }
    ])
  })

  test('every index of a deleted dataset is an orphan, aliased or not', () => {
    const index = indexName('gone', old)
    assert.deepEqual(classify([{ index, createdAt: old, aliases: [`${prefix}-gone`] }], []), [
      { index, datasetId: 'gone', state: 'orphan', reason: 'dataset-deleted', deleteInMs: undefined, locked: undefined }
    ])
  })

  test('an orphan inside the grace period is pending, with the time left', () => {
    const recent = now - 23 * hour
    const index = indexName('ds1', recent)
    assert.deepEqual(classify([{ index, createdAt: recent, aliases: [] }], ['ds1']), [
      { index, datasetId: 'ds1', state: 'pending', reason: 'no-alias', deleteInMs: hour, locked: false }
    ])
  })

  test('an orphan of a locked dataset is pending until the task ends', () => {
    const index = indexName('ds1', old)
    assert.deepEqual(classify([{ index, createdAt: old, aliases: [] }], ['ds1'], ['ds1']), [
      { index, datasetId: 'ds1', state: 'pending', reason: 'no-alias', deleteInMs: null, locked: true }
    ])
  })

  test('an orphan without a creation date is pending, with no delay', () => {
    const index = indexName('ds1', old)
    assert.deepEqual(classify([{ index, createdAt: NaN, aliases: [] }], ['ds1']), [
      { index, datasetId: 'ds1', state: 'pending', reason: 'no-alias', deleteInMs: null, locked: false }
    ])
  })

  test('an index not named after a dataset is left out', () => {
    assert.deepEqual(classify([
      { index: `${prefix}-ds1-notahash-123`, createdAt: old, aliases: [] },
      { index: 'other-index', createdAt: old, aliases: [] }
    ], ['ds1']), [])
  })

  test('keeps the other fields of the candidates', () => {
    const out = classifyDatasetIndices([{ index: indexName('ds1', old), createdAt: old, aliases: [], storeBytes: 42 }], prefix, new Set(['ds1']), new Set(), now, grace)
    assert.equal(out[0].storeBytes, 42)
  })
})

test.describe('joinIndexAliases', () => {
  test('joins the rows of cat.indices and cat.aliases', () => {
    const a = indexName('ds1', old)
    const b = indexName('ds1', old + 1)
    const out = joinIndexAliases(
      [
        { index: a, 'creation.date': String(old), 'store.size': '1000' },
        { index: b, 'creation.date': String(old + 1), 'store.size': null }
      ],
      [
        { alias: `${prefix}-ds1`, index: a },
        { alias: `${prefix}-other`, index: 'another-index' }
      ]
    )
    assert.deepEqual(out, [
      { index: a, createdAt: old, aliases: [`${prefix}-ds1`], storeBytes: 1000 },
      { index: b, createdAt: old + 1, aliases: [], storeBytes: 0 }
    ])
  })
})

test.describe('aliasSwitchActions', () => {
  const alias = `${prefix}-ds1`
  const a = indexName('ds1', old)
  const b = indexName('ds1', old + 1)
  const c = indexName('ds1', old + 2)

  test('reads the indices of an alias from the rows of cat.aliases', () => {
    assert.deepEqual(aliasIndices([
      { alias, index: a },
      { alias: `${prefix}_draft-ds1`, index: b },
      { alias, index: c }
    ], alias), [a, c])
  })

  test('moves the alias from every index it references to the target', () => {
    assert.deepEqual(aliasSwitchActions(alias, [a, b], c, [{ alias: `${prefix}_draft-ds1`, index: c }]), [
      { remove: { alias: `${prefix}_draft-ds1`, index: c } },
      { remove: { alias, index: a } },
      { remove: { alias, index: b } },
      { add: { alias, index: c } }
    ])
  })

  test('after a switch, only the indices left next to the target remain to remove', () => {
    // the state of the failed draft validation: the production alias on the old and the new index
    assert.deepEqual(aliasSwitchActions(alias, [a, c], c), [{ remove: { alias, index: a } }])
    assert.deepEqual(aliasSwitchActions(alias, [c], c), [])
  })
})

import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { keyCollisionsError } from '../../../../api/src/datasets/utils/operations.ts'

const columns = (...names: [string, string][]) => names.map(([name, key]) => ({ key, 'x-originalName': name }))

test.describe('keyCollisionsError', () => {
  test('returns nothing when every column has its own key', () => {
    assert.equal(keyCollisionsError(columns(['Name', 'name'], ['Label', 'label'])), undefined)
  })

  test('lists every collision with the original names of its columns', () => {
    assert.equal(
      keyCollisionsError(columns(
        ['OBJECTID', 'objectid'], ['Shape_Area', 'shape_area'], ['label', 'label'],
        ['SHAPE_Area', 'shape_area'], ['objectid', 'objectid'], ['shape_area', 'shape_area']
      )),
      'Failed to analyze the file, some columns map to the same key: "OBJECTID", "objectid" (key "objectid"); "Shape_Area", "SHAPE_Area", "shape_area" (key "shape_area"). Rename or remove the duplicates before loading the file.'
    )
  })

  test('reports a column name repeated as is', () => {
    assert.match(keyCollisionsError(columns(['a', 'a'], ['a', 'a'])) ?? '', /"a", "a" \(key "a"\)/)
  })
})

import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { pendingModelChange } from '../../../ui/src/composables/application/model-change-logic.ts'

const v1 = { url: 'https://apps.example/sankey/0.6/', title: 'Sankey', version: '0.6' }
const v2 = { url: 'https://apps.example/sankey/1.6/', title: 'Sankey', version: '1.6' }

test.describe('the model change a validation would apply', () => {
  test('none without a draft model, or with the live one', () => {
    assert.equal(pendingModelChange({ url: v1.url, baseApp: v1 }), null)
    assert.equal(pendingModelChange({ url: v1.url, urlDraft: '', baseApp: v1 }), null)
    assert.equal(pendingModelChange({ url: v1.url, urlDraft: v1.url, baseApp: v1, baseAppDraft: v1 }), null)
  })

  test('from the live model to the draft one', () => {
    assert.deepEqual(pendingModelChange({ url: v1.url, urlDraft: v2.url, baseApp: v1, baseAppDraft: v2 }), {
      from: { title: 'Sankey', version: '0.6' },
      to: { title: 'Sankey', version: '1.6' }
    })
  })

  test('the draft model not described yet still counts, by its url', () => {
    assert.deepEqual(pendingModelChange({ url: v1.url, urlDraft: v2.url, baseApp: v1 }), {
      from: { title: 'Sankey', version: '0.6' },
      to: { title: v2.url, version: undefined }
    })
  })
})

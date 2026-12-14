import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { checkBaseAppChange, baseAppChangeResult } from '../../../ui/src/composables/application/agent-base-app-tools-logic.ts'

const current = 'https://apps.example/sankey/0.6/'

test.describe('the page tool that moves the application draft to another base application', () => {
  test('refuses an empty or non http url', () => {
    assert.match(checkBaseAppChange('', current) ?? '', /url/)
    assert.match(checkBaseAppChange('sankey 1.6', current) ?? '', /list_base_applications/)
  })

  test('refuses the base application the draft is already on', () => {
    assert.match(checkBaseAppChange(current, current) ?? '', /already/)
  })

  test('accepts another version or another base application', () => {
    assert.equal(checkBaseAppChange('https://apps.example/sankey/1.6/', current), undefined)
    assert.equal(checkBaseAppChange('https://apps.example/carto-explore/1.0/', current), undefined)
  })

  test('the result names the new model, says the configuration is still the old one and that the person validates', () => {
    const text = baseAppChangeResult({ title: 'Sankey', version: '1.6', url: 'https://apps.example/sankey/1.6/' })
    assert.match(text, /Sankey/)
    assert.match(text, /1\.6/)
    assert.match(text, /get_application_config_schema/)
    assert.match(text, /get_application_config_draft/)
    assert.match(text, /still the previous one/)
    assert.match(text, /Validate/)
  })

  test('the result says to compare the draft\'s render with the live one, still on the previous model', () => {
    const text = baseAppChangeResult({ title: 'Sankey', version: '1.6', url: 'https://apps.example/sankey/1.6/' })
    assert.match(text, /datafair_preview_application without draft/)
    assert.match(text, /colours/)
  })

  test('the result says to remove the old keys the new schema does not read', () => {
    // an application moved off a deprecated base application kept every key of the old one
    const text = baseAppChangeResult({ title: 'Carto Explore', version: '1.0', url: 'https://apps.example/carto-explore/1.0/' })
    assert.match(text, /remove the keys the new schema does not read/)
    // the form tools merge by default and keep every old key: one replacement purges them
    assert.match(text, /appConfig_setData with merge: false/)
    assert.match(text, /removed/)
  })
})

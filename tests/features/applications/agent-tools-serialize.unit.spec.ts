import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { serializeApplicationInfo } from '../../../ui/src/composables/application/agent-tools-logic.ts'

const app = (baseApp: Record<string, unknown>) => ({ id: 'a1', title: 'A map', status: 'configured', baseApp: { url: 'http://x/app/1.0/', title: 'Old map', version: '1.0', ...baseApp } })

test.describe('the application description the page tool gives the agent', () => {
  test('names the model and its version', () => {
    const text = serializeApplicationInfo(app({}))
    assert.match(text, /\*\*Application model:\*\* Old map/)
    assert.match(text, /\*\*Version:\*\* 1\.0/)
  })

  test('a deprecated model says so, with its description naming the replacement', () => {
    const text = serializeApplicationInfo(app({ deprecated: true, description: 'Replaced by Cartographie' }))
    assert.match(text, /\*\*Model deprecated:\*\* Replaced by Cartographie/)
  })

  test('a newer version says which', () => {
    const text = serializeApplicationInfo(app({ upgrade: { url: 'http://x/app/2.0/', version: '2.0' } }))
    assert.match(text, /\*\*Newer version available:\*\* 2\.0 \(current 1\.0\)/)
  })

  test('an application in error says why, the draft apart', () => {
    const text = serializeApplicationInfo({ ...app({}), status: 'error', errorMessage: 'column not found', errorMessageDraft: { message: 'no dataset' } })
    assert.match(text, /\*\*Error:\*\* column not found/)
    assert.match(text, /\*\*Draft error:\*\* no dataset/)
    assert.doesNotMatch(serializeApplicationInfo(app({})), /rror:/)
  })

  test('an up-to-date model says neither', () => {
    const text = serializeApplicationInfo(app({}))
    assert.doesNotMatch(text, /deprecated|Newer version/)
  })
})

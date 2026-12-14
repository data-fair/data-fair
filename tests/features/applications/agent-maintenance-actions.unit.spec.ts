import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { configPath, upgradeContext, deprecatedContext, errorContext, type MaintenanceApp } from '../../../ui/src/composables/application/agent-maintenance-actions-logic.ts'

const sankey: MaintenanceApp = {
  id: 'app1',
  title: 'Flux des équipements',
  baseApp: {
    title: 'Sankey',
    version: '0.6',
    url: 'https://apps.example/sankey/0.6/',
    upgrade: { url: 'https://apps.example/sankey/1.6/', version: '1.6', title: 'Sankey' }
  }
}
const deprecated: MaintenanceApp = {
  id: 'app2',
  title: 'Carte des équipements',
  baseApp: { title: 'Carto stats', version: '1.0', url: 'https://apps.example/carto-stats/1.0/', deprecated: true, description: 'Application dépréciée, remplacée par « Cartographie » (carto-explore).' }
}
const broken: MaintenanceApp = {
  id: 'app3',
  title: 'Chiffres clés',
  baseApp: { title: 'Chiffres clés', version: '1.0', url: 'https://apps.example/metrics/1.0/' },
  errorMessage: '400 - <b>Error</b>: Impossible de calculer une métrique sur le champ pop_2017, il n\'existe pas dans le jeu de données.'
}

const common = (text: string, app: MaintenanceApp) => {
  assert.ok(text.includes(app.title!), 'names the application')
  assert.match(text, /navigate/)
  assert.ok(text.includes(configPath(app)), 'names the configuration page')
  assert.match(text, /datafair_preview_application/)
  assert.match(text, /never validate/i)
}

test.describe('the hidden contexts of the application maintenance actions', () => {
  test('the configuration page is found by the application id', () => {
    assert.equal(configPath(sankey), '/application/app1/config')
  })

  test('the upgrade names both versions and the base application tool', () => {
    const text = upgradeContext(sankey)
    common(text, sankey)
    assert.match(text, /0\.6/)
    assert.match(text, /1\.6/)
    assert.match(text, /set_application_base_app/)
    assert.ok(text.includes('https://apps.example/sankey/1.6/'))
  })

  test('the migration quotes the deprecation and looks for the replacement', () => {
    const text = deprecatedContext(deprecated)
    common(text, deprecated)
    assert.ok(text.includes('remplacée par « Cartographie »'))
    assert.match(text, /list_base_applications/)
    assert.match(text, /set_application_base_app/)
  })

  test('a deprecated model without description says no replacement is named', () => {
    const text = deprecatedContext({ ...deprecated, baseApp: { ...deprecated.baseApp, description: undefined } })
    assert.match(text, /no replacement is named/)
    assert.match(text, /list_base_applications/)
  })

  test('the error is quoted as plain text, its cause found before writing', () => {
    const text = errorContext(broken)
    common(text, broken)
    assert.ok(text.includes('Impossible de calculer une métrique sur le champ pop_2017'))
    assert.doesNotMatch(text, /<b>/)
    assert.match(text, /datasets/)
    assert.match(text, /before writing/)
    assert.doesNotMatch(text, /set_application_base_app/)
  })

  test('a long error is cut', () => {
    const text = errorContext({ ...broken, errorMessage: 'x'.repeat(5000) })
    assert.ok(!text.includes('x'.repeat(1001)))
  })
})

/**
 * The `needs` sentence of the base applications listing: what datasets a base application's configuration
 * asks for, read by an agent choosing one (datafair_list_base_applications).
 */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync } from 'node:fs'

process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')
const { datasetsNeeds } = await import('../../../api/src/base-applications/operations.ts')

const messages = JSON.parse(readFileSync(new URL('../../../api/i18n/messages/en.json', import.meta.url), 'utf8'))
const __ = (key: string, params: Record<string, string> = {}) => {
  const text: string = key.split('.').reduce((o: any, k) => o[k], messages)
  return text.replace(/\{\{\{(\w+)\}\}\}/g, (_, k) => params[k])
}
const titles: Record<string, string> = { 'http://schema.org/latitude': 'Latitude', 'http://rdf.insee.fr/def/geo#codeCommune': 'Code commune' }
const conceptTitle = (concept: string) => titles[concept] ?? concept

test.describe('base applications needs', () => {
  test('no dataset slot', () => {
    assert.equal(datasetsNeeds([], __, conceptTitle), 'Does not use a dataset as source.')
    assert.equal(datasetsNeeds(undefined, __, conceptTitle), 'Does not use a dataset as source.')
  })

  test('one slot without constraint', () => {
    assert.equal(datasetsNeeds([{ select: ['id'], fromUrl: 'api/v1/datasets' }], __, conceptTitle), 'Requires a dataset.')
  })

  test('geolocalized data, concepts and types, slot by slot', () => {
    const needs = datasetsNeeds([
      { bbox: ['true'] },
      { concepts: ['http://rdf.insee.fr/def/geo#codeCommune'], 'field-type': ['integer', 'number'] }
    ], __, conceptTitle)
    assert.equal(needs, 'Requires geolocalized data (latitude/longitude concepts) and the concept Code commune and one of the types integer or number.')
  })
})

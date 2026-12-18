/**
 * Agents writing lines met a phone `pattern` only through a 400. The schema notes now give every rule a
 * line write checks, and an editable dataset says which tool writes its lines.
 */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { formatDescribeDataset, writingLinesAdvice } from '../../../api/src/datasets/utils/agent-text-formatters.ts'

const labels = (keys: string[]) => Object.fromEntries(keys.map(k => [k, k.toUpperCase()]))
const commune = {
  key: 'commune',
  type: 'string',
  title: 'Commune',
  'x-required': true,
  'x-concept': { title: 'Code commune' },
  'x-master': { id: 'dataset:communes-agglo--masterData_singleSearch_xyz', title: 'Recherche de commune', remoteService: 'dataset:communes-agglo', action: 'masterData_singleSearch_xyz' },
  'x-fromUrl': 'https://example.org/search?q={q}'
}
const schema = [
  { key: 'nom', type: 'string', title: 'Nom', 'x-required': true },
  commune,
  { key: 'telephone', type: 'string', title: 'Téléphone', pattern: '^0[1-9]( \\d{2}){4}$', patternErrorMessage: 'Un numéro à 10 chiffres.' },
  { key: 'activites', type: 'string', title: 'Activités', separator: ', ', 'x-labels': labels(['football', 'judo']), 'x-labelsRestricted': true },
  { key: 'date_ouverture', type: 'string', format: 'date', title: 'Ouverture', 'x-required': true },
  { key: 'departement', type: 'string', title: 'Département', 'x-extension': 'ext1', 'x-calculated': true }
]
// a caller who may write the lines (the API lists the operations the caller may run)
const rest = (s: any[]) => ({ id: 'lieux', title: 'Lieux', isRest: true, status: 'finalized', count: 2, schema: s, userPermissions: ['readLines', 'createLine', 'bulkLines'] })

test.describe('describe_dataset gives the rules a line write checks', () => {
  test('the schema notes give every rule a line write checks', () => {
    const { text } = formatDescribeDataset({
      ...rest(schema),
      primaryKey: ['nom', 'commune'],
      constraints: [{ type: 'unique', properties: ['nom', 'commune'] }, { type: 'dateCoherence' }]
    })
    assert.match(text, /\| `nom` .*required/)
    assert.ok(text.includes('pattern: ^0[1-9]( \\d{2}){4}$ (Un numéro à 10 chiffres.)'), text)
    assert.ok(text.includes('multi-valued: array or values joined by ", "'), text)
    assert.ok(text.includes('labels (restricted): football=FOOTBALL, judo=JUDO'), text)
    assert.ok(text.includes('refers to dataset communes-agglo, key: Code commune'), text)
    assert.match(text, /\| `departement` .*read-only/)
    assert.ok(text.includes('Primary key: nom, commune'), text)
    assert.ok(text.includes('Constraint: unique on nom, commune'), text)
    assert.ok(text.includes('Constraint: dateCoherence: end date after start date'), text)
  })

  test('pipes of a pattern or a label do not add table columns', () => {
    const { text } = formatDescribeDataset(rest([
      { key: 'pays', type: 'string', pattern: '^(FR|BE)\\d+$', patternErrorMessage: 'FR|BE puis chiffres', 'x-labels': { 'a|b': 'A|B' }, 'x-labelsRestricted': true }
    ]))
    const row = text.split('\n').find(l => l.startsWith('| `pays`'))!
    assert.ok(row.includes('pattern: ^(FR\\|BE)\\d+$ (FR\\|BE puis chiffres)'), row)
    assert.ok(row.includes('a\\|b=A\\|B'), row)
    assert.equal(row.split(/(?<!\\)\|/).length, 6, row)
  })

  test('a restricted label list is shown whole', () => {
    const keys = Array.from({ length: 25 }, (_, i) => `k${i}`)
    const { text } = formatDescribeDataset(rest([{ key: 'c', type: 'string', 'x-labels': labels(keys), 'x-labelsRestricted': true }]))
    for (const k of keys) assert.ok(text.includes(`${k}=${k.toUpperCase()}`), k)
    assert.ok(!text.includes('total)'), text)
  })

  test('recommends the forms for a column whose values come from a request', () => {
    const { text } = formatDescribeDataset(rest(schema))
    assert.ok(text.trimEnd().endsWith('Writing lines: use the forms datafair_create_line and datafair_edit_line; they suggest the accepted values of commune (form_getFieldSuggestions). datafair_bulk_lines also works for many lines, with the exact keys of those columns.'), text)
  })

  test('recommends datafair_bulk_lines without such a column', () => {
    const noFrom = schema.map(c => { const { 'x-fromUrl': _f, ...rest } = c as any; return rest })
    const { text } = formatDescribeDataset(rest(noFrom))
    assert.ok(text.trimEnd().endsWith('Writing lines: use datafair_bulk_lines, for one line or many; the table above gives every rule a line must meet.'), text)
  })

  test('a read-only column with x-fromUrl is not named', () => {
    assert.ok(writingLinesAdvice([{ ...commune, 'x-extension': 'e', 'x-calculated': true }]).startsWith('Writing lines: use datafair_bulk_lines'))
  })

  test('says nothing of writing to a caller who may only read the lines', () => {
    const { text } = formatDescribeDataset({ ...rest(schema), userPermissions: ['readDescription', 'readLines'] })
    assert.ok(!text.includes('Writing lines:'), text)
    assert.ok(formatDescribeDataset({ ...rest(schema), userPermissions: ['readLines', 'bulkLines'] }).text.includes('Writing lines:'))
  })

  test('pipes of a title, a concept, labels or enum values do not add table columns', () => {
    const { text } = formatDescribeDataset(rest([
      { key: 'statut', type: 'string', title: 'Ouvert|Fermé', 'x-concept': { title: 'Statut|État' }, enum: ['a|b', 'c'], 'x-labels': { 'x|y': 'X|Y' } }
    ]))
    const row = text.split('\n').find(l => l.startsWith('| `statut`'))!
    assert.equal(row.split(/(?<!\\)\|/).length, 6, row)
    for (const part of ['Ouvert\\|Fermé', 'Statut\\|État', 'a\\|b', 'x\\|y=X\\|Y']) assert.ok(row.includes(part), part)
  })

  test('says nothing of writing for a file dataset', () => {
    const { text } = formatDescribeDataset({ ...rest(schema), isRest: undefined })
    assert.ok(!text.includes('Writing lines:'), text)
  })
})

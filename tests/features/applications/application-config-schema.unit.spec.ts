/* eslint-disable no-template-curly-in-string -- the schemas carry ${...} templates the form evaluates */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { completeConfigSchema, resolveConfigSchemaContext, applicationConfigContext } from '../../../shared/application-config-schema.ts'

const publicUrl = 'http://localhost:5600/data-fair'
const ctx = {
  owner: { type: 'organization', id: 'o1', name: 'Org 1' },
  ownerFilter: 'organization:o1',
  datasetFilter: 'owner=organization:o1&partOf=false,application:a1',
  remoteServiceFilter: 'privateAccess=organization:o1',
  publicUrl
}

test.describe('completeConfigSchema', () => {
  // the behaviour of the configuration form of the back-office, before it moved to a shared module
  test('fixes the dataset pickers of a vjsf 3 schema with a datasets tuple', () => {
    const schema = {
      type: 'object',
      definitions: {
        datasets: {
          type: 'array',
          items: { type: 'object', 'x-fromUrl': 'api/v1/datasets?q={q}&owner={context.owner.type}:{context.owner.id}' }
        }
      },
      properties: {
        datasets: {
          type: 'array',
          items: [
            { type: 'object', 'x-fromUrl': 'api/v1/datasets?q={q}&owner={context.owner.type}:{context.owner.id}' },
            { type: 'object', layout: { getItems: { url: 'api/v1/datasets?q={q}&${context.datasetFilter}' } } }
          ]
        },
        title: { type: 'string' }
      }
    }
    assert.deepEqual(completeConfigSchema(schema, {}), {
      type: 'object',
      definitions: {
        datasets: {
          type: 'array',
          items: { type: 'object', 'x-fromUrl': 'api/v1/datasets?q={q}&{context.datasetFilter}' }
        }
      },
      properties: {
        datasets: {
          type: 'array',
          minItems: 1,
          items: [
            { type: 'object', 'x-fromUrl': 'api/v1/datasets?q={q}&{context.datasetFilter}' },
            { type: 'object', layout: { getItems: { url: 'api/v1/datasets?q={q}&${context.datasetFilter}' } } }
          ]
        },
        title: { type: 'string' }
      },
      layout: 'expansion-panels'
    })
  })

  test('keeps a declared minItems and layout, patches the allOf branches, read-only datasets on demand', () => {
    const schema = {
      type: 'object',
      layout: { comp: 'tabs' },
      allOf: [{ properties: { datasets: { type: 'array', minItems: 2, items: [{ type: 'object' }, { type: 'object' }] } } }]
    }
    const completed = completeConfigSchema(schema, { roDataset: true })
    assert.deepEqual(completed.layout, { comp: 'tabs' })
    assert.equal(completed.allOf[0].properties.datasets.minItems, 2)
    assert.equal(completed.allOf[0].properties.datasets.readOnly, true)
  })
})

test.describe('resolveConfigSchemaContext', () => {
  test('replaces the context expressions and makes the fetch URLs absolute', () => {
    const schema = {
      type: 'object',
      properties: {
        datasets: {
          type: 'array',
          items: [{
            type: 'object',
            'x-fromUrl': 'api/v1/datasets?q={q}&{context.datasetFilter}',
            layout: { getItems: { url: 'api/v1/datasets?q={q}&${context.datasetFilter}' } }
          }]
        },
        apps: { type: 'string', layout: { getItems: { url: 'api/v1/applications?q={q}&owner=${context.owner.type}:${context.owner.id}&dataset=${rootData.datasets[0].id}' } } },
        icon: { type: 'string', layout: { getItems: { url: 'https://example.com/data-fair/api/v1/datasets/icons/lines?q={q}' } } },
        remote: { type: 'string', getItems: { url: { expr: 'api/v1/remote-services?${context.remoteServiceFilter}', type: 'js-tpl' } } },
        legacy: { type: 'string', layout: { getItems: { url: 'api/v1/datasets?\\${context.datasetFilter}' } } },
        attachment: { type: 'string', layout: { getItems: { expr: 'context.attachments' } } },
        unknown: { type: 'string', description: 'kept: {context.missing}' }
      }
    }
    const resolved = resolveConfigSchemaContext(schema, ctx)
    const datasetsItem = resolved.properties.datasets.items[0]
    assert.equal(datasetsItem['x-fromUrl'], `${publicUrl}/api/v1/datasets?q={q}&owner=organization:o1&partOf=false,application:a1`)
    assert.equal(datasetsItem.layout.getItems.url, `${publicUrl}/api/v1/datasets?q={q}&owner=organization:o1&partOf=false,application:a1`)
    assert.equal(resolved.properties.apps.layout.getItems.url, `${publicUrl}/api/v1/applications?q={q}&owner=organization:o1&dataset=\${rootData.datasets[0].id}`)
    assert.equal(resolved.properties.icon.layout.getItems.url, 'https://example.com/data-fair/api/v1/datasets/icons/lines?q={q}')
    assert.deepEqual(resolved.properties.remote.getItems.url, { expr: `${publicUrl}/api/v1/remote-services?privateAccess=organization:o1`, type: 'js-tpl' })
    assert.equal(resolved.properties.legacy.layout.getItems.url, `${publicUrl}/api/v1/datasets?owner=organization:o1&partOf=false,application:a1`)
    assert.deepEqual(resolved.properties.attachment.layout.getItems, { expr: 'context.attachments' })
    assert.equal(resolved.properties.unknown.description, 'kept: {context.missing}')
    // the input is left untouched
    assert.equal(schema.properties.datasets.items[0]['x-fromUrl'], 'api/v1/datasets?q={q}&{context.datasetFilter}')
  })

  test('turns an expression that is a context value alone into its literal', () => {
    const attachments = [{ name: 'logo.png', title: 'Logo' }]
    const schema = {
      type: 'object',
      properties: {
        image: { type: 'string', layout: { getItems: { expr: 'context.attachments', itemKey: 'data.name' } } },
        other: { type: 'string', layout: { getItems: { expr: 'context.attachments.filter(a => a.title)' } } }
      }
    }
    const resolved = resolveConfigSchemaContext(schema, { ...ctx, attachments })
    assert.deepEqual(resolved.properties.image.layout.getItems, { expr: JSON.stringify(attachments), itemKey: 'data.name' })
    assert.equal(resolved.properties.other.layout.getItems.expr, 'context.attachments.filter(a => a.title)')
  })

  test('opens the root to additional properties unless the schema decides', () => {
    assert.equal(resolveConfigSchemaContext({ type: 'object' }, ctx).additionalProperties, true)
    assert.equal(resolveConfigSchemaContext({ type: 'object', additionalProperties: false }, ctx).additionalProperties, false)
  })
})

test.describe('applicationConfigContext', () => {
  test('filters the pickers on the owner, its department, and the family of the application', () => {
    const owner = { type: 'organization', id: 'o1', name: 'Org 1', department: 'd1' }
    assert.deepEqual(applicationConfigContext({ id: 'a1', owner }), {
      owner,
      ownerFilter: 'organization:o1:d1',
      datasetFilter: 'owner=organization:o1:d1&partOf=false,application:a1',
      remoteServiceFilter: 'privateAccess=organization:o1:d1',
      attachments: []
    })
    const fragment = applicationConfigContext({ id: 'a2', owner, partOf: { type: 'application', id: 'a1' } }, { fullOrg: true })
    assert.equal(fragment.datasetFilter, 'owner=organization:o1&partOf=false,application:a1')
  })
})

import jsonSchema from '@data-fair/lib-utils/json-schema.js'
import applicationSchema from '#types/application/schema.js'

const body = jsonSchema(applicationSchema)
  // the base application is named by its url or by baseApp.id (one of them, checked by the route)
  .removeFromRequired(['id', 'slug', 'title', 'owner', 'url'])
  // the bin marker is managed by the server (DELETE / restore), a write must not hide an application
  .removeProperties(['shelved', 'originSite', 'proposedFrom'])
  .set({ 'x-exports': ['validate', 'types'] })
  .removeId()
  .schema

body.properties['initFrom'] = {
  type: 'object',
  required: ['application'],
  properties: {
    application: {
      type: 'string'
    }
  }
}

export default {
  $id: 'https://github.com/data-fair/data-fair/applications/post-req',
  title: 'Post application req',
  'x-exports': ['validate', 'types', 'resolvedSchema'],
  type: 'object',
  required: ['body'],
  properties: { body }
}

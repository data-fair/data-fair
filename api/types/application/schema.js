import owner from '../../contract/owner.js'
import eventBy from '../../contract/event-by.js'
import publicationSchema from '../../contract/publication.js'

const baseAppReference = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    url: { type: 'string' },
    meta: {
      type: 'object'
    },
    title: { type: 'string' },
    applicationName: { type: 'string' },
    version: { type: 'string' },
    description: { type: 'string', description: 'The description of the base application. A deprecated one names its replacement here.' },
    deprecated: { type: 'boolean' },
    upgrade: {
      type: 'object',
      readOnly: true,
      description: 'The newer version of the base application the owner may move to (read with the application, never stored).',
      properties: {
        url: { type: 'string' },
        version: { type: 'string' },
        title: { type: 'string' }
      }
    }
  }
}

export default {
  $id: 'https://github.com/data-fair/data-fair/application',
  title: 'Application',
  'x-exports': ['types', 'validate', 'resolvedSchema'],
  type: 'object',
  additionalProperties: false,
  required: ['id', 'slug', 'url', 'title', 'owner'],
  properties: {
    id: {
      type: 'string',
      description: 'Globally unique identifier of the application',
      pattern: '^[a-z0-9_\\-]+$'
    },
    slug: {
      type: 'string',
      description: 'Identifier of the application, usually a slug for URL readability (unique inside the tenant)',
      pattern: '^[a-z0-9]{1}[a-z0-9_\\-]*[a-z0-9]{1}$'
    },
    href: {
      type: 'string',
      description: 'Readonly field. The URL where this resource can be fetched'
    },
    page: {
      type: 'string',
      description: 'Readonly field. The URL where this resource can be viewed in the UI'
    },
    title: {
      type: 'string',
      description: 'Short title of the application'
    },
    summary: {
      type: 'string',
      description: 'Short description of the application'
    },
    description: {
      type: 'string',
      description: 'Detailed description of the application'
    },
    image: {
      type: 'string',
      description: 'URL of an image illustrating the application'
    },
    applicationName: {
      type: 'string',
      description: 'Identifier of the origin application'
    },
    createdBy: eventBy,
    updatedBy: eventBy,
    createdAt: {
      type: 'string',
      description: 'Creation date of this application',
      format: 'date-time'
    },
    updatedAt: {
      type: 'string',
      description: 'Date of the last update for this application',
      format: 'date-time'
    },
    lastConfigured: {
      type: 'string',
      description: 'Date of the last validation of a configuration for this application',
      format: 'date-time'
    },
    status: {
      type: 'string',
      enum: ['created', 'configured-draft', 'configured', 'error']
    },
    owner,
    configuration: { $ref: 'https://github.com/data-fair/data-fair/app-config' },
    configurationDraft: { $ref: 'https://github.com/data-fair/data-fair/app-config' },
    url: {
      type: 'string',
      deprecated: true,
      description: 'The URL the base application is located at (replaced by baseApp.url)'
    },
    urlDraft: {
      type: 'string',
      description: 'The URL the base application for the draft configuration is located at (replaced by baseAppDraft.url)'
    },
    baseApp: baseAppReference,
    baseAppDraft: baseAppReference,
    errorMessage: {
      oneOf: [
        { type: 'string' },
        { type: 'object', properties: { message: { type: 'string' } } }
      ]
    },
    errorMessageDraft: {
      oneOf: [
        { type: 'string' },
        { type: 'object', properties: { message: { type: 'string' } } }
      ]
    },
    publications: {
      type: 'array',
      description: 'References to all the catalogs the application metadata is published too',
      items: publicationSchema
    },
    publicationSites: {
      type: 'array',
      description: 'References to all sites the application is exposed in.',
      items: {
        type: 'string'
      }
    },
    requestedPublicationSites: {
      type: 'array',
      description: 'References to all sites the application would be exposed in if validated by an admin.',
      items: {
        type: 'string'
      }
    },
    topics: {
      type: 'array',
      title: 'Topics list',
      layout: { itemTitle: 'item.title' },
      items: {
        $ref: 'https://github.com/data-fair/data-fair/topic'
      }
    },
    shelved: {
      type: 'object',
      readOnly: true,
      description: 'Present when the application is in the bin (corbeille). Managed by the server, not patchable.',
      required: ['at', 'by'],
      additionalProperties: false,
      properties: {
        at: { type: 'string', format: 'date-time' },
        by: {
          type: 'object',
          required: ['id', 'name'],
          additionalProperties: false,
          properties: { id: { type: 'string' }, name: { type: 'string' } }
        },
        cascade: { type: 'boolean', const: true, description: 'This fragment was shelved because of its parent.' },
        purging: { type: 'string', format: 'date-time', description: 'Set while a purge of this item runs (claim), a restore is refused meanwhile.' }
      }
    },
    partOf: {
      type: 'object',
      description: 'Declares this application as a fragment of another application. A fragment inherits a derived ACL from its parent, is hidden from listings by default and is deleted with its parent. Only its parent and the parent\'s other fragments should use it: the readers of any other application get no access to it and lose it when the parent is deleted. To reuse it elsewhere, detach it first (partOf: null).',
      additionalProperties: false,
      required: ['type', 'id'],
      properties: {
        type: { type: 'string', enum: ['dataset', 'application'] },
        id: { type: 'string' }
      }
    },
    originSite: {
      type: 'string',
      readOnly: true,
      description: 'Set on a visualisation created by a user on a portal: the publication site ("<type>:<id>") it belongs to. Set by the server from the request host, never from a body.'
    },
    proposedFrom: {
      type: 'object',
      readOnly: true,
      description: 'Set on the copy of a user visualisation that a portal received as a reuse proposal: the visualisation it was copied from.',
      required: ['site', 'application'],
      properties: {
        site: { type: 'string' },
        application: { type: 'string' },
        submitter: { type: 'object', properties: { type: { type: 'string' }, id: { type: 'string' } } }
      }
    },
    extras: {
      type: 'object',
      description: 'An object for extra content from client services of data-fair'
    },
    preferLargeDisplay: {
      type: 'boolean',
      default: false
    },
    attachments: {
      type: 'array',
      items: {
        type: 'object',
        required: ['title', 'name'],
        properties: {
          title: {
            type: 'string',
            title: 'Attachment title',
            layout: { props: { outlined: true, dense: true } }
          },
          name: {
            layout: 'none',
            type: 'string',
            description: 'Name of the file that was used to create or update this attachment'
          },
          size: {
            layout: 'none',
            type: 'number',
            description: 'Size of the file on disk'
          },
          mimetype: {
            layout: 'none',
            type: 'string',
            description: 'Mime type of the file'
          },
          updatedAt: {
            layout: 'none',
            type: 'string',
            description: 'Date of the last update for this attachment',
            format: 'date-time'
          },
          url: {
            layout: 'none',
            readOnly: true,
            type: 'string',
            title: 'URL'
          }
        }
      }
    },
    permissions: { $ref: 'https://github.com/data-fair/data-fair/permissions' }
  }
}

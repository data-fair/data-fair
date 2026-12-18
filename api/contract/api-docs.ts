import type { SessionStateAuthenticated } from '@data-fair/lib-express'
import type { AgentRoot } from '@data-fair/openapi-mcp'
import config from '#config'
import { resolvedSchema as dataset } from '#types/dataset/index.ts'
import { resolvedSchema as datasetPost } from '../doc/datasets/post-req/index.js'
import { resolvedSchema as datasetPatch } from '../doc/datasets/patch-req/index.js'
import { resolvedSchema as application } from '../types/application/.type/index.js'
import { resolvedSchema as applicationPatchReq } from '../doc/applications/patch-req/.type/index.js'
import { resolvedSchema as applicationPostReq } from '../doc/applications/post-req/.type/index.js'
import privateDatasetAPIDocs from './dataset-private-api-docs.ts'
import applicationAPIDocs from './application-api-docs.ts'
import { withAgentTextProperty } from './dataset-api-docs.ts'
import * as utils from './utils.js'
import { oauth2Scheme, applyOauth2Security, agentSecurity } from './scopes-security.ts'
import publicationSitesSchema from './publication-sites.js'
import pJson from './p-json.js'
import { root as xAgentRoot, operations as xAgent, datasetSchemaKeyHint, datasetSchemaCalculatedHint, withDatasetLabels, withApplicationLabels } from './x-agent.ts'
import { consistencyGuide } from './consistency-guide.ts'

// a publication site as the settings return it: the fields of the settings schema a publication uses
const publicationSiteSchema = (() => {
  const { properties } = publicationSitesSchema(false).items as { properties: Record<string, any> }
  const keys = ['type', 'id', 'department', 'title', 'url', 'datasetUrlTemplate', 'applicationUrlTemplate', 'private']
  return {
    type: 'object',
    required: ['type', 'id', 'url'],
    properties: Object.fromEntries(keys.map(k => {
      const { layout, readOnly, default: _default, ...property } = properties[k]
      return [k, property]
    }))
  }
})()

const datasetIdParam = {
  in: 'path',
  name: 'id',
  description: "Identifiant du jeu de données. L'identifiant de publication (`slug`) fonctionne aussi lorsque l'API est appelée depuis un portail.",
  required: true,
  schema: { type: 'string', title: 'Identifiant du jeu de données' }
}

const applicationIdParam = {
  in: 'path',
  name: 'id',
  description: "Identifiant de l'application. L'identifiant de publication (`slug`) fonctionne aussi lorsque l'API est appelée depuis un portail.",
  required: true,
  schema: { type: 'string', title: "Identifiant de l'application" }
}

const binItemParams = [
  { in: 'path', name: 'type', required: true, schema: { type: 'string', enum: ['datasets', 'applications'] } },
  { in: 'path', name: 'id', required: true, schema: { type: 'string' } }
]

/** Wraps a description into a text/plain OpenAPI response object. */
const textPlainResponse = (description: string) => ({
  description,
  content: {
    'text/plain': { schema: { type: 'string' } }
  }
})

// Reusable error response refs for top-level routes.
const readErrorResponses = {
  401: { $ref: '#/components/responses/Unauthorized' },
  403: { $ref: '#/components/responses/Forbidden' },
  404: { $ref: '#/components/responses/NotFound' }
}
// Writes on a collection (POST) or create-or-update where the resource always exists by the end:
// no 404 since the operation itself produces the resource.
const writeErrorResponses = {
  400: { $ref: '#/components/responses/BadRequest' },
  401: { $ref: '#/components/responses/Unauthorized' },
  403: { $ref: '#/components/responses/Forbidden' }
}
const errorResponses = {
  400: { $ref: '#/components/responses/BadRequest' },
  ...readErrorResponses
}

/**
 * Minimal structural type for the OpenAPI v3.1 document we build here.
 * `paths` and `components.schemas` stay loose (`Record<string, any>`) because they are
 * mutated dynamically and hold resolved JSON Schema objects whose shape varies.
 */
type RootApiDoc = {
  openapi: string
  info: Record<string, any>
  'x-agent'?: AgentRoot
  servers: { url: string, description?: string }[]
  components: {
    schemas: Record<string, any>
    securitySchemes: Record<string, any>
    responses: Record<string, any>
  }
  security: Record<string, string[]>[]
  paths: Record<string, any>
  externalDocs?: { description?: string, url: string }
  tags?: { name: string }[]
}

/**
 * Builds the merged root OpenAPI documentation served at /api-docs.json.
 * Combines top-level CRUD (datasets, applications) with the per-dataset routes built by
 * `privateDatasetAPIDocs` in `merged` mode, which produces every possible dataset route
 * with tags already prefixed for the merged drawer.
 */
/** The dataset component with the agent hints on the column key and flag; a clone, the resolved schema is shared. */
const annotateDatasetSchema = (schema: any) => {
  const out = withAgentTextProperty(schema)
  const column = out?.properties?.schema?.items?.properties
  if (column?.key) column.key['x-agent'] = datasetSchemaKeyHint
  if (column?.['x-calculated']) column['x-calculated']['x-agent'] = datasetSchemaCalculatedHint
  return out
}

/**
 * The application component with the base application reduced, for the agent tools, to what names it
 * (id, url, meta and its title): its datasetsFilters are kilobytes of configuration-form rules, and
 * its mongo _id means nothing to an agent.
 */
const annotateApplicationSchema = (schema: any) => {
  const out = structuredClone(schema)
  for (const key of ['baseApp', 'baseAppDraft']) {
    const ref = out?.properties?.[key]
    if (ref) ref.properties = { ...ref.properties, _id: { type: 'string', 'x-agent': { exclude: true } }, datasetsFilters: { type: 'array', 'x-agent': { exclude: true } } }
  }
  return out
}

/**
 * The creation body of an application names its base application by `url` (the schema's deprecated stored
 * field, replaced by baseApp.url in the stored application) or by `baseApp.id`, which the server resolves to the
 * url of a base application the owner may use. The agent tool offers only the id: a url is an external address
 * the automatic call reviewer stops when the person did not give it.
 */
const annotateApplicationPost = (schema: any) => {
  const out = structuredClone(schema)
  const { deprecated, ...url } = out.properties.url
  out.properties.url = { ...url, description: 'The url of the base application the application is created from, as GET /base-applications lists it. Or give baseApp.id instead.' }
  out.properties.baseApp = {
    type: 'object',
    description: 'The base application the application is created from, by its id: { "id": "<id>" }.',
    required: ['id'],
    properties: { id: { type: 'string', description: 'The "id" of a datafair_list_base_applications result.' } }
  }
  // at creation: the stored schema's text is about detaching (an admin act), and an application is never a fragment of a dataset (400)
  out.properties.partOf = {
    ...out.properties.partOf,
    description: 'Creates the application as a sub-application (fragment) of a dashboard: { "type": "application", "id": <the dashboard\'s id> }. The dashboard must be the account\'s and writable by you.',
    properties: { ...out.properties.partOf.properties, type: { type: 'string', enum: ['application'] } }
  }
  return out
}

/** A base application as the listing returns it (api/src/base-applications/router.ts), with the agent hints. */
const baseApplicationSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    url: { type: 'string', description: "URL de l'application de base, à donner à la création d'une application (ou son id, `baseApp.id`)." },
    applicationName: { type: 'string' },
    version: { type: 'string' },
    category: { type: 'string' },
    needs: { type: 'string', description: 'Les jeux de données que sa configuration demande, en une phrase.' },
    meta: {
      type: 'object',
      description: "Les balises meta de l'application de base (df:filter-concepts, df:sync-state, df:overflow…).",
      // the metas an agent choosing a base application needs; the others are rendering details
      properties: Object.fromEntries(['title', 'description', 'viewport', 'application-name', 'df:vjsf', 'df:sync-config', 'df:capture-delay', 'thumbnail']
        .map(key => [key, { type: 'string', 'x-agent': { exclude: true } }])),
      additionalProperties: { type: 'string' }
    },
    image: { type: 'string', 'x-agent': { exclude: true } },
    thumbnail: { type: 'string', 'x-agent': { exclude: true } },
    datasetsFilters: { type: 'array', 'x-agent': { exclude: true } },
    privateAccess: { type: 'array', 'x-agent': { exclude: true } },
    _id: { type: 'string', 'x-agent': { exclude: true } }
  }
}

/** The operations of the per-application document mounted on the root one: the tools, and the operations their forms read. */
const mountedApplicationOperations = ['readConfig', 'writeConfig', 'readConfigSchema', 'getPermissions', 'setPermissions']
/** operationIds the root document already gives to the dataset operations */
const applicationOperationIds: Record<string, string> = { getPermissions: 'getApplicationPermissions', setPermissions: 'setApplicationPermissions' }

/**
 * The multipart body of POST /datasets and PUT /datasets/{id}, as the upload routes read it
 * (api/src/datasets/utils/upload.ts, getFiles and getFormBody): the data file, an attachments
 * archive, and the metadata — one `body` part holding JSON, or one part per property. Nothing is
 * required: a dataset is also created from another one (initFrom), editable or virtual, without
 * a file.
 */
const datasetPostMultipart = {
  type: 'object',
  properties: {
    // First on purpose: the metadata `attachments` property would otherwise shadow the zip `attachments` part below.
    ...datasetPost.properties.body.properties,
    file: {
      type: 'string',
      format: 'binary',
      description: "Le fichier de données. Son type est déduit de l'extension de son nom (.csv, .tsv, .xlsx, .ods, .geojson, .zip d'un shapefile…). Le champ peut aussi s'appeler `dataset`."
    },
    attachments: { type: 'string', format: 'binary', description: 'Archive .zip des pièces jointes référencées par les lignes.' },
    // Not `contentMediaType: application/json`: in OpenAPI 3.1 that marks a part as a file, and a
    // generated agent tool would ask for a file URL here.
    body: { type: 'string', description: 'Les métadonnées, en JSON. Si cette partie est présente, les autres parties de métadonnées sont ignorées.' }
  }
}

export default (publicUrl: string = config.publicUrl, sessionState?: SessionStateAuthenticated) => {
  const api: RootApiDoc = {
    openapi: '3.1.0',
    info: {
      title: 'API Data Fair',
      description: `
Cette documentation interactive à destination des développeurs permet de gérer les ressources de ce service de publication de données et de consommer les opérations applicables aux jeux de données (toutes variantes confondues : fichier, éditable, virtuel, métadonnées seules, master data), incluant les opérations privées et d'administration.

Les opérations réellement exposées pour un jeu de données particulier dépendent de son type et de sa configuration. Pour un jeu de données précis, sa propre documentation reste accessible via \`/datasets/{id}/api-docs.json\` (publique) ou \`/datasets/{id}/private-api-docs.json\` (privée).

Les opérations spécifiques à une application particulière (configuration, journal, pièces jointes, etc.) ainsi que les services distants disposent chacune de leur propre documentation séparée.

Pour utiliser cette API dans un programme vous aurez besoin d'une clé que vous pouvez créer dans vos paramètres personnels ou dans les paramètres d'une organisation dont vous êtes administrateur.

Pour des exemples simples de publication de données vous pouvez consulter la <a href="https://docs.koumoul.com/pages-contribution/exemples-api" target="_blank">documentation sur ce sujet</a>.
` + consistencyGuide(),
      version: pJson.version,
      'x-api-id': 'data-fair',
      ...config.info
    },
    'x-agent': xAgentRoot,
    servers: [{
      url: `${publicUrl}/api/v1`,
      description: `Instance Data Fair - ${new URL(publicUrl).hostname}`
    }],
    components: {
      schemas: {
        dataset: annotateDatasetSchema(dataset),
        datasetPatch: datasetPatch.properties.body,
        datasetPost: datasetPostMultipart,
        application: annotateApplicationSchema(application),
        applicationPatch: applicationPatchReq.properties.body,
        applicationPost: annotateApplicationPost(applicationPostReq.properties.body),
      },
      securitySchemes: {
        apiKey: {
          type: 'apiKey',
          in: 'header',
          name: 'x-apiKey'
        },
        sdCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'id_token'
        },
        oauth2: oauth2Scheme()
      },
      responses: {
        BadRequest: textPlainResponse('Requête invalide : corps de requête mal formé, paramètres manquants ou contraintes métier non respectées.'),
        Unauthorized: textPlainResponse("Non authentifié : aucune session ni clé d'API valide n'a été fournie."),
        Forbidden: textPlainResponse('Permissions insuffisantes pour effectuer cette opération.'),
        NotFound: textPlainResponse("La ressource demandée n'existe pas.")
      }
    },
    security: [{ apiKey: [] }, { sdCookie: [] }],
    paths: {
      '/ping': {
        get: {
          summary: "Obtenir l'état de santé du service",
          description: 'Vérifier que le service est opérationnel.',
          operationId: 'ping',
          tags: ['Administration'],
          'x-operationType': 'http://schema.org/CheckAction',
          responses: {
            200: textPlainResponse('Service ok.'),
            500: textPlainResponse('Service ko.')
          }
        }
      },
      '/platform/ping': {
        get: {
          summary: "Obtenir l'état de diffusion de la plateforme",
          description: 'Vérifier que la diffusion des données fonctionne : lectures de ce service, service d\'authentification et portails. Résultat mis en cache 5 secondes.',
          operationId: 'pingPlatform',
          tags: ['Administration'],
          'x-operationType': 'http://schema.org/CheckAction',
          responses: {
            200: textPlainResponse('Plateforme ok.'),
            500: textPlainResponse('Plateforme ko.')
          }
        }
      },
      '/api-docs.json': {
        get: {
          summary: 'Obtenir la documentation OpenAPI',
          description: 'Accéder à cette documentation au format OpenAPI v3.',
          operationId: 'getApiDoc',
          tags: ['Administration'],
          responses: {
            200: {
              description: "La documentation de l'API.",
              content: {
                'application/json': { schema: { type: 'object' } }
              }
            }
          }
        }
      },
      '/vocabulary': {
        get: {
          summary: 'Lister les concepts',
          description: 'Récupérer la liste des concepts utilisables pour annoter la donnée sur ce service.',
          operationId: 'getVocabulary',
          tags: ['Administration'],
          responses: {
            200: {
              description: 'La liste des concepts.',
              content: {
                'application/json': {
                  schema: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        title: { type: 'string' },
                        description: { type: 'string' },
                        identifiers: {
                          type: 'array',
                          items: { type: 'string' }
                        },
                        type: { type: 'string' },
                        tag: { type: 'string' }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      '/projections': {
        get: {
          summary: 'Rechercher des projections',
          description: 'Rechercher une projection du registre EPSG par code ou titre. Sans recherche, la liste par défaut du déploiement est retournée.',
          operationId: 'listProjections',
          tags: ['Administration'],
          parameters: [
            { in: 'query', name: 'q', description: 'Recherche sur le code et le titre.', schema: { type: 'string' } },
            { in: 'query', name: 'size', description: 'Nombre maximal de résultats.', schema: { type: 'integer', default: 20, minimum: 1, maximum: 100 } }
          ],
          responses: {
            200: {
              description: 'La liste des projections.',
              content: {
                'application/json': {
                  schema: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        code: { type: 'string' },
                        title: { type: 'string' }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      '/datasets': {
        get: {
          summary: 'Lister les jeux de données',
          description: 'Récupérer la liste des jeux de données.',
          operationId: 'listDatasets',
          'x-agent': xAgent.listDatasets,
          tags: ['Jeux de données (JDD)'],
          parameters: [
            utils.qParam,
            ...utils.ownerParams,
            utils.booleanParam('raw', 'Ne pas inclure les champs calculés'),
            utils.selectParam(Object.keys(dataset.properties)),
            utils.filterParam('ids', 'Identifiants de jeux de données', 'Restreindre sur un ou plusieurs identifiants de jeux de données.'),
            utils.filterParam('filename', 'Restreindre sur les noms de fichier'),
            utils.filterParam('concepts', 'Identifiants de concepts', 'Restreindre les jeux de données sur un ou plusieurs identifiants de concepts.'),
            utils.filterParam('topics', 'Identifiants de thématiques', 'Restreindre les jeux de données sur un ou plusieurs identifiants de thématiques.'),
            utils.filterParam('field-type', 'Restreindre sur les types de colonnes'),
            utils.filterParam('field-format', 'Restreindre sur les formats des colonnes textes'),
            utils.filterParam('publicationSites', 'Portails de publication', 'Restreindre aux jeux de données publiés sur un ou plusieurs portails (clés `<type>:<id>`).'),
            utils.booleanParam('file', 'Restreindre aux jeux avec fichiers attachés'),
            utils.booleanParam('rest', 'Restreindre aux jeux éditables'),
            utils.booleanParam('bbox', 'Restreindre aux jeux géographiques'),
            utils.booleanParam('queryable', 'Restreindre aux jeux requêtables et utilisables dans des applications'),
            ...utils.paginationParams,
            ...utils.visibilityParams
          ],
          responses: {
            200: {
              description: "Liste des jeux de données que l'utilisateur est autorisé à voir.",
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      count: {
                        type: 'number',
                        description: 'Nombre total de jeux de données.'
                      },
                      results: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/dataset' }
                      }
                    }
                  }
                }
              }
            },
            ...errorResponses
          }
        },
        post: {
          summary: 'Créer un jeu de données',
          description: 'Créer un nouveau jeu de données.',
          'x-agent': xAgent.postDataset,
          operationId: 'postDataset',
          tags: ['Jeux de données (JDD)'],
          requestBody: {
            description: 'Fichier à charger et autres informations.',
            required: true,
            content: {
              'multipart/form-data': {
                schema: { $ref: '#/components/schemas/datasetPost' }
              }
            }
          },
          responses: {
            201: {
              description: 'Le jeu de données créé.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/dataset' }
                }
              }
            },
            ...writeErrorResponses,
            413: textPlainResponse('Fichier trop volumineux pour le jeu de données.'),
            429: textPlainResponse('Quota de stockage du propriétaire dépassé, ou trop de requêtes.')
          }
        }
      },
      '/catalog/datasets': {
        get: {
          summary: 'Lister les jeux de données du portail',
          description: "Récupérer la liste des jeux de données publiés sur le portail depuis lequel l'API est appelée. Indisponible depuis le back-office.",
          operationId: 'listCatalogDatasets',
          'x-agent': xAgent.listCatalogDatasets,
          tags: ['Jeux de données (JDD)'],
          parameters: [
            utils.qParam,
            utils.selectParam(Object.keys(dataset.properties)),
            utils.booleanParam('files', 'Restreindre aux jeux avec fichiers attachés'),
            utils.booleanParam('bbox', 'Restreindre aux jeux géographiques'),
            utils.booleanParam('queryable', 'Restreindre aux jeux requêtables et utilisables dans des applications'),
            ...utils.paginationParams
          ],
          responses: {
            200: {
              description: 'Les jeux de données publiés sur le portail.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      count: { type: 'number', description: 'Nombre total de jeux de données' },
                      results: { type: 'array', items: { $ref: '#/components/schemas/dataset' } }
                    }
                  }
                }
              }
            },
            ...errorResponses
          }
        }
      },
      '/datasets/{id}': {
        parameters: [datasetIdParam],
        put: {
          summary: 'Créer ou mettre à jour un jeu de données',
          description: 'Créer ou mettre à jour un jeu de données en spécifiant son identifiant.',
          operationId: 'putDataset',
          tags: ['JDD / Métadonnées'],
          requestBody: {
            description: 'Fichier à charger et autres informations.',
            required: true,
            content: {
              'multipart/form-data': {
                schema: { $ref: '#/components/schemas/datasetPost' }
              }
            }
          },
          responses: {
            201: {
              description: 'Jeu de données créé.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/dataset' }
                }
              }
            },
            200: {
              description: 'Jeu de données modifié.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/dataset' }
                }
              }
            },
            ...writeErrorResponses,
            413: textPlainResponse('Fichier trop volumineux pour le jeu de données.'),
            429: textPlainResponse('Quota de stockage du propriétaire dépassé, ou trop de requêtes.')
          }
        }
      },
      '/applications': {
        get: {
          summary: 'Lister les applications',
          description: 'Récupérer la liste des applications.',
          operationId: 'listApplications',
          'x-agent': xAgent.listApplications,
          tags: ['Applications'],
          parameters: [
            utils.qParam,
            ...utils.ownerParams,
            utils.booleanParam('raw', 'Ne pas inclure les champs calculés'),
            utils.selectParam(Object.keys(application.properties)),
            utils.filterParam('ids', 'Restreindre sur les identifiants'),
            utils.filterParam('dataset', 'Restreindre sur les jeux de données utilisés'),
            utils.filterParam('publicationSites', 'Portails de publication', 'Restreindre aux applications publiées sur un ou plusieurs portails (clés `<type>:<id>`).'),
            { in: 'query', name: 'sort', description: 'Tri : des champs séparés par des virgules, préfixés par `-` pour un ordre décroissant (`-createdAt` par défaut sans recherche textuelle, la pertinence avec).', required: false, schema: { type: 'string' } },
            utils.booleanParam('count', 'Compter les résultats', 'Avec `false`, le total (`count`) n\'est pas calculé.'),
            { in: 'query', name: 'service', description: 'Restreindre aux applications utilisant ce service distant (son identifiant ou son URL).', required: false, schema: { type: 'string' } },
            { in: 'query', name: 'originSite', description: "Restreindre aux visualisations créées par les utilisateurs d'un portail, `<type>:<id>` de son site de publication. Sur le domaine du portail, seules celles de l'utilisateur connecté (`mine=true`).", required: false, schema: { type: 'string' } },
            utils.booleanParam('filterConcepts', 'Filtres par concept', 'Seulement les applications dont l\'application de base applique les filtres par concept qu\'un tableau de bord lui transmet.'),
            utils.booleanParam('syncState', 'État dans l\'URL', 'Seulement les applications dont l\'application de base garde son état (filtres, sélection) dans son URL.'),
            utils.booleanParam('overflow', 'Hauteur variable', 'Seulement les applications dont la hauteur suit leur contenu.'),
            utils.booleanParam('baseAppOutdated', 'Applications à maintenir', 'Seulement les applications dont l\'application de base est dépréciée (sa description nomme son remplaçant) ou a une version plus récente utilisable par le compte actif.'),
            utils.filterParam('partOf', 'Sous-applications', 'Les sous-applications, masquées par défaut : `application:<id>` celles d\'une application, `true` toutes, `false` aucune (le défaut) ; plusieurs valeurs séparées par des virgules s\'additionnent.'),
            ...utils.paginationParams,
            ...utils.visibilityParams
          ],
          responses: {
            200: {
              description: "Liste des applications que l'utilisateur est autorisé à voir.",
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      count: {
                        type: 'number',
                        description: "Nombre total d'applications."
                      },
                      results: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/application' }
                      }
                    }
                  }
                }
              }
            },
            ...errorResponses
          }
        },
        post: {
          summary: 'Configurer une application',
          description: 'Créer une nouvelle application.',
          operationId: 'postApplication',
          'x-agent': xAgent.postApplication,
          tags: ['Applications'],
          requestBody: {
            description: "Les informations de configuration de l'application.",
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/applicationPost' }
              }
            }
          },
          responses: {
            201: {
              description: "Les informations de configuration de l'application.",
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/application' }
                }
              }
            },
            ...writeErrorResponses
          }
        }
      },
      '/base-applications': {
        get: {
          summary: 'Lister les applications de base',
          description: "Récupérer les applications de base (modèles d'applications) à partir desquelles une application peut être créée : publiques, et réservées aux comptes de `privateAccess`.",
          operationId: 'listBaseApplications',
          'x-agent': xAgent.listBaseApplications,
          tags: ['Applications'],
          // the catalog of base applications is read with any scope (allowAnyScope): its tool goes with the applications family
          security: agentSecurity('applications', 'read'),
          parameters: [
            { in: 'query', name: 'q', description: 'Recherche textuelle.', required: false, schema: { type: 'string' } },
            { in: 'query', name: 'privateAccess', description: 'Comptes `<type>:<id>` séparés par des virgules : ajoute les applications de base réservées à ces comptes (membres seulement).', required: false, schema: { type: 'string' } },
            { in: 'query', name: 'applicationName', description: "Le nom d'application (`applicationName`) d'une application de base : liste ses versions. Les versions dépréciées ne sont jamais listées.", required: false, schema: { type: 'string' } },
            { in: 'query', name: 'dataset', description: "L'identifiant d'un jeu de données, ou `any` pour ceux du compte : chaque application de base dit ce que sa configuration demanderait encore à ces données.", required: false, schema: { type: 'string' } },
            { in: 'query', name: 'userVisualisations', description: "Sur le domaine d'un portail : les applications de base qu'il propose à ses utilisateurs pour créer leurs visualisations.", required: false, schema: { type: 'boolean' } },
            { in: 'query', name: 'thumbnail', description: 'Taille de la vignette retournée, `<largeur>x<hauteur>`.', required: false, schema: { type: 'string' } },
            { in: 'query', name: 'html', description: 'Rendre la description en HTML (elle est en markdown).', required: false, schema: { type: 'boolean' } },
            { in: 'query', name: 'size', description: 'Nombre de résultats par page.', required: false, schema: { type: 'integer', default: 10 } },
            { in: 'query', name: 'page', description: 'Numéro de page.', required: false, schema: { type: 'integer', default: 1 } }
          ],
          responses: {
            200: {
              description: 'Les applications de base.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      count: { type: 'integer' },
                      results: { type: 'array', items: baseApplicationSchema },
                      hints: { type: 'array', items: { type: 'string' }, description: 'Conseils (en anglais) quand la recherche `q` ne trouve rien.' }
                    }
                  }
                }
              }
            },
            ...readErrorResponses
          }
        }
      },
      '/applications/{id}/preview': {
        parameters: [applicationIdParam],
        get: {
          summary: 'Prévisualiser une application',
          description: "Afficher l'application comme le ferait l'utilisateur authentifié et retourner une capture d'écran avec un rapport du rendu (erreurs, appels en échec, délai dépassé). Les paramètres `app_*` ouvrent l'application dans un état précis, comme pour la capture. Hors brouillon, une erreur que l'application déclare pendant le rendu la passe en erreur, comme quand un utilisateur qui peut modifier sa configuration l'ouvre.",
          operationId: 'previewApplication',
          'x-agent': xAgent.previewApplication,
          'x-permissionClass': 'read',
          tags: ['Applications'],
          parameters: [
            utils.booleanParam('draft', 'Ouvrir le brouillon de la configuration', 'Ouvrir la version brouillon de la configuration de l\'application (`false` par défaut).'),
            { in: 'query', name: 'viewport', description: "Taille de l'écran simulé.", required: false, schema: { type: 'string', enum: ['desktop', 'mobile'], default: 'desktop' } },
            utils.booleanParam('fullPage', 'Capturer toute la hauteur de la page', 'Capturer toute la hauteur de la page plutôt que le seul écran visible (`false` par défaut).')
          ],
          responses: {
            200: {
              description: 'Capture d\'écran et rapport du rendu.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['image', 'text', 'report'],
                    properties: {
                      image: {
                        type: 'object',
                        required: ['data', 'mediaType'],
                        properties: {
                          data: { type: 'string', description: 'Image en base64.' },
                          mediaType: { type: 'string', description: "Type de l'image, par exemple image/png." }
                        }
                      },
                      text: { type: 'string', description: 'Rapport lisible : page, erreurs de la console, requêtes en échec et arbre d\'accessibilité.' },
                      report: { type: 'object', description: 'Rapport structuré du rendu (url, finalUrl, verdict…).', additionalProperties: true }
                    }
                  }
                }
              }
            },
            ...readErrorResponses,
            429: { description: 'Trop de prévisualisations demandées, réessayer plus tard.', content: { 'text/plain': { schema: { type: 'string' } } } }
          }
        }
      },
      '/applications/{id}': {
        parameters: [applicationIdParam],
        get: {
          summary: "Lire les informations d'une application",
          description: "Récupérer les informations d'une application.",
          operationId: 'getApplication',
          'x-agent': xAgent.getApplication,
          tags: ['Applications'],
          responses: {
            200: {
              description: "Informations d'une application.",
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/application' }
                }
              }
            },
            ...readErrorResponses
          }
        },
        put: {
          summary: 'Créer ou mettre à jour une application',
          description: 'Créer ou mettre à jour une application en spécifiant son identifiant.',
          operationId: 'putApplication',
          tags: ['Applications'],
          requestBody: {
            description: "Informations de l'application.",
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/applicationPost' }
              }
            }
          },
          responses: {
            201: {
              description: 'Application créée.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/application' }
                }
              }
            },
            200: {
              description: 'Application modifiée.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/application' }
                }
              }
            },
            ...errorResponses
          }
        },
        patch: {
          summary: 'Modifier une application',
          description: "Modifier seulement certaines informations d'une application.",
          operationId: 'patchApplication',
          'x-agent': xAgent.patchApplication,
          tags: ['Applications'],
          requestBody: {
            description: 'Informations à modifier.',
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/applicationPatch' }
              }
            }
          },
          responses: {
            200: {
              description: "Informations de l'application modifiée.",
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/application' }
                }
              }
            },
            ...errorResponses
          }
        },
        delete: {
          summary: 'Supprimer une application',
          description: 'Supprimer cette application.',
          operationId: 'deleteApplication',
          'x-agent': xAgent.deleteApplication,
          tags: ['Applications'],
          responses: {
            204: {
              description: 'Application supprimée.'
            },
            ...readErrorResponses
          }
        }
      },
      '/settings/{type}/{id}/publication-sites': {
        get: {
          summary: 'Lister les sites de publication',
          description: "Récupérer les portails et sites sur lesquels le compte peut publier ses jeux de données et applications. Membres du compte uniquement. La clé `<type>:<id>` d'un site est celle des `publicationSites` d'un jeu de données.",
          operationId: 'listPublicationSites',
          'x-agent': xAgent.listPublicationSites,
          tags: ['Paramètres'],
          // a settings read: no permission class, the datasets read tier is the scope its agent tool needs
          security: agentSecurity('datasets', 'read'),
          parameters: [
            { in: 'path', name: 'type', required: true, description: 'Type du compte.', schema: { type: 'string', enum: ['user', 'organization'] } },
            { in: 'path', name: 'id', required: true, description: "Identifiant du compte, ou `<id>:<département>` pour un département (`<id>:*` pour tous les départements d'une organisation).", schema: { type: 'string' } }
          ],
          responses: {
            200: {
              description: 'Les sites de publication.',
              content: {
                'application/json': {
                  schema: { type: 'array', items: publicationSiteSchema }
                }
              }
            },
            ...readErrorResponses
          }
        }
      },
      '/bin': {
        get: {
          summary: 'Lister la corbeille',
          description: "Lister les jeux de données et applications placés dans la corbeille du compte actif (organisation ou département), du plus récent au plus ancien. Réservé aux administrateurs ; 404 si la corbeille n'est pas activée. Les fragments placés avec leur parent sont comptés dans `fragments`.",
          operationId: 'listBin',
          tags: ['Corbeille'],
          parameters: [{ in: 'query', name: 'q', description: 'Filtre insensible à la casse sur le titre et l\'identifiant de publication.', schema: { type: 'string' } }],
          responses: {
            200: {
              description: 'Le contenu de la corbeille.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      count: { type: 'integer' },
                      results: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            type: { type: 'string', enum: ['datasets', 'applications'] },
                            id: { type: 'string' },
                            slug: { type: 'string' },
                            title: { type: 'string' },
                            owner: { type: 'object' },
                            shelved: { type: 'object', description: 'Date (`at`) et auteur (`by`) du placement dans la corbeille.' },
                            storage: { type: 'object', description: 'Espace libéré par la suppression définitive : la ressource et ses fragments.', properties: { size: { type: 'integer' } } },
                            fragments: { type: 'integer', description: 'Nombre de fragments placés dans la corbeille avec cette ressource.' },
                            parent: {
                              type: 'object',
                              description: 'Pour un fragment placé seul dans la corbeille : sa ressource parente, active ou elle-même dans la corbeille.',
                              properties: { type: { type: 'string', enum: ['dataset', 'application'] }, id: { type: 'string' }, title: { type: 'string' }, shelved: { type: 'boolean' } }
                            },
                            purgeAt: { type: 'string', format: 'date-time', description: 'Date de suppression définitive.' }
                          }
                        }
                      }
                    }
                  }
                }
              }
            },
            ...readErrorResponses
          }
        }
      },
      '/bin/{type}/{id}/_restore': {
        parameters: binItemParams,
        post: {
          summary: 'Restaurer depuis la corbeille',
          description: 'Sortir une ressource de la corbeille, avec les fragments placés avec elle. 409 si la ressource est un fragment dont le parent est dans la corbeille.',
          operationId: 'restoreFromBin',
          tags: ['Corbeille'],
          responses: {
            204: { description: 'Ressource restaurée.' },
            ...readErrorResponses
          }
        }
      },
      '/bin/{type}/{id}': {
        parameters: binItemParams,
        delete: {
          summary: 'Supprimer définitivement depuis la corbeille',
          description: 'Supprimer définitivement une ressource de la corbeille et ses fragments.',
          operationId: 'purgeFromBin',
          tags: ['Corbeille'],
          responses: {
            204: { description: 'Ressource supprimée définitivement.' },
            ...readErrorResponses
          }
        }
      },
    },
    externalDocs: {
      description: 'Documentation sur GitHub',
      url: 'https://data-fair.github.io/'
    }
  }

  // Build all dataset routes in one shot. The merged-mode private doc:
  // — uses an internal sample dataset with every feature enabled (file + isRest + history + masterData + bbox + ...)
  // — skips variant pruning so /raw, /lines, /revisions, /master-data/*, /geo_agg, etc. all coexist
  // — honors session-based admin gating (admin routes only included when sessionState has adminMode)
  // — remaps tags to "JDD / ..." so they slot directly into this doc's drawer
  const datasetApi = privateDatasetAPIDocs(undefined, publicUrl, sessionState, undefined, { merged: true })

  for (const [path, methods] of Object.entries(datasetApi.paths) as [string, any][]) {
    const cleanedPath = path === '/' ? '' : path
    const fullPath = `/datasets/{id}${cleanedPath}`

    if (!api.paths[fullPath]) api.paths[fullPath] = { parameters: [datasetIdParam] }
    api.paths[fullPath].parameters = api.paths[fullPath].parameters || [datasetIdParam]
    for (const param of methods.parameters ?? []) {
      const exists = api.paths[fullPath].parameters.some((p: any) => p.in === param.in && p.name === param.name)
      if (!exists) api.paths[fullPath].parameters.push(param)
    }

    for (const [method, operation] of Object.entries(methods) as [string, any][]) {
      if (method === 'parameters') continue
      const existing = api.paths[fullPath][method]
      if (existing) {
        const existingTags: string[] = Array.isArray(existing.tags) ? existing.tags : []
        const incomingTags: string[] = Array.isArray(operation.tags) ? operation.tags : []
        existing.tags = Array.from(new Set([...existingTags, ...incomingTags]))
      } else if (operation?.['x-agent']) {
        // under /datasets/{id} the dataset is an input: its writes carry its checked title
        api.paths[fullPath][method] = { ...operation, 'x-agent': withDatasetLabels(operation['x-agent'], method) }
      } else {
        api.paths[fullPath][method] = operation
      }
    }
  }

  // The per-application operations the agents need, from the per-application document (served at
  // /applications/{id}/api-docs.json), under /applications/{id} as the dataset ones above: its writes carry
  // the application's checked title. The others stay in that document.
  const applicationApi = applicationAPIDocs({ id: '{id}', title: '' } as any, {}, publicUrl)
  for (const [path, methods] of Object.entries(applicationApi.paths) as [string, any][]) {
    for (const [method, operation] of Object.entries(methods) as [string, any][]) {
      if (!mountedApplicationOperations.includes(operation?.operationId)) continue
      const fullPath = `/applications/{id}${path === '/' ? '' : path}`
      api.paths[fullPath] ??= { parameters: [applicationIdParam] }
      api.paths[fullPath][method] = {
        ...operation,
        operationId: applicationOperationIds[operation.operationId] ?? operation.operationId,
        tags: ['Applications'],
        ...(operation['x-agent'] ? { 'x-agent': withApplicationLabels(operation['x-agent'], method) } : {})
      }
    }
  }

  applyOauth2Security(api)

  // Explicit tag order — drives the navigation drawer order in the openapi-viewer.
  // Only tags that are actually used by at least one operation are listed.
  const usedTags = new Set<string>(
    Object.values(api.paths)
      .flatMap((methods: any) => Object.values(methods))
      .flatMap((op: any) => op?.tags || [])
  )
  const tagOrder = [
    'Administration',
    'Jeux de données (JDD)',
    'JDD / Métadonnées',
    'JDD / Données',
    'JDD / Éditable',
    'JDD / Rétrocompatibilité',
    'JDD / Administration',
    'Applications',
    'Paramètres'
  ]
  api.tags = tagOrder.filter(t => usedTags.has(t)).map(name => ({ name }))

  return api
}

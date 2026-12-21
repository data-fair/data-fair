import type { Dataset, Settings } from '#types'

import config from '#config'
import prettyBytes from 'pretty-bytes'
import { resolvedSchema as datasetSchema } from '#types/dataset/index.ts'
import * as masterData from './master-data.js'
import { datasetContext, isDatasetOperationApplicable } from '@data-fair/data-fair-shared/permissions/operations.ts'
import capabilities from './capabilities.js'
import * as datasetUtils from '../src/datasets/utils/index.ts'
import { acceptedMetricAggs, isKeywordString } from '../src/datasets/es/operations.ts'
import * as utils from './utils.js'
import pJson from './p-json.js'
import { getColumnFilters, maxQLength } from '../src/datasets/es/commons.ts'
import { gettingStartedGuide, type GettingStartedInputs } from './getting-started-guide.ts'
import { consistencyGuide } from './consistency-guide.ts'
import { operations as xAgent, datasetRoot as xAgentRoot } from './x-agent.ts'

type DatasetApiDocsSettings = (Pick<Settings, 'info' | 'compatODS'> & Record<string, any>) | null | undefined

// publicData: an anonymous caller may read the data (see consistency-guide.ts)
type DatasetApiDocsOptions = { merged?: boolean, publicData?: boolean }

const dataFiles = datasetSchema.properties.storage.properties.dataFiles

/**
 * The dataset component with `agentText`, which the read (readDescription) adds with agent_text=true:
 * the describe_dataset tool points its `response.text` at it. Excluded from the agent rendering
 * of the other operations, where it is never present. A clone: the resolved schema is shared.
 */
export const withAgentTextProperty = (schema: any) => {
  const out = structuredClone(schema)
  out.properties.agentText = {
    type: 'string',
    description: 'Présent avec agent_text=true : la description rédigée pour un assistant IA.',
    'x-agent': { exclude: true }
  }
  return out
}

/**
 * Synthetic dataset used in `merged` mode (root API doc) so that every conditional route is included
 * regardless of variant-specific flags. The pruning blocks at the bottom of this function are skipped
 * when `merged` is true, so the conflicting flags (`isRest` + `file`, etc.) don't trigger pruning.
 */
export const mergedSampleSchema: any[] = [
  { key: 'name', type: 'string', title: 'Nom', 'x-refersTo': 'http://schema.org/name' },
  { key: 'description', type: 'string', title: 'Description' },
  { key: 'category', type: 'string', title: 'Catégorie' },
  { key: 'value', type: 'number', title: 'Valeur' },
  { key: 'siret', type: 'string', title: 'SIRET', 'x-refersTo': 'http://dbpedia.org/ontology/siret' },
  { key: 'image', type: 'string', title: 'Image', 'x-refersTo': 'http://schema.org/image' },
  { key: 'document', type: 'string', title: 'Document', 'x-refersTo': 'http://schema.org/DigitalDocument' }
]

export const mergedSampleDataset: any = {
  id: '{datasetId}',
  slug: 'sample-dataset',
  title: 'Sample dataset',
  file: { name: 'sample.csv', mimetype: 'text/csv', size: 1024 },
  isRest: true,
  rest: { history: true, lineOwnership: true },
  schema: mergedSampleSchema,
  bbox: [-180, -90, 180, 90],
  readApiKey: { active: true },
  masterData: {
    singleSearchs: [{
      id: '{singleSearchId}',
      title: 'Recherche unitaire',
      description: 'Récupérer une ligne par recherche unitaire',
      output: { 'x-refersTo': 'http://schema.org/name' },
      label: { key: 'name' }
    }],
    bulkSearchs: [{
      id: '{bulkSearchId}',
      title: 'Recherche en masse',
      description: 'Récupérer en masse des lignes par lots',
      input: [{
        type: 'equals',
        property: { key: 'siret', type: 'string', 'x-refersTo': 'http://dbpedia.org/ontology/siret' }
      }]
    }]
  }
}

/** Wraps a description into a text/plain OpenAPI response object. */
const textPlainResponse = (description: string) => ({
  description,
  content: {
    'text/plain': { schema: { type: 'string' } }
  }
})

/** Renders the rate-limit blurb describing how many requests/sec a given user role can make. */
const apiRate = (key: 'user' | 'anonymous', label: string): string => {
  const rate = config.defaultLimits.apiRate[key]
  let blurb = `Un utilisateur ${label} ne peut pas effectuer plus de ${rate.nb} requêtes par intervalle de ${rate.duration} seconde${rate.duration > 1 ? 's' : ''}.
  Sa vitesse de téléchargement totale sera limitée à ${prettyBytes(rate.bandwidth.static)}/s pour les contenus statiques (fichiers de données, pièces jointes, etc.) et à ${prettyBytes(rate.bandwidth.dynamic)}/s pour les autres appels.`
  if (rate.computeMs) {
    blurb += `
  De plus, le temps de traitement cumulé de ses requêtes ne peut pas dépasser ${Math.round(rate.computeMs / 1000)} seconde${rate.computeMs >= 2000 ? 's' : ''} par intervalle de ${rate.duration} seconde${rate.duration > 1 ? 's' : ''} ; au-delà, les requêtes sont rejetées (code 429) jusqu'à régularisation.`
  }
  return blurb
}
const userApiRate = apiRate('user', "authentifié (session ou clé d'API)")
const anonymousApiRate = apiRate('anonymous', 'anonyme')

/**
 * Builds the public per-dataset OpenAPI documentation served at /datasets/{id}/api-docs.json.
 * Routes that don't apply to the dataset variant (virtual, rest, meta-only, no bbox, ...) are pruned.
 *
 * When `options.merged` is true, the function uses an internal sample dataset (if none is provided)
 * and skips the variant-specific pruning so the result contains every possible route. This is used
 * to build the merged root doc at /api-docs.json.
 */
export default (
  dataset: Dataset | undefined,
  publicUrl: string = config.publicUrl,
  settings?: DatasetApiDocsSettings,
  publicationSite?: unknown,
  options?: DatasetApiDocsOptions
) => {
  const merged = options?.merged ?? false
  const ds: Dataset = (dataset ?? (merged ? mergedSampleDataset : undefined)) as Dataset
  if (!ds) throw new Error('dataset is required (or pass options.merged=true)')
  const ownerInfo = settings?.info || {}
  const schema: any[] = (ds as any).schema || []
  const datasetLineSchema = datasetUtils.jsonSchema(schema, publicUrl)

  const bulkLineSchema = datasetUtils.jsonSchema(schema.filter((p: any) => !p['x-calculated'] && !p['x-extension']), publicUrl)
  bulkLineSchema.properties._action = {
    type: 'string',
    title: 'Action',
    enum: ['create', 'delete', 'update', 'createOrUpdate', 'patch'],
    description: `
- create: crée la ligne
- delete: supprime la ligne, nécessite la présence de _id
- update: remplace la ligne, nécessite la présence de _id
- createOrUpdate: crée la ligne si elle n'existe pas, sinon la remplace
- patch: modifie la ligne, nécessite la présence de _id
    `
  }

  const stringProperties = schema
    .filter((p: any) => !p['x-calculated'] && isKeywordString(p))
  const textSearchProperties = stringProperties
    .filter((p: any) => !p['x-capabilities'] || p['x-capabilities'].text !== false || p['x-capabilities'].textStandard !== false)
  // textAgg is an opt-in (default false) capability: only columns that explicitly declare it
  // carry the field word aggregations run on. A column with no x-capabilities at all is refused
  // by words_agg exactly like one that disabled it, so it must not be listed here either.
  const textAggProperties = stringProperties
    .filter((p: any) => p['x-capabilities']?.textAgg === true)
  const valuesProperties = schema
    .filter((p: any) => !p.key.startsWith('_geo'))
    .filter((p: any) => !p['x-capabilities'] || p['x-capabilities'].values !== false)
  const imageProperty = schema.find((f: any) => f['x-refersTo'] === 'http://schema.org/image')
  const documentProperty = schema.find((f: any) => f['x-refersTo'] === 'http://schema.org/DigitalDocument')

  // Detect whether we're rendering the merged doc (sample dataset with placeholder id like "{datasetId}")
  // vs an actual per-dataset doc. In the merged case, exposing sample column keys (name, description, ...)
  // through enum lists or filter helpers is misleading, so we strip them and let users type free text.
  const isSampleDataset = typeof (ds as any).id === 'string' && (ds as any).id.startsWith('{')
  const propertiesEnum = (props: any[]) => isSampleDataset ? undefined : (props.length ? props.map((p: any) => p.key) : undefined)

  const filterItems: any[] = []
  if (!isSampleDataset) {
    for (const p of schema) {
      const colFilters = getColumnFilters(p)
      if (!colFilters.length) continue
      filterItems.push({ header: true, title: p.title ?? p['x-originalName'] ?? p.key })
      for (const suffix of colFilters) filterItems.push(p.key + suffix)
    }
  }

  const filterParams: any[] = [{
    in: 'query',
    name: 'q',
    description: `
  Colonne de recherche simple. Ce paramètre peut être utilisé pour exposer une fonctionnalité de recherche textuelle riche aux utilisateurs sans risque de créer des erreurs de syntaxe.

  Exemple : \`"open data" | "open source"\`

  Pour plus d'information voir la documentation [ElasticSearch](https://www.elastic.co/guide/en/elasticsearch/reference/current/query-dsl-simple-query-string-query.html) correspondante.
    `,
    schema: {
      title: 'Recherche textuelle',
      type: 'string',
      maxLength: maxQLength
    }
  }, {
    in: 'query',
    name: 'q_mode',
    description: `
  Ce paramètre permet d'altérer le comportement du paramètre "q". Le mode par défaut est "adapt".

  Le mode "adapt" ignore automatiquement pour le filtrage les mots trop fréquents — juste assez pour que l'ensemble des résultats contenant au moins un des mots restants reste au-dessus du seuil de comptage exact ; les mots ignorés comptent toujours pour le classement et sont signalés dans la réponse (\`meta.ignoredWords\`). Une recherche dont le total est sous le seuil, ou utilisant la syntaxe d'opérateurs, n'est pas modifiée.

  Le mode "simple" (alias "or") expose directement la fonctionnalité [simple-query-string de Elasticsearch](https://www.elastic.co/guide/en/elasticsearch/reference/current/query-dsl-simple-query-string-query.html)

  Le mode "complete" permet d'enrichir automatiquement la requête soumise par l'utilisateur pour un résultat intuitif dans le contexte d'un champ de type autocomplete : le dernier mot est traité comme un préfixe et chaque mot saisi est exigé, les résultats se restreignent donc au fur et à mesure de la frappe. Attention ce mode est potentiellement moins performant et à limiter à des jeux de données au volume raisonnable.

  Le mode "and" exige que chaque mot de la recherche soit présent (le classement des résultats reste celui de la recherche large).
    `,
    schema: {
      title: 'Mode de recherche',
      type: 'string',
      default: 'adapt',
      enum: ['adapt', 'simple', 'or', 'complete', 'and']
    }
  }, {
    in: 'query',
    name: 'q_ignored',
    description: `
  Paramètre technique renseigné automatiquement par le mode "adapt" dans les liens de pagination (\`next\`) pour garantir des pages cohérentes : liste de mots de la recherche "q" (séparés par des virgules) ignorés du filtrage — les résultats contiennent au moins un des autres mots de la recherche, les mots ignorés comptent toujours pour le classement. Ne pas construire manuellement.
    `,
    schema: {
      title: 'Mots ignorés (pagination adapt)',
      type: 'string',
      maxLength: maxQLength
    }
  }, {
    in: 'query',
    name: 'q_fields',
    description: `
  Ce paramètre permet de spécifier les clés de colonnes sur lesquelles appliquer le paramètre "q".

  Par défaut toutes les colonnes supportant une recherche textuelle sont utilisées.
    `,
    schema: {
      title: 'Colonnes de recherche',
      type: 'array',
      items: {
        type: 'string',
        enum: propertiesEnum(textSearchProperties)
      }
    },
    style: 'form',
    explode: false
  }, {
    // free-form query parameters support for open api v3
    // cf https://stackoverflow.com/questions/49582559/how-to-document-dynamic-query-parameter-names-in-openapi-swagger
    in: 'query',
    name: 'filters',
    // kept out of the layout help below, which reaches the agent tools (they must not use _c_)
    description: "Filtres sur concept : la clé de colonne peut être remplacée par l'identifiant d'un concept préfixé par `_c_` (par exemple `_c_codeCommune_eq`) pour filtrer la colonne qui porte ce concept. Le filtre est ignoré si aucune colonne ne porte ce concept, ce qui permet d'appliquer les mêmes filtres à plusieurs jeux de données. Les paramètres `q`, `bbox`, `geo_distance` et `date_match` acceptent aussi ce préfixe (`_c_q`, `_c_bbox`, etc.) : ils sont alors ignorés au lieu de provoquer une erreur quand le jeu de données ne s'y prête pas.",
    schema: {
      type: 'object',
      title: 'Filtres sur colonnes',
      patternPropertiesLayout: {
        ...(filterItems.length ? { items: filterItems } : {}),
        messages: {
          addItem: 'Ajouter un filtre'
        },
        help: `Filtres structurés sur colonne.

Le nom est constitué de la clé de la colonne concaténée avec un suffixe par type de filtre (par exemple \`ma_colonne_eq\`, \`ma_colonne_in\`, etc.).

Les types de filtres disponibles peuvent varier par colonne.

  - \`_eq\` : égal à une valeur
  - \`_neq\` : différent d'une valeur
  - \`_in\` : appartient à une liste de valeurs (séparées par des virgules)
  - \`_nin\` : n'appartient pas à une liste de valeurs (séparées par des virgules)
  - \`_gt\` : strictement supérieur à une valeur
  - \`_gte\` : supérieur ou égal à une valeur
  - \`_lt\` : strictement inférieur à une valeur
  - \`_lte\` : inférieur ou égal à une valeur
  - \`_starts\` : commence par une série de caractères
  - \`_contains\` : contient une série de caractères
  - \`_search\` : effectue une recherche textuelle simple
  - \`_exists\` : la colonne contient une valeur
  - \`_nexists\` : la colonne ne contient pas une valeur
  `
      },
      patternProperties: {
        '.*': {
          type: 'string',
          default: '',
          layout: {
            placeholder: 'saisissez la valeur du filtre'
          }
        }
      }
    }
  }, {
    in: 'query',
    name: 'qs',
    description: `
Colonne de filtre et recherche textuelle avancée. Ce paramètre permet d'effectuer des requêtes complexes sur la source de données. Vous pouvez spécifier des filtres par colonne, créer des combinaisons logiques à volonté, etc.

**Attention**, ce paramètre est d'utilisation technique et n'est vraiment nécessaire que pour effectuer des combinaisons logiques particulières. Dans la majorité des cas il est recommandé d'utiliser "Filtres sur colonnes" ci-dessus.

Exemple : \`ma_colonne:"du texte" AND ma_colonne2:valeur\`

Pour plus d'information voir la documentation [ElasticSearch](https://www.elastic.co/guide/en/elasticsearch/reference/current/query-dsl-query-string-query.html) correspondante.
  `,
    schema: {
      title: 'Recherche textuelle avancée',
      type: 'string',
      // not checked by the API, the whole request line is capped by Node's 16 KiB header limit
      maxLength: 16384
    }
  }]

  const hasBbox = !!((ds as any).bbox && (ds as any).bbox.length === 4)

  if (hasBbox) {
    filterParams.push({
      in: 'query',
      name: 'bbox',
      description: "Un filtre pour restreindre les résultats à une zone géographique. Le format est 'gauche,bas,droite,haut' autrement dit 'lonMin,latMin,lonMax,latMax'.",
      schema: {
        title: 'Filtre par zone géographique',
        type: 'string',
        examples: ['2.2241,48.8156,2.4699,48.9022']
      }
    })
    filterParams.push({
      in: 'query',
      name: 'xyz',
      description: `
  Un filtre pour restreindre les résultats à une zone géographique avec les paramètres standards de tuiles géographiques x,y et z.

  Le format est 'x,y,z'.
    `,
      schema: {
        title: 'Filtre par tuile géographique',
        type: 'string'
      }
    })
    filterParams.push({
      in: 'query',
      name: 'geo_distance',
      description: `
  Un filtre pour restreindre les résultats à moins d'une certaine distance du point passé en paramètre.

  Le format est 'lon:lat:distance'. La distance optionnelle (0 par défaut) et est exprimée en mètres.

  Si les documents contiennent des géométries la distance est calculée à partir de leurs centroïdes à moins que la distance soit 0 auquel cas le filtre retourne tous les documents dont la géométrie contient le point passé en paramètre.
    `,
      schema: {
        title: 'Filtre par distance géographique',
        type: 'string'
      }
    })
  }

  filterParams.push({
    in: 'query',
    name: 'date_match',
    description: `
  Filtre temporel sur les colonnes portant les concepts de date (date, date de début, date de fin).

  Une date "YYYY-MM-DD" restreint aux lignes couvrant ce jour ; deux dates séparées par une virgule "YYYY-MM-DD,YYYY-MM-DD" restreignent aux lignes dont la période chevauche cet intervalle. Les dates-heures ISO sont acceptées.
    `,
    schema: {
      title: 'Filtre temporel',
      type: 'string'
    }
  })

  /** Returns the common pagination/sort/select parameters shared by routes that return hits or aggregations. */
  const hitsParams = (defaultSize = 12, maxSize = 10000, method?: string): any[] => {
    let sortItems: string[] = []
    if (method === 'values_agg') {
      sortItems = ['metric', '-metric', 'count', '-count', 'key', '-key']
    }
    if (!isSampleDataset) {
      for (const valuesProperty of valuesProperties) {
        sortItems.push(valuesProperty.key)
        sortItems.push('-' + valuesProperty.key)
      }
    }

    const params: any[] = [{
      in: 'query',
      name: 'size',
      description: 'Le nombre de résultats à retourner (taille de la pagination).',
      schema: {
        title: 'Taille de la pagination',
        default: defaultSize,
        type: 'integer',
        minimum: 0,
        maximum: maxSize
      }
    }, {
      in: 'query',
      name: 'sort',
      description: method === 'values_agg'
        ? `
Le tri à effectuer sous forme d'une liste de clés séparées par des virgules.

Pour chaque niveau d'agrégation il est possible de trier par le nombre d'éléments dans le groupe ("count" et "-count") ou par la clé du groupe ("key" et "-key").

Ensuite il est possible d'ajouter des instructions de tri pour les résultats imbriqués dans le dernier niveau d'agrégation sous forme d'une liste de clés de colonnes.

Exemple : \`-count,key,ma_colonne,-ma_colonne2\``
        : `
Le tri à effectuer sous forme d'une liste de clés de colonnes séparées par des virgules.

Par défaut le tri est ascendant, si un nom de colonne est préfixé par un "-" alors le tri sera descendant.

Exemple : \`ma_colonne,-ma_colonne2\``,
      schema: {
        title: 'Ordre des résultats',
        type: 'array',
        items: {
          type: 'string',
          // The list is only complete with the dataset's own column keys appended; on the sample
          // dataset (merged root document) it would forbid the column keys the description allows.
          enum: sortItems.length && !isSampleDataset ? sortItems : undefined
        }
      },
      style: 'form',
      explode: false
    }, {
      in: 'query',
      name: 'select',
      description: 'La liste des clés de colonnes à retourner.',
      schema: {
        title: 'La liste des colonnes à retourner',
        type: 'array',
        items: {
          type: 'string',
          enum: propertiesEnum(schema)
        }
      },
      style: 'form',
      explode: false
    }, {
      in: 'query',
      name: 'highlight',
      description: `
Demande à retourner des extraits du document qui contiennent les mots utilisés en filtre (paramètres q et qs).

La valeur est une liste de clés de colonnes séparées par des virgules.
    `,
      schema: {
        type: 'array',
        items: {
          type: 'string',
          enum: propertiesEnum(textSearchProperties)
        }
      },
      style: 'form',
      explode: false
    }]
    if (imageProperty) {
      params.push({
        in: 'query',
        name: 'thumbnail',
        description: `
Demande à retourner un lien de vignette d'une dimension déterminée à partir d'une colonne image.

Pour que ce paramètre soit accepté le concept "Image" doit être associé à une colonne du jeu de données.

La valeur du paramètre est la dimension passée sous la form largeurxhauteur (300x200 par exemple) où un 0 sur la largeur ou la hauteur signifie que l'autre valeur est prise en compte et les proportions conservées.
    `,
        schema: {
          type: 'string'
        }
      })
    }
    if (hasBbox) {
      params.push({
        in: 'query',
        name: 'sampling',
        description: `
  **Uniquement avec le paramètre de tuilage xyz**. Configure le mode d'échantillonnage des résultats pour privilégier soit l'exhaustivité des données soit une densité plus homogène sur la carte.

    - **neighbors** (défaut) : utilise la densité maximale parmi les tuiles voisines pour réduire la densité de la tuile courante au même niveau d'échantillonnage (coûteux en performance).
    - **max** : retourne le maximum (limité par le paramètre size) de résultat pour chaque tuile.
      `,
        schema: {
          type: 'string',
          enum: ['neighbors', 'max']
        }
      })
    }
    return params
  }

  const aggSizeParam = {
    in: 'query',
    name: 'agg_size',
    description: "Le nombre de buckets pour l'agrégation.",
    schema: {
      default: 20,
      type: 'integer',
      minimum: 0,
      maximum: 1000
    }
  }

  /**
   * What /lines serves besides JSON, one media type per value of `format` (the route sets them:
   * api/src/datasets/routes/read.ts). A generated export tool names and types its file from them.
   */
  const linesFileContent: Record<string, any> = {
    'text/csv': { schema: { type: 'string' } },
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { schema: { type: 'string', format: 'binary' } },
    'application/vnd.oasis.opendocument.spreadsheet': { schema: { type: 'string', format: 'binary' } },
    ...(hasBbox
      ? {
          'application/geo+json': { schema: { type: 'object' } },
          'application/x-protobuf': { schema: { type: 'string', format: 'binary' } },
          'application/zip': { schema: { type: 'string', format: 'binary' } },
          'text/plain': { schema: { type: 'string' } }
        }
      : {})
  }

  const formatParam = {
    in: 'query',
    name: 'format',
    description: `Le format de sérialisation de la donnée.

  - **json** (défaut)
  - **csv**, **xlsx**, **ods** pour formats compatibles tableurs
  - **pbf** pour tuiles vectorielles
  - **geojson**, **shp**, **wkt** pour formats géographiques`,
    schema: {
      title: 'Format de sérialisation',
      default: 'json',
      type: 'string',
      enum: ['json', 'csv', 'xlsx', 'ods'].concat(hasBbox ? ['pbf', 'geojson', 'shp', 'wkt'] : [])
    }
  }

  // the lines read also has compact-json; unofficial for now: kept ready, not yet used in the document
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const linesFormatParam = {
    ...formatParam,
    description: `Le format de sérialisation de la donnée.

  - **json** (défaut)
  - **compact-json** pour parcourir beaucoup de lignes (voir ci-dessous)
  - **csv**, **xlsx**, **ods** pour formats compatibles tableurs
  - **pbf** pour tuiles vectorielles
  - **geojson**, **shp**, **wkt** pour formats géographiques

**compact-json** est un seul document JSON découpé en lignes (séparateur \`\\n\`) :
  - la première ligne ouvre l'enveloppe : \`{\`, suivi de \`"total":N,\` quand le total est exact, et se termine par \`"columns":\` ;
  - la deuxième ligne donne le tableau des clés des champs (une par position d'une ligne) et se termine par \`,"rows":[\` ;
  - puis une ligne par résultat, un tableau des valeurs dans l'ordre de \`columns\` (\`null\` pour une valeur absente), suivie de \`,\` sauf la dernière ;
  - la dernière ligne commence par \`]\` et ferme l'enveloppe avec les clés connues à la fin seulement (\`next\` pour la page suivante, un \`total\` estimé et \`meta\`…). Une clé n'est jamais à la fois sur la première et sur la dernière ligne.

Les valeurs sont celles du format json pour la même requête. La réponse est envoyée au fur et à mesure de sa production : pas d'en-tête \`Content-Length\` ni \`Link\`, la page suivante est donnée par \`next\` dans le corps. Une erreur survenue avant l'envoi de la première partie de la réponse est une erreur HTTP ordinaire ; après, la connexion est coupée sans terminer la réponse : un corps qui n'est pas un JSON valide, qui s'arrête avant sa dernière ligne, est une erreur serveur à traiter comme un statut 500 (réessayer plus tard, ou avec une page plus petite). Les réponses font environ la moitié de celles du format json : sous les mêmes limites de bande passante, une boucle de lecture de toutes les pages va environ deux fois plus vite.`,
    schema: {
      ...formatParam.schema,
      enum: ['json', 'compact-json', 'csv', 'xlsx', 'ods'].concat(hasBbox ? ['pbf', 'geojson', 'shp', 'wkt'] : [])
    }
  }

  const htmlParam = {
    in: 'query',
    name: 'html',
    description: 'Effectuer le rendu des contenus formatés de **markdown** vers **HTML**.',
    schema: {
      title: 'Rendu HTML des contenus markdown',
      type: 'boolean'
    }
  }

  const countParam = {
    in: 'query',
    name: 'count',
    description: `Contrôle le calcul du nombre total de résultats (\`total\`).

  Par défaut le total est **exact**, sauf pour une recherche textuelle triée par pertinence dans un grand jeu de données où il est **estimé**.

  - **exact** : total exact garanti.
  - **estimate** : total exact jusqu'au seuil (10 000 par défaut), estimé par échantillonnage au-delà — signalé par \`meta.totalMarginPct\` (marge d'erreur en %). Le classement des résultats reste exact.
  - **false** : pas de calcul du total.`,
    schema: {
      title: 'Calcul du total',
      type: 'string',
      default: 'true',
      enum: ['true', 'false', 'estimate', 'exact']
    }
  }

  const hintParam = {
    in: 'query',
    name: 'hint',
    description: `Contrôle les conseils \`meta.hints\` de la réponse (suggestions actionnables pour optimiser ou corriger la requête, destinées aux développeurs et toujours en anglais).

  - **auto** (défaut) : conseils de correction toujours, conseils de performance seulement si la requête est lente.
  - **true** : dès qu'un conseil s'applique.
  - **false** : jamais.`,
    schema: {
      title: 'Conseil de performance',
      type: 'string',
      default: 'auto',
      enum: ['auto', 'true', 'false']
    }
  }

  const agentTextParam = {
    in: 'query',
    name: 'agent_text',
    description: 'Ajoute à la réponse `agentText`, le résultat rédigé pour un assistant IA : les lignes ou groupes en texte, la ligne "Filter query:" et les liens absolus vers le tableau (et la carte) filtrés du jeu de données.',
    schema: {
      title: 'Texte pour un assistant',
      type: 'string',
      default: 'false',
      enum: ['true', 'false']
    }
  }

  const agentTextProperty = {
    type: 'string',
    description: 'Présent avec agent_text=true : le résultat rédigé pour un assistant IA.'
  }

  const description = `
Cette documentation interactive à destination des développeurs permet de consommer les ressources du jeu de données "**${ds.title || (ds as any).slug}**".

Pour protéger l'infrastructure de publication de données, les appels sont limités par quelques règles simples :

- ${anonymousApiRate}
- ${userApiRate}
  `

  // Standard error responses ($refs to components.responses below).
  const readErrorResponses = {
    401: { $ref: '#/components/responses/Unauthorized' },
    403: { $ref: '#/components/responses/Forbidden' },
    404: { $ref: '#/components/responses/NotFound' }
  }
  const errorResponses = {
    400: { $ref: '#/components/responses/BadRequest' },
    ...readErrorResponses
  }

  /** Builds the operation object for /schema and /safe-schema (the safe variant hides cardinality and enums). */
  const readSchema = (safe: boolean) => ({
    summary: safe ? 'Lire le schéma réduit' : 'Lire le schéma',
    description: safe
      ? 'Récupérer la liste des colonnes et leurs détails.\n*Les valeurs distinctes (`enum`) et la cardinalité (`x-cardinality`) ne sont pas exposées.*'
      : 'Récupérer la liste des colonnes et leurs détails, incluant la cardinalité (`x-cardinality`) et les énumérations de valeurs distinctes (`enum`).',
    operationId: safe ? 'readSafeSchema' : 'readSchema',
    'x-permissionClass': 'read',
    tags: ['Métadonnées'],
    parameters: [
      {
        in: 'query',
        name: 'mimeType',
        description: 'Définir le format du schéma.',
        required: false,
        schema: {
          title: 'Format du schéma',
          type: 'string',
          default: 'application/json',
          enum: ['application/json', 'application/tableschema+json', 'application/schema+json']
        }
      },
      utils.filterParam('type', 'Filtre sur le type de colonne', undefined, ['string', 'boolean', 'integer', 'number']),
      utils.filterParam('format', "Filtre sur le format d'une colonne", "Filtre sur le format d'une colonne de type chaîne de caractères", ['uri-reference', 'date', 'date-time']),
      {
        in: 'query',
        name: 'capability',
        description: 'Restreindre aux colonnes ayant une capacité particulière.\n\n' +
          Object.entries(capabilities.properties)
            .map(([key, val]: [string, any]) => `- \`${key}\` — **${val.title}** : ${val.description}`)
            .join('\n'),
        required: false,
        schema: {
          title: 'Restreindre par capacité de la colonne',
          type: 'string',
          enum: Object.keys(capabilities.properties)
        }
      },
      {
        in: 'query',
        name: 'enum',
        description: 'Restreindre aux colonnes ayant une énumération de valeurs (moins de 50 valeurs distinctes).',
        required: false,
        schema: {
          title: 'Restreindre par colonnes énumérables',
          type: 'string',
          enum: ['false', 'true']
        }
      },
      {
        in: 'query',
        name: 'maxCardinality',
        description: 'Restreindre aux colonnes dont le nombre de valeurs distinctes (cardinalité) est inférieur ou égal à la valeur fournie.\n\n' +
          'Sans filtre sur les données, la cardinalité considérée est celle du jeu de données complet (calculée lors de la finalisation).\n\n' +
          'Si la requête contient au moins un filtre sur les données (filtres sur colonnes de la forme `ma_colonne_eq`, `ma_colonne_in`, recherche `q` ou `qs`, filtre `bbox`), la cardinalité est recalculée dans le contexte de ces filtres : une colonne dont la cardinalité globale dépasse la limite peut apparaître si elle descend sous la limite une fois les lignes filtrées. Ce mode nécessite la permission de lire les lignes (`readLines`).\n\n' +
          '*Non applicable sur `/safe-schema`, qui n\'expose pas la cardinalité.*',
        required: false,
        schema: {
          title: 'Cardinalité maximale',
          type: 'integer',
          minimum: 0
        }
      },
      {
        in: 'query',
        name: 'uniqueValues',
        description: 'Restreindre aux colonnes dont chaque ligne porte une valeur distincte (aucun doublon, aucune valeur vide) : des candidates pour servir de clé naturelle, pour une jointure ou pour synchroniser une sélection de lignes entre applications. Il s\'agit d\'une observation des données, pas d\'une contrainte déclarée.\n\n' +
          'Les lignes considérées sont celles qui correspondent aux filtres sur les données de la requête (toutes les lignes sans filtre). Avec au moins un filtre, ce mode nécessite la permission de lire les lignes (`readLines`).\n\n' +
          'Une seule ligne vide (valeur absente, chaîne vide ou blanche) écarte la colonne quel que soit le volume. La détection des doublons est exacte jusqu\'à 40 000 lignes, approchée au-delà (tolérance de 1 %). Les colonnes multivaluées, calculées ou sans capacité de valeurs ne sont jamais retenues.\n\n' +
          '*Non applicable sur `/safe-schema`, qui n\'expose pas d\'indice sur les données : la réponse est alors vide.*',
        required: false,
        schema: {
          title: 'Valeurs uniques',
          type: 'string',
          enum: ['false', 'true']
        }
      },
      {
        in: 'query',
        name: 'calculated',
        description: "Inclure ou non les colonnes calculées par Data Fair, c'est-à-dire les colonnes qui ne sont pas issues du fichier d'origine.\n\n" +
          'Par défaut ces colonnes sont **incluses**. Mettre `false` pour les exclure.\n\n' +
          '*Exception : avec le format `mimeType=application/schema+json` elles sont par défaut exclues.*',
        required: false,
        schema: {
          title: 'Inclure les colonnes calculées',
          type: 'string',
          enum: ['true', 'false']
        }
      },
      {
        in: 'query',
        name: 'platformFields',
        description: 'Avec `mimeType=application/schema+json` sur un jeu de données éditable, déclarer aussi en lecture seule ce qu\'une ligne lue porte à côté de ses colonnes : les champs de plateforme (`_id`, `_i`, `_updatedAt`…) et l\'objet de chaque extension active. Un formulaire chargé avec une ligne lue les conserve alors inchangés.',
        required: false,
        schema: {
          title: 'Inclure les champs de plateforme',
          type: 'string',
          enum: ['false', 'true']
        }
      }
    ],
    responses: {
      200: {
        description: 'La liste des colonnes. Avec `mimeType=application/tableschema+json` ou `mimeType=application/schema+json`, un objet au format demandé.',
        content: {
          'application/json': {
            schema: {
              oneOf: [
                { type: 'array', items: { type: 'object' } },
                { type: 'object' }
              ]
            }
          }
        }
      },
      ...readErrorResponses
    }
  })

  const servers = [{
    url: `${publicUrl}/api/v1/datasets/${publicationSite ? (ds as any).slug : (ds as any).id}`,
    description: `Jeu de données Data Fair - ${new URL(publicUrl).hostname} - ${ds.title}`
  }]

  const info: any = {
    title: `API publique du jeu de données : ${ds.title || (ds as any).slug}`,
    description,
    version: pJson.version,
    'x-api-id': `${new URL(publicUrl).hostname.replace(/\./g, '-')}-dataset-${(ds as any).id}`,
    contact: { ...(ownerInfo.contact || {}) }
  }
  if (config.info.termsOfService) info.termsOfService = config.info.termsOfService

  const api: any = {
    openapi: '3.1.0',
    info,
    components: {
      securitySchemes: {},
      schemas: {
        dataset: withAgentTextProperty(datasetSchema)
      },
      responses: {
        BadRequest: textPlainResponse('Requête invalide : corps de requête mal formé, paramètres manquants ou contraintes métier non respectées.'),
        Unauthorized: textPlainResponse("Non authentifié : aucune session ni clé d'API valide n'a été fournie."),
        Forbidden: textPlainResponse('Permissions insuffisantes pour effectuer cette opération sur le jeu de données.'),
        NotFound: textPlainResponse("Le jeu de données (ou la ressource associée) n'existe pas.")
      }
    },
    security: [],
    'x-agent': xAgentRoot,
    servers,
    paths: {
      '/': {
        get: {
          summary: 'Lire les informations',
          description: 'Récupérer les informations du jeu de données.\n*Avec la seule permission de lire les informations réduites (`readSafeDescription`), la réponse ne contient que les métadonnées et le schéma réduit, sans rien qui reflète les données (nombre de lignes, emprise, période, volume, `enum`, `x-cardinality`...), et porte `safe: true`.*',
          operationId: 'readDescription',
          'x-agent': xAgent.readDescription,
          'x-permissionClass': 'read',
          tags: ['Métadonnées'],
          parameters: [{
            ...agentTextParam,
            description: 'Ajoute à la réponse `agentText`, la description rédigée pour un assistant IA : statut, couverture géographique et temporelle, saisie des lignes, schéma en tableau.'
          }],
          responses: {
            200: {
              description: 'Les informations du jeu de données.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/dataset' }
                }
              }
            },
            ...readErrorResponses
          }
        }
      },
      '/lines': {
        get: {
          summary: 'Lire les lignes',
          description: 'Requêter les lignes du jeu de données.',
          operationId: 'readLines',
          'x-agent': xAgent.readLines,
          'x-permissionClass': 'read',
          tags: ['Données'],
          parameters: [{
            in: 'query',
            name: 'after',
            description: "Pagination en profondeur : la valeur à passer est celle du paramètre `after` de l'URL **next** du résultat précédent.\n\n*Automatiquement renseigné par la propriété **next** du résultat de la requête précédente.*",
            schema: {
              title: 'Pagination en profondeur',
              type: 'string'
            }
          }, {
            in: 'query',
            name: 'page',
            description: 'Le numéro de la page (indice de la pagination). Débute à 1. Le produit du numéro de page et de la taille de la pagination ne peut pas dépasser 10000.\n\n*Pour paginer sur de gros volumes de données utilisez plutôt le paramètre **after***.',
            schema: {
              title: 'Numéro de la page',
              type: 'integer',
              default: 1,
              minimum: 1,
              maximum: 10000
            }
          },
          ...hitsParams(),
          formatParam,
          htmlParam,
          countParam,
          hintParam,
          agentTextParam,
          ...filterParams,
          {
            in: 'query',
            name: 'collapse',
            description: "Afficher une ligne de résultat par valeur distincte d'une colonne.",
            schema: {
              type: 'string',
              enum: isSampleDataset ? undefined : valuesProperties.map((p: any) => p.key)
            }
          }, {
            in: 'query',
            name: 'arrays',
            description: 'Retourner les valeurs des colonnes multivaluées sous forme de tableaux plutôt que concaténées avec leur séparateur.',
            schema: {
              title: 'Colonnes multivaluées en tableaux',
              type: 'boolean'
            }
          }, {
            in: 'query',
            name: 'truncate',
            description: 'Tronquer les textes au-delà de ce nombre de caractères (suivis de "..."). Les identifiants, liens, images, emails, pièces jointes et colonnes multivaluées ne sont pas tronqués.',
            schema: {
              title: 'Troncature des textes',
              type: 'integer',
              minimum: 1
            }
          }],
          responses: {
            200: {
              description: 'Le résultat de la requête.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      total: {
                        type: 'integer',
                        description: "Le nombre total de résultat si on ignore la pagination. Peut être une estimation (voir meta.totalMarginPct) — pour parcourir tous les résultats suivez la propriété next jusqu'à son absence, ne comparez jamais un compteur à total."
                      },
                      meta: {
                        type: 'object',
                        description: 'Métadonnées sur la manière dont la requête a été interprétée et comptée. Présent seulement quand au moins un champ s\'applique.',
                        properties: {
                          totalMarginPct: {
                            type: 'integer',
                            description: "Présent quand total est une estimation par échantillonnage : marge d'erreur approximative en pourcentage (~95 % de confiance, arrondie au pourcent supérieur — pas une borne stricte). Utilisez count=exact pour un décompte exact."
                          },
                          ignoredWords: {
                            type: 'array',
                            items: { type: 'string' },
                            description: 'Présent quand q_mode=adapt a ignoré des mots trop fréquents pour le filtrage (ils comptent toujours pour le classement).'
                          },
                          hints: {
                            type: 'array',
                            items: { type: 'string' },
                            description: 'Conseils actionnables pour optimiser ou corriger la requête, destinés aux développeurs (toujours en anglais — voir le paramètre hint).'
                          }
                        }
                      },
                      results: {
                        type: 'array',
                        description: 'Le tableau de résultats.',
                        items: datasetLineSchema
                      },
                      next: {
                        type: 'string',
                        description: 'URL complète pour obtenir la page suivante de la même requête (mêmes filtres, tri et colonnes).'
                      },
                      agentText: agentTextProperty
                    }
                  }
                },
                ...linesFileContent
              }
            },
            ...errorResponses
          }
        }
      },
      '/values/{field}': {
        parameters: [{
          in: 'path',
          name: 'field',
          description: 'La clé de la colonne pour laquelle récupérer les valeurs distinctes.',
          required: true,
          schema: {
            title: 'Colonne',
            type: 'string',
            enum: propertiesEnum(valuesProperties)
          }
        }],
        get: {
          summary: 'Lister les valeurs distinctes',
          description: "Récupérer la liste des valeurs distinctes d'une colonne.",
          operationId: 'getValues',
          'x-agent': xAgent.getValues,
          'x-permissionClass': 'read',
          tags: ['Données'],
          parameters: [{
            in: 'query',
            name: 'size',
            description: 'Le nombre de résultats à retourner (taille de la pagination).',
            schema: {
              title: 'Taille de la pagination',
              default: 12,
              type: 'integer',
              minimum: 0,
              maximum: 1000
            }
          }, {
            in: 'query',
            name: 'sort',
            description: 'Tri des valeurs ("**asc**" ou "**desc**").',
            schema: {
              title: 'Ordre de tri',
              type: 'string',
              default: 'asc',
              oneOf: [
                { const: 'asc', title: 'Ascendant' },
                { const: 'desc', title: 'Descendant' }
              ]
            }
          },
          ...filterParams],
          responses: {
            200: {
              description: 'Les valeurs distinctes de la colonne.',
              content: {
                'application/json': {
                  schema: {
                    type: 'array',
                    items: { type: 'string' }
                  }
                }
              }
            },
            ...errorResponses
          }
        }
      },
      '/values-labels/{field}': {
        parameters: [{
          in: 'path',
          name: 'field',
          description: 'La clé de la colonne pour laquelle récupérer les valeurs avec leurs libellés.',
          required: true,
          schema: {
            title: 'Colonne',
            type: 'string',
            enum: propertiesEnum(valuesProperties)
          }
        }],
        get: {
          summary: 'Lister les valeurs avec libellés',
          description: "Récupérer la liste des valeurs distinctes d'une colonne avec leurs libellés associés (`x-labels`). Utile pour des champs de type select/autocomplete.",
          operationId: 'getValuesLabels',
          'x-permissionClass': 'read',
          tags: ['Données'],
          parameters: [{
            in: 'query',
            name: 'size',
            description: 'Le nombre de résultats à retourner. 1000 par défaut.',
            schema: {
              title: 'Taille de la pagination',
              default: 1000,
              type: 'integer',
              minimum: 0,
              maximum: 1000
            }
          },
          ...filterParams],
          responses: {
            200: {
              description: 'Les valeurs distinctes accompagnées de leurs libellés.',
              content: {
                'application/json': {
                  schema: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        value: { type: 'string' },
                        label: { type: 'string' }
                      }
                    }
                  }
                }
              }
            },
            ...errorResponses
          }
        }
      },
      '/values_agg': {
        get: {
          summary: 'Agréger les valeurs',
          description: 'Récupérer des informations agrégées en fonction des valeurs de colonnes.',
          operationId: 'getValuesAgg',
          'x-agent': xAgent.getValuesAgg,
          'x-permissionClass': 'read',
          tags: ['Données'],
          parameters: [{
            in: 'query',
            name: 'field',
            description: 'La ou les clés de colonnes en fonction des valeurs desquelles grouper les lignes du jeu de données.',
            required: true,
            explode: false,
            schema: {
              title: 'Colonne(s) de groupement',
              type: 'array',
              items: {
                type: 'string',
                enum: propertiesEnum(valuesProperties)
              }
            }
          }, {
            in: 'query',
            name: 'interval',
            description: `La manière de grouper les valeurs par niveau d'agrégation.

Pour grouper par valeur distincte utilisez "value" (comportement par défaut).

Si la colonne de groupement est de type date vous pouvez utiliser un intervalle de calendrier comme "year", "month", etc ([voir la documentation Elasticsearch](https://www.elastic.co/docs/reference/aggregations/search-aggregations-bucket-datehistogram-aggregation#calendar_intervals)).

Si la colonne est numérique vous pouvez saisir un nombre qui sera utilisé comme intervalle de groupement des valeurs.`,
            required: false,
            explode: false,
            schema: {
              title: 'Interval(s) de groupement',
              type: 'array',
              maxItems: valuesProperties.length || undefined,
              items: { type: 'string' }
            }
          }, htmlParam, {
            in: 'query',
            name: 'metric',
            description: `La métrique à appliquer par niveau de groupement :
  - \`avg\` : moyenne
  - \`sum\` : somme
  - \`min\` : valeur minimale
  - \`max\` : valeur maximale
  - \`value_count\` : nombre de valeurs
  - \`cardinality\` : nombre de valeurs distinctes (approximatif à partir de 40 000)
            `,
            explode: false,
            schema: {
              title: 'Métrique',
              type: 'string',
              enum: ['avg', 'sum', 'min', 'max', 'cardinality', 'value_count']
            }
          }, {
            in: 'query',
            name: 'metric_field',
            description: 'La clé de la colonne sur laquelle effectuer le calcul de métrique par niveau de groupement.',
            schema: {
              type: 'string',
              enum: propertiesEnum(schema)
            }
          }, {
            in: 'query',
            name: 'missing',
            description: 'Nom du groupe des lignes pour lesquelles la colonne de groupement est vide.',
            explode: false,
            schema: {
              title: 'Groupe des valeurs manquantes',
              type: 'array',
              maxItems: valuesProperties.length || undefined,
              items: { type: 'string' }
            }
          }, {
            in: 'query',
            name: 'agg_size',
            description: 'Le nombre de groupes par niveau de groupement.',
            explode: false,
            schema: {
              type: 'array',
              maxItems: valuesProperties.length || undefined,
              items: {
                default: 20,
                type: 'integer',
                minimum: 0,
                maximum: 1000
              }
            }
          },
          ...hitsParams(0, 100, 'values_agg'),
          hintParam,
          agentTextParam,
          ...filterParams],
          responses: {
            200: {
              description: "Les informations du jeu de données agrégées par valeurs d'une colonne.",
              content: {
                'application/json': { schema: { type: 'object', properties: { agentText: agentTextProperty } } }
              }
            },
            ...errorResponses
          }
        }
      },
      '/metric_agg': {
        get: {
          summary: 'Calculer une métrique',
          description: 'Calculer une métrique sur une colonne.',
          operationId: 'getMetricAgg',
          'x-agent': xAgent.getMetricAgg,
          'x-permissionClass': 'read',
          tags: ['Données'],
          parameters: [
            {
              in: 'query',
              name: 'metric',
              description: 'La métrique à calculer.',
              required: true,
              schema: {
                title: 'Métrique à calculer',
                type: 'string',
                enum: acceptedMetricAggs
              }
            },
            {
              in: 'query',
              name: 'field',
              description: 'La clé de la colonne sur laquelle calculer la métrique.',
              schema: {
                title: 'Colonne pour le calcul de métrique',
                type: 'string',
                enum: propertiesEnum(schema)
              },
              required: true
            },
            {
              in: 'query',
              name: 'percents',
              description: 'Les pourcentages sur lesquels calculer la métrique percentiles (inutile pour les autres métriques).',
              required: false,
              schema: {
                title: 'Pourcentages sur lesquels calculer la métrique percentiles',
                type: 'string',
                default: '1,5,25,50,75,95,99'
              }
            },
            agentTextParam,
            ...filterParams
          ],
          responses: {
            200: {
              description: 'Le résultat du calcul.',
              content: {
                'application/json': { schema: { type: 'object', properties: { agentText: agentTextProperty } } }
              }
            },
            ...errorResponses
          }
        }
      },
      '/simple_metrics_agg': {
        get: {
          summary: 'Calculer des métriques simples',
          description: 'Calculer des métriques simples standards sur toutes les colonnes possibles ou sur une liste de colonnes.',
          operationId: 'getSimpleMetricsAgg',
          'x-permissionClass': 'read',
          tags: ['Données'],
          parameters: [
            {
              in: 'query',
              name: 'metrics',
              description: 'Les métriques à appliquer. Des métriques par défaut sont appliquées en fonction du type de champ.',
              schema: {
                title: 'Métriques à appliquer',
                type: 'array',
                items: { type: 'string', enum: acceptedMetricAggs }
              }
            },
            {
              in: 'query',
              name: 'fields',
              description: 'Les clés de colonnes sur lesquelles calculer les métriques.',
              schema: {
                title: 'Colonnes sur lesquelles calculer les métriques',
                type: 'array',
                items: {
                  type: 'string',
                  enum: propertiesEnum(schema)
                }
              },
              style: 'form',
              explode: false
            },
            ...filterParams
          ],
          responses: {
            200: {
              description: 'Le résultat du calcul.',
              content: {
                'application/json': { schema: { type: 'object' } }
              }
            },
            ...errorResponses
          }
        }
      },
      '/words_agg': {
        get: {
          summary: 'Lister les mots significatifs',
          description: "Récupérer des mots significatifs d'une colonne dans un jeu de données.",
          operationId: 'getWordsAgg',
          'x-permissionClass': 'read',
          tags: ['Données'],
          parameters: [{
            in: 'query',
            name: 'field',
            description: "La clé de la colonne sur laquelle effectuer l'analyse.",
            required: true,
            schema: {
              title: "Colonne pour l'analyse",
              type: 'string',
              enum: propertiesEnum(textAggProperties)
            }
          }, {
            in: 'query',
            name: 'analysis',
            description: "Le type d'analyse textuelle effectuée sur la colonne.\n\nL'analyse \"**lang**\" est intelligente en fonction de la langue, elle calcule la racine grammaticale des mots et ignore les mots les moins significatifs.\n\nL'analyse \"**standard**\" effectue un travail plus basique d'extraction de mots bruts depuis le texte.\n\n**Paramètre en fin de vie** : il est refusé (erreur 400) sur les jeux de données indexés dans le format le plus récent, où l'analyse suit systématiquement la langue de la colonne. Il n'est encore accepté que sur les jeux de données qui n'ont pas été ré-indexés depuis.",
            schema: {
              title: "Type d'analyse à effectuer",
              type: 'string',
              default: 'lang',
              enum: ['lang', 'standard']
            }
          },
          ...filterParams],
          responses: {
            200: {
              description: "Le résultat de l'analyse.",
              content: {
                'application/json': { schema: { type: 'object' } }
              }
            },
            ...errorResponses
          }
        }
      },
      '/raw': {
        get: {
          summary: 'Télécharger',
          description: "Télécharger le jeu de données dans son format d'origine.",
          operationId: 'downloadOriginalData',
          'x-agent': xAgent.downloadOriginalData,
          'x-permissionClass': 'read',
          tags: ['Données'],
          responses: {
            200: {
              description: 'Le fichier de données.',
              content: {
                'application/octet-stream': { schema: { type: 'string', format: 'binary' } }
              }
            },
            ...readErrorResponses
          }
        }
      },
      '/convert': {
        get: {
          summary: 'Télécharger (format converti)',
          description: 'Télécharger le jeu de données après conversion automatique vers un format standard (CSV typiquement).',
          operationId: 'downloadConvertedData',
          'x-agent': xAgent.downloadConvertedData,
          'x-permissionClass': 'read',
          tags: ['Données'],
          responses: {
            200: {
              description: 'Le fichier de données converti.',
              content: {
                'application/octet-stream': { schema: { type: 'string', format: 'binary' } }
              }
            },
            ...readErrorResponses
          }
        }
      },
      '/full': {
        get: {
          summary: 'Télécharger (données enrichies)',
          description: 'Télécharger le jeu de données enrichi avec les colonnes calculées et les extensions.',
          operationId: 'downloadFullData',
          'x-permissionClass': 'read',
          tags: ['Données'],
          responses: {
            200: {
              description: 'Le fichier de données enrichi.',
              content: {
                'application/octet-stream': { schema: { type: 'string', format: 'binary' } }
              }
            },
            ...readErrorResponses
          }
        }
      },
      '/data-files': {
        get: {
          summary: 'Lister les fichiers',
          description: 'Récupérer la liste des fichiers de données disponibles (original, converti, enrichi, etc.).',
          operationId: 'listDataFiles',
          'x-permissionClass': 'read',
          tags: ['Données'],
          responses: {
            200: {
              description: 'La liste des fichiers de données.',
              content: {
                'application/json': { schema: dataFiles }
              }
            },
            ...readErrorResponses
          }
        }
      },
      '/data-files/{filePath}': {
        parameters: [{
          in: 'path',
          name: 'filePath',
          description: 'Chemin relatif du fichier de données.',
          required: true,
          schema: {
            title: 'Chemin du fichier',
            type: 'string'
          }
        }],
        get: {
          summary: 'Télécharger un fichier',
          description: 'Télécharger un fichier de données spécifique.',
          operationId: 'downloadDataFile',
          'x-permissionClass': 'read',
          tags: ['Données'],
          responses: {
            200: {
              description: 'Le fichier de données.',
              content: {
                'application/octet-stream': { schema: { type: 'string', format: 'binary' } }
              }
            },
            ...readErrorResponses
          }
        }
      },
      '/schema': {
        get: readSchema(false)
      },
      '/safe-schema': {
        get: readSchema(true)
      },
      '/api-docs.json': {
        get: {
          summary: 'Obtenir la documentation OpenAPI',
          description: 'Accéder à la documentation publique du jeu de données au format OpenAPI v3.',
          operationId: 'readApiDoc',
          'x-permissionClass': 'read',
          tags: ['Métadonnées'],
          responses: {
            200: {
              description: "La documentation publique de l'API.",
              content: {
                'application/json': { schema: { type: 'object' } }
              }
            },
            ...readErrorResponses
          }
        }
      },
      '/thumbnail': {
        get: {
          summary: 'Récupérer la vignette',
          description: "Récupérer la vignette de l'image de couverture du jeu de données, redimensionnée pour servir d'aperçu.",
          operationId: 'readThumbnail',
          'x-permissionClass': 'read',
          tags: ['Métadonnées'],
          responses: {
            200: {
              description: 'La vignette du jeu de données.',
              content: { 'image/*': {} }
            },
            401: { $ref: '#/components/responses/Unauthorized' },
            403: { $ref: '#/components/responses/Forbidden' },
            404: textPlainResponse("Le jeu de données n'existe pas ou ne possède pas d'image associée.")
          }
        }
      },
      '/attachments/{attachmentId}': {
        parameters: [{
          in: 'path',
          name: 'attachmentId',
          description: 'Identifiant (chemin relatif) de la pièce jointe de données.',
          required: true,
          schema: {
            title: 'Identifiant de la pièce jointe',
            type: 'string'
          }
        }],
        get: {
          summary: 'Télécharger une pièce jointe',
          description: 'Télécharger une pièce jointe de données référencée par une colonne de type *DigitalDocument*.',
          operationId: 'downloadAttachment',
          'x-permissionClass': 'read',
          tags: ['Données'],
          responses: {
            200: {
              description: 'Le fichier de la pièce jointe.'
            },
            ...readErrorResponses
          }
        }
      },
      ...masterData.endpoints(ds)
    },
    externalDocs: {
      description: 'Documentation sur GitHub',
      url: 'https://data-fair.github.io/'
    }
  }

  // Variant-specific pruning is skipped in merged mode so the root doc keeps every route.
  if (!merged) {
    // Dataset-type route gating uses the shared appliesTo predicates (the same list that drives the
    // permission picker). Field-dependent schema pruning is handled below.
    const datasetCtx = datasetContext(ds)
    for (const [path, methods] of Object.entries(api.paths) as [string, any][]) {
      for (const op of Object.values(methods) as any[]) {
        if (op?.operationId && !isDatasetOperationApplicable(op.operationId, datasetCtx)) {
          delete api.paths[path]
          break
        }
      }
    }

    if (textAggProperties.length === 0) {
      delete api.paths['/words_agg']
    }
    if (valuesProperties.length === 0) {
      delete api.paths['/values_agg']
      delete api.paths['/values/{field}']
      delete api.paths['/values-labels/{field}']
      delete api.paths['/metric_agg']
      delete api.paths['/simple_metrics_agg']
    }
    if (!documentProperty) {
      delete api.paths['/attachments/{attachmentId}']
    }
  }

  if (hasBbox) {
    api.paths['/geo_agg'] = {
      get: {
        summary: 'Agréger spatialement',
        description: 'Récupérer des informations agrégées spatialement sur le jeu de données.',
        operationId: 'getGeoAgg',
        'x-permissionClass': 'read',
        tags: ['Données'],
        parameters: [aggSizeParam, ...hitsParams(1, 100), formatParam, htmlParam, hintParam, ...filterParams],
        responses: {
          200: {
            description: 'Les informations du jeu de données agrégées spatialement.',
            content: {
              'application/json': { schema: { type: 'object' } }
            }
          },
          ...errorResponses
        }
      }
    }
  }

  if ((ds as any).rest && (ds as any).rest.history) {
    const size = hitsParams().find((p: any) => p.name === 'size')
    const before = {
      in: 'query',
      name: 'before',
      description: "Pagination pour remonter dans l'historique.\n\n*Automatiquement renseigné par la propriété **next** du résultat de la requête précédente.*",
      schema: {
        title: "Pagination pour remonter dans l'historique",
        default: 1,
        type: 'integer'
      }
    }
    const revisionsResponses = {
      200: {
        description: 'Les révisions.',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                total: {
                  type: 'integer',
                  description: 'Le nombre total de résultat si on ignore la pagination.'
                },
                results: {
                  type: 'array',
                  items: bulkLineSchema
                },
                next: {
                  type: 'string',
                  description: 'URL pour continuer la pagination.'
                }
              }
            }
          }
        }
      },
      ...readErrorResponses
    }
    api.paths['/revisions'] = {
      get: {
        summary: 'Récupérer les révisions',
        description: 'Récupérer les révisions de lignes triées du plus récent au plus ancien.',
        operationId: 'readRevisions',
        'x-permissionClass': 'read',
        tags: ['Données éditables'],
        parameters: [size, before],
        responses: revisionsResponses
      }
    }
    api.paths['/lines/{lineId}/revisions'] = {
      parameters: [{
        in: 'path',
        name: 'lineId',
        description: 'Identifiant de la ligne.',
        required: true,
        schema: {
          title: 'Identifiant de la ligne',
          type: 'string'
        }
      }],
      get: {
        summary: "Récupérer les révisions d'une ligne",
        description: "Récupérer les révisions d'une ligne triées du plus récent au plus ancien.",
        operationId: 'readLineRevisions',
        'x-permissionClass': 'read',
        tags: ['Données éditables'],
        parameters: [size, before],
        responses: revisionsResponses
      }
    }
  }

  if (settings?.compatODS) {
    api.paths['/compat-ods/records'] = {
      get: {
        summary: 'Récupérer les enregistrements',
        description: '**AVERTISSEMENT** : Cette opération est un prototype en cours de conception. Elle permettra de récupérer les enregistrements du jeu de données de manière identique à l\'API "/records" du portail précédent.',
        operationId: 'readCompatODSRecords',
        'x-permissionClass': 'read',
        tags: ['Rétrocompatibilité'],
        deprecated: true,
        parameters: [
          { in: 'query', name: 'select', schema: { type: 'string' } },
          { in: 'query', name: 'where', schema: { type: 'string' } },
          { in: 'query', name: 'group_by', schema: { type: 'string' } },
          { in: 'query', name: 'order_by', schema: { type: 'string' } },
          { in: 'query', name: 'limit', schema: { type: 'integer', default: 10, minimum: -1, maximum: 20000 } },
          { in: 'query', name: 'offset', schema: { type: 'integer', default: 0, minimum: 0, maximum: 20000 } }
        ],
        responses: {
          200: {
            description: 'Les enregistrements.',
            content: {
              'application/json': { schema: { type: 'object' } }
            }
          },
          ...errorResponses
        }
      }
    }

    api.paths['/compat-ods/exports/{format}'] = {
      parameters: [{
        in: 'path',
        name: 'format',
        required: true,
        schema: {
          type: 'string',
          enum: ['csv', 'xlsx', 'parquet', 'json', 'jsonl', 'geojson']
        }
      }],
      get: {
        summary: 'Exporter les données',
        description: '**AVERTISSEMENT** : Cette opération est un prototype en cours de conception. Elle permettra d\'exporter le contenu du jeu de données de manière identique à l\'API "/exports" du portail précédent.',
        operationId: 'readCompatODSExports',
        'x-permissionClass': 'read',
        tags: ['Rétrocompatibilité'],
        deprecated: true,
        parameters: [
          { in: 'query', name: 'select', schema: { type: 'string' } },
          { in: 'query', name: 'where', schema: { type: 'string' } },
          { in: 'query', name: 'order_by', schema: { type: 'string' } },
          { in: 'query', name: 'limit', schema: { type: 'integer', default: 20, minimum: -1 } }
        ],
        responses: {
          200: {
            description: 'Les enregistrements exportés.',
            content: {
              'application/json': { schema: { type: 'object' } }
            }
          },
          ...errorResponses
        }
      }
    }
  }

  // Declare the bounds the API already enforces, so OpenAPI linters (Tenable, Spectral OWASP) see them
  for (const methods of Object.values(api.paths) as any[]) {
    for (const op of Object.values(methods) as any[]) {
      for (const param of op?.parameters ?? []) {
        const s = param.schema
        if (s?.type === 'integer') s.format ??= 'int32'
        if (s?.type === 'array' && s.items?.enum?.length) s.maxItems ??= s.items.enum.length
        if (s?.type === 'array' && s.items?.type === 'integer') s.items.format ??= 'int32'
      }
    }
  }

  // The documented data read routes validated on finalizedAt (cacheHeaders.resourceBased('finalizedAt')) accept it
  // as a version timestamp — see docs/architecture/caching.md, "Consistency across requests". Added
  // on copies: some operations are module level objects shared between docs.
  const finalizedAtParam = {
    in: 'query',
    name: 'finalizedAt',
    description: "La valeur, telle quelle, de la propriété `finalizedAt` des informations du jeu de données. La réponse contient alors des données au moins aussi récentes que cette version et peut être conservée plus longtemps par les caches. Les données servies restent les données courantes : ce paramètre ne permet pas de consulter une version antérieure, et une valeur plus récente que la version courante est refusée (erreur 400). Voir la section \"Cache et fraîcheur des données\" de la description de l'API.",
    schema: { title: 'Version des données', type: 'string', format: 'date-time' }
  }
  for (const path of ['/lines', '/values_agg', '/values/{field}', '/values-labels/{field}', '/metric_agg', '/simple_metrics_agg', '/geo_agg', '/words_agg']) {
    const op = api.paths[path]?.get
    if (!op) continue
    api.paths[path] = { ...api.paths[path], get: { ...op, parameters: [...(op.parameters ?? []), finalizedAtParam] } }
  }

  // Explicit tag order — drives the navigation drawer order in the openapi-viewer.
  // Only tags that are actually used by at least one operation are listed.
  const usedTags = new Set<string>(
    Object.values(api.paths)
      .flatMap((methods: any) => Object.values(methods))
      .flatMap((op: any) => op?.tags || [])
  )
  const tagOrder = [
    'Métadonnées',
    'Données',
    'Données de référence',
    'Rétrocompatibilité'
  ]
  api.tags = tagOrder.filter(t => usedTags.has(t)).map(name => ({ name }))

  // Built last, from the pruned paths, so it never points at a route this doc doesn't expose.
  // The private doc discards this description and re-appends the guide after its own contextual
  // filter — same reason: it must reflect what the caller can actually call.
  const gettingStartedInputs: GettingStartedInputs = { aggField: valuesProperties[0]?.key, hasBbox }
  if (!merged) api.info.description += gettingStartedGuide(api, gettingStartedInputs) + (api.paths['/lines'] ? consistencyGuide(options?.publicData) : '')

  return { api, userApiRate, anonymousApiRate, bulkLineSchema, gettingStartedInputs }
}

import config from '#config'
import { i18nHttpError, i18nMessage, noRetryError, locales } from '../../misc/utils/i18n-errors.ts'
import equal from 'deep-equal'
import vocabulary from '../../../contract/vocabulary.js'
import * as geoUtils from './geo.ts'
import * as i18nUtils from '../../../i18n/utils.ts'
import * as settingsUtils from '../../misc/utils/settings.ts'
import { cleanJsonSchemaProperty } from '@data-fair/data-fair-shared/schema.js'
import { getExtensionKey } from '@data-fair/data-fair-shared/utils/extensions.js'
import capabilitiesSchema from '../../../contract/capabilities.js'
import { unsafeKeys } from './operations.ts'
import type { Db } from 'mongodb'
import type { SchemaProperty, FileDataset, DatasetInternal } from '#types'

const capabilitiesDefaultFalse = Object.entries(capabilitiesSchema.properties).filter(([, prop]) => 'default' in prop && prop.default === false).map(([key]) => key)

export const filterSchema = (schema: SchemaProperty[], reqQuery: Record<string, string>) => {
  if (reqQuery.type) {
    const types = reqQuery.type.split(',')
    schema = schema.filter(field => field.type && types.includes(field.type))
  }
  if (reqQuery.format) {
    const formats = reqQuery.format.split(',')
    schema = schema.filter(field => field.format && formats.includes(field.format))
  }
  if (reqQuery.enum === 'true') {
    schema = schema.filter(field => !!field.enum)
  }
  if (reqQuery.concept === 'true') {
    schema = schema.filter(field => !!field['x-concept'])
  }

  // in json schema format we remove calculated and extended properties by default (better matches the need of form generation)
  const filterCalculated = reqQuery.mimeType === 'application/schema+json' ? reqQuery.calculated !== 'true' : reqQuery.calculated === 'false'
  if (filterCalculated) {
    schema = schema.filter(field => !field['x-calculated'])
  }
  const filterExtension = reqQuery.mimeType === 'application/schema+json' ? reqQuery.extension !== 'true' : reqQuery.extension === 'false'
  if (filterExtension) {
    schema = schema.filter(field => !field['x-extension'])
  }
  if (reqQuery.separator === 'false') {
    schema = schema.filter(field => !field.separator)
  }
  if (reqQuery.capability) {
    schema = schema.filter(field => {
      if (capabilitiesDefaultFalse.includes(reqQuery.capability)) {
        if (!field['x-capabilities'] || !field['x-capabilities'][reqQuery.capability]) return false
      } else {
        if (field['x-capabilities'] && field['x-capabilities'][reqQuery.capability] === false) return false
      }

      if (field.key === '_id') return false
      if (reqQuery.capability.startsWith('text') && field.type !== 'string') return false
      if (reqQuery.capability === 'insensitive' && field.type !== 'string') return false
      if (field.type === 'string' && (field.format === 'date' || field.format === 'date-time')) {
        if (reqQuery.capability === 'text') return false
        if (reqQuery.capability === 'textAgg') return false
        if (reqQuery.capability === 'wildcard') return false
        if (reqQuery.capability === 'insensitive') return false
      }
      return true
    })
  }
  if (reqQuery.maxCardinality) {
    const maxCardinality = Number(reqQuery.maxCardinality)
    schema = schema.filter(field => field['x-cardinality'] != null && field['x-cardinality'] <= maxCardinality)
  }
  return schema
}

export const mergeFileSchema = (dataset: FileDataset) => {
  dataset.schema = dataset.schema || []
  const fileFields = dataset.file.schema
    .map(field => {
      // preserve existing fields, cleanSchema will adapt stuff if necessary
      const existingField = dataset.schema.find(f => f.key === field.key && !f['x-extension'])
      if (existingField) return existingField
      const { dateFormat, dateTimeFormat, codeLike, ...f } = field
      // manage default capabilities
      if (field.type === 'string' && field['x-display'] === 'textarea') f['x-capabilities'] = { index: false, values: false, insensitive: false }
      if (field.type === 'string' && field['x-display'] === 'markdown') f['x-capabilities'] = { index: false, values: false, insensitive: false }
      if (field.type === 'string' && !field['x-display'] && codeLike) f['x-capabilities'] = { text: false, insensitive: false }
      return f
    })

  // keep extension fields
  const extensionFields = dataset.schema.filter(field => field['x-extension'])
  for (const field of extensionFields) {
    if (fileFields.find(f => f.key === field.key)) throw noRetryError(400, 'errors.schema.extensionKeyConflict', { key: field.key })
  }
  let schema: SchemaProperty[] = []
  for (const prop of dataset.schema) {
    const newProp = fileFields.find(p => p.key === prop.key) ?? extensionFields.find(p => p.key === prop.key)
    if (newProp) schema.push(newProp)
  }
  schema = schema
    .concat(fileFields.filter(p => !schema.some(p2 => p.key === p2.key)))
    .concat(extensionFields.filter(p => !schema.some(p2 => p.key === p2.key)))
  dataset.schema = schema
}

/**
 * Reject a submitted schema that introduces a key which would corrupt the Elasticsearch mapping (a
 * dot, or a leading _ — see unsafeKeys).
 *
 * Called on the two paths where a client supplies schema keys — dataset creation and a structure
 * change — and only ever on the keys those paths add, so existing datasets are untouched. Virtual
 * datasets are exempt: their schema is derived from their children, never from the request.
 * `algorithm` only shapes the normalized form suggested in the error message.
 */
export const checkSchemaKeys = (schema: any[] | null | undefined, existingSchema: any[] | null | undefined, algorithm?: string) => {
  const unsafe = unsafeKeys(schema, (existingSchema ?? []).map(p => p.key), algorithm)
  if (!unsafe.length) return
  const details = Object.fromEntries(locales.map(locale => [locale, unsafe.map(({ key, normalized }) => i18nMessage('errors.schema.unsafeKeyDetail', { key, normalized }, locale)).join(', ')])) as { en: string, fr?: string }
  throw i18nHttpError(400, 'errors.schema.unsafeKeys', { details })
}

export const cleanSchema = (dataset: { schema?: SchemaProperty[], file?: { schema?: SchemaProperty[] } }) => {
  const schema = dataset.schema = dataset.schema || []
  const fileSchema = dataset.file && dataset.file.schema
  for (const f of schema) {
    // restore original type and format, in case of removal of a concept
    // or updated fields in latest file
    const fileField = fileSchema && fileSchema.find(ff => ff.key === f.key)
    if (fileField && (fileField.type !== f.type || fileField.format !== f.format)) {
      f.type = fileField.type
      if (!fileField.format) delete f.format
      else f.format = fileField.format
    }
    if (f['x-transform'] && f['x-transform'].type) {
      f.type = f['x-transform'].type
      if (f['x-transform'].format) f.format = f['x-transform'].format
      else delete f.format
    }

    // update x-originalName
    if (fileField?.['x-originalName'] && fileField['x-originalName'] !== f['x-originalName']) {
      f['x-originalName'] = fileField['x-originalName']
    }

    // apply type from concepts to the actual field (for example SIRET might be parsed a interger, but should be returned a string)
    const refersTo = f['x-refersTo']
    if (refersTo) {
      const concept = vocabulary.find(c => c.identifiers.includes(refersTo))
      // forcing other types than string is more dangerous, for now lets do just that
      if (concept && concept.type === 'string') {
        f.type = concept.type
        if (concept.format) {
          if (concept.format === 'date-time' && f.format === 'date') {
            // special case, concepts with date-time format also accept date format
          } else {
            f.format = concept.format
          }
        }
      }
    }
  }
  return schema
}

const latlonUri = 'http://www.w3.org/2003/01/geo/wgs84_pos#lat_long'

export const extendedSchema = async (db: Db | null, dataset: DatasetInternal, fixConcept = true) => {
  const datasetSchema = cleanSchema(dataset)
  const schema = datasetSchema.filter(f => f['x-extension'] || !f['x-calculated'])
  const documentProperty = datasetSchema.find(f => f['x-refersTo'] === 'http://schema.org/DigitalDocument')
  if (documentProperty) {
    if (!documentProperty['x-capabilities'] || documentProperty['x-capabilities'].indexAttachment !== false) {
      schema.push({ 'x-calculated': true, key: '_file.content', type: 'string', title: 'Contenu textuel du fichier', description: 'Résultat d\'une extraction automatique' })
      schema.push({ 'x-calculated': true, key: '_file.content_type', type: 'string', title: 'Type mime du fichier', description: 'Résultat d\'une détection automatique.' })
      schema.push({ 'x-calculated': true, key: '_file.content_length', type: 'integer', title: 'La taille en octet du fichier', description: 'Résultat d\'une détection automatique.' })
    }
    // _attachment_url is mapped as an ES "wildcard" field (see esProperty): it holds a long absolute URL
    // and only needs existence/exact filtering, not analyzed full-text or case-insensitive sub-fields.
    // Disabling those capabilities keeps the list of queryable fields consistent with the wildcard mapping
    // (which has no .text / .text_standard / .keyword_insensitive inner fields).
    const attachmentUrlCapabilities = { text: false, textStandard: false, insensitive: false, nativeWildcard: true }
    if (dataset.attachmentsAsImage) {
      schema.push({ 'x-calculated': true, key: '_attachment_url', type: 'string', title: 'URL de téléchargement unitaire de l\'image jointe', 'x-refersTo': 'http://schema.org/image', 'x-capabilities': attachmentUrlCapabilities })
    } else {
      schema.push({ 'x-calculated': true, key: '_attachment_url', type: 'string', title: 'URL de téléchargement unitaire du fichier joint', 'x-capabilities': attachmentUrlCapabilities })
    }
  }
  if (geoUtils.schemaHasGeopoint(datasetSchema) || geoUtils.schemaHasGeometry(datasetSchema)) {
    const geomProp = datasetSchema.find(p => p.key === geoUtils.schemaHasGeometry(datasetSchema))
    if (geomProp) {
      const geoShape: SchemaProperty = { 'x-calculated': true, key: '_geoshape', type: 'object', title: 'Géométrie', description: 'Au format d\'une géométrie GeoJSON' }
      if (geomProp['x-capabilities']) geoShape['x-capabilities'] = geomProp['x-capabilities']
      schema.push(geoShape)
    }
    if (geomProp && (!geomProp['x-capabilities'] || geomProp['x-capabilities'].geoCorners !== false)) {
      schema.push({ 'x-calculated': true, key: '_geocorners', type: 'array', title: 'Boite englobante de la géométrie', description: 'Sous forme d\'un tableau de coordonnées au format "lat,lon"' })
    }
    const geopoint: SchemaProperty = { 'x-calculated': true, key: '_geopoint', type: 'string', title: 'Coordonnée géographique', description: 'Centroïde au format "lat,lon"' }
    if (!schema.find(p => p['x-refersTo'] === latlonUri)) geopoint['x-refersTo'] = latlonUri
    schema.push(geopoint)
  }
  if (dataset.isRest) {
    schema.push({
      'x-calculated': true,
      key: '_updatedAt',
      type: 'string',
      format: 'date-time',
      title: 'Date de mise à jour',
      description: 'Date de dernière mise à jour de la ligne du jeu de données'
    })
    if (dataset.rest?.storeUpdatedBy) {
      schema.push({
        'x-calculated': true,
        key: '_updatedBy',
        type: 'string',
        title: 'Utilisateur de mise à jour',
        'x-capabilities': { insensitive: false, text: false, textStandard: false }
      })
      schema.push({
        'x-calculated': true,
        key: '_updatedByName',
        type: 'string',
        title: 'Nom de l\'utilisateur de mise à jour',
        'x-capabilities': { text: false }
      })
    }
  }
  if (dataset.isRest && dataset.rest?.lineOwnership) {
    // datasets created before these columns became x-calculated persisted them as regular properties,
    // so they survived the filter above; drop the stale definitions before pushing the calculated ones
    for (const key of ['_owner', '_ownerName']) {
      const legacyIndex = schema.findIndex(p => p.key === key)
      if (legacyIndex !== -1) schema.splice(legacyIndex, 1)
    }
    schema.push({
      'x-calculated': true,
      key: '_owner',
      type: 'string',
      title: 'Propriétaire de la ligne',
      'x-capabilities': { insensitive: false, text: false, textStandard: false }
    })
    schema.push({
      'x-calculated': true,
      key: '_ownerName',
      type: 'string',
      title: 'Nom du propriétaire de la ligne',
      'x-capabilities': { text: false }
    })
  }
  schema.push({ 'x-calculated': true, key: '_id', type: 'string', format: 'uri-reference', title: 'Identifiant', description: 'Identifiant unique parmi toutes les lignes du jeu de données' })
  schema.push({ 'x-calculated': true, key: '_i', type: 'integer', title: 'Numéro de ligne', description: 'Indice de la ligne dans le fichier d\'origine' })
  schema.push({ 'x-calculated': true, key: '_rand', type: 'integer', title: 'Nombre aléatoire', description: 'Un nombre aléatoire associé à la ligne qui permet d\'obtenir un tri aléatoire par exemple' })

  if (fixConcept) await fixConcepts(dataset, schema)
  return schema
}

// maintain coherent x-refersTo and x-concept annotations
export const fixConcepts = async (dataset: any, schema: SchemaProperty[]) => {
  let ownerVocabulary
  const standardVocabulary = i18nUtils.vocabularyArray.fr // TODO: how to internalize this ? have a metadata locale info on the dataset ?
  for (const field of schema) {
    const refersTo = field['x-refersTo']
    if (refersTo) {
      let concept = standardVocabulary.find(c => c.identifiers.includes(refersTo))
      if (!concept) {
        ownerVocabulary = ownerVocabulary || await settingsUtils.getPrivateOwnerVocabulary(dataset.owner)
        concept = ownerVocabulary.find((c: { identifiers: string[] }) => c.identifiers.includes(refersTo))
      }
      if (concept) {
        field['x-concept'] = { id: concept.id, title: concept.title, primary: true }
      }
    } else {
      delete field['x-concept']
    }
  }
}

export const tableSchema = (schema: SchemaProperty[]) => {
  return {
    fields: schema.filter(f => !f['x-calculated'])
      .filter(f => !f['x-extension'])
      .map(f => {
        const field: any = { name: f.key, title: f.title || f['x-originalName'], type: f.type }
        if (f.description) field.description = f.description
        // if (f.format) field.format = f.format // commented besause uri-reference format is not in tableschema
        if (f['x-refersTo']) field.rdfType = f['x-refersTo']
        return field
      })
  }
}

export const jsonSchema = (schema: SchemaProperty[], publicBaseUrl?: string, flatArrays?: boolean): any => {
  const properties: Record<string, unknown> = {}
  for (const p of schema) {
    properties[p.key] = cleanJsonSchemaProperty(p, config.publicUrl, publicBaseUrl, flatArrays)
  }
  return {
    type: 'object',
    required: schema.filter(p => p['x-required']).map(p => p.key),
    properties
  }
}

/** the query parameters that keep only some columns (filterSchema, sendSchema) */
const columnFilterParams = ['type', 'format', 'enum', 'concept', 'separator', 'capability', 'maxCardinality', 'uniqueValues']

/** the platform fields a stored line of an editable dataset carries beside its columns, when its schema has them */
const linePlatformKeys = ['_id', '_i', '_updatedAt', '_updatedBy', '_updatedByName', '_owner', '_ownerName']

/**
 * The answer of GET /schema?mimeType=application/schema+json: the JSON Schema of a line. With
 * extension=true, as the line forms ask for it (the UI's and the agents'), an editable dataset's schema
 * also declares read-only what a read line holds beside the columns: the platform fields and the
 * object of each active remote service extension. A form loaded with a read line then keeps them
 * unchanged instead of showing them removed. Marked x-calculated: the UI's line forms leave them out.
 */
export const jsonSchemaAnswer = (dataset: { isRest?: boolean, schema?: SchemaProperty[], extensions?: any[] }, schema: SchemaProperty[], reqQuery: Record<string, string>, publicBaseUrl?: string) => {
  const answer = jsonSchema(schema, publicBaseUrl, reqQuery.arrays !== 'true')
  if (!dataset.isRest || reqQuery.extension !== 'true' || reqQuery.calculated === 'true') return answer
  // a column filter asks for some columns, not for a whole line
  if (columnFilterParams.some(param => reqQuery[param])) return answer
  for (const key of linePlatformKeys) {
    const prop = dataset.schema?.find(p => p.key === key && p['x-calculated'])
    if (prop && !answer.properties[key]) answer.properties[key] = { type: prop.type, ...(prop.title ? { title: prop.title } : {}), readOnly: true, 'x-calculated': true }
  }
  for (const extension of dataset.extensions ?? []) {
    if (!extension.active || extension.type !== 'remoteService') continue
    const key = getExtensionKey(extension)
    if (!answer.properties[key]) answer.properties[key] = { type: 'object', readOnly: true, 'x-calculated': true }
  }
  return answer
}

const validationProps = ['x-labelsRestricted', 'x-required', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern']

export const schemaHasValidationRules = (schema: SchemaProperty[]) => {
  for (const prop of schema) {
    for (const validationProp of validationProps) {
      if (validationProp in prop && prop[validationProp] !== false) return true
    }
  }
  return false
}

export const schemasValidationCompatible = (newSchema: SchemaProperty[], oldSchema: SchemaProperty[]) => {
  for (const prop of newSchema) {
    const existingProp = oldSchema.find(p => p.key === prop.key)
    if (existingProp) {
      for (const validationProp of validationProps) {
        if (validationProp in prop && prop[validationProp] !== existingProp[validationProp]) return false
      }
      if (prop['x-labelsRestricted'] && existingProp['x-labelsRestricted'] && !equal(prop['x-labels'], existingProp['x-labels'])) {
        return false
      }
    }
  }
  return true
}

const sortSchema = (p1: SchemaProperty, p2: SchemaProperty) => p1.key.localeCompare(p2.key)

const innociousSchemaProps = validationProps.concat(['title', 'description', 'icon', 'x-display', 'x-master', 'x-labels', 'x-group', 'x-cardinality', 'readOnly', 'enum', 'x-originalName', 'x-transform', 'x-concept'])

const removeInnocuous = (p: SchemaProperty) => {
  const cleanProp = { ...p }
  for (const prop of innociousSchemaProps) delete cleanProp[prop]
  return cleanProp
}

// TODO: we should never ignore calculated properties, they have an impact on true compatibility
export const schemasFullyCompatible = (schema1: SchemaProperty[], schema2: SchemaProperty[], ignoreCalculated = false) => {
  // a change in these properties does not consitute a breaking change of the api
  // and does not require a re-finalization of the dataset when patched
  const schema1Bare = schema1.filter(p => !(p['x-calculated'] && ignoreCalculated)).map(removeInnocuous).sort(sortSchema)
  const schema2Bare = schema2.filter(p => !(p['x-calculated'] && ignoreCalculated)).map(removeInnocuous).sort(sortSchema)
  return equal(schema1Bare, schema2Bare)
}

export const getSchemaBreakingChanges = (schema: SchemaProperty[], patchedSchema: SchemaProperty[], ignoreExtensions = false, strict = false) => {
  const breakingChanges: { type: string, key: string, summary: string }[] = []
  // WARNING, this functionality is kind of a duplicate of the UI in dataset-schema.vue
  for (const field of schema) {
    if (field['x-calculated']) continue
    if (field['x-extension'] && ignoreExtensions) continue
    const patchedField = patchedSchema.find(pf => pf.key === field.key)
    if (!patchedField) {
      breakingChanges.push({ type: 'missing', key: field.key, summary: `colonne ${field['x-originalName'] ?? field.key} manquante` })
      continue
    }
    if (patchedField.type !== field.type) {
      breakingChanges.push({ type: 'type', key: field.key, summary: `colonne ${field['x-originalName'] ?? field.key} a changé de type ${field.type} -> ${patchedField.type}` })
      continue
    }
    const format = (field.format && field.format !== 'uri-reference') ? field.format : null
    const patchedFormat = (patchedField.format && patchedField.format !== 'uri-reference') ? patchedField.format : null
    if (patchedFormat !== format) {
      breakingChanges.push({ type: 'type', key: field.key, summary: `colonne ${field['x-originalName'] ?? field.key} a changé de type ${field.format ?? field.type} -> ${patchedField.format ?? patchedField.type}` })
      continue
    }
  }
  if (strict) {
    for (const field of patchedSchema) {
      if (field['x-calculated']) continue
      if (field['x-extension'] && ignoreExtensions) continue
      const originalField = schema.find(f => f.key === field.key)
      if (!originalField) {
        breakingChanges.push({ type: 'added', key: field.key, summary: `colonne ${field['x-originalName'] ?? field.key} ajoutée` })
        continue
      }
    }
  }
  return breakingChanges
}

export const schemasTransformChange = (schema: SchemaProperty[], patchedSchema: SchemaProperty[]) => {
  const schemaTransform1 = schema.filter(p => p['x-transform']).map(p => ({ key: p.key, transform: p['x-transform'] })).sort(sortSchema)
  const schemaTransform2 = patchedSchema.filter(p => p['x-transform']).map(p => ({ key: p.key, transform: p['x-transform'] })).sort(sortSchema)
  return !equal(schemaTransform1, schemaTransform2)
}

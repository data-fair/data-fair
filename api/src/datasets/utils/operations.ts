import Ajv from 'ajv'
import addFormats from 'ajv-formats'
import moment from 'moment-timezone'
import slug from 'slugify'
import compatOdsEscapeKey from '../../api-compat/ods/escape-key.ts'

const ajv = new Ajv()
addFormats(ajv)

export interface SniffDateConfig {
  dateTimeFormats: string[]
  dateFormats: string[]
}

export interface FormatDateConfig {
  defaultTimeZone: string
}

// underscore is accepted and ignored around numbers and booleans
const trimablePrefix = '(\\s|_)*'

const trimValue = (value: string): string => {
  return value
    .trim()
    .replace(new RegExp(`^${trimablePrefix}`, 'g'), '')
    .replace(new RegExp(`${trimablePrefix}$`, 'g'), '')
}

const formatNumber = (cleanValue: string): number => {
  return Number(cleanValue.replace(/\s/g, '').replace(',', '.'))
}

const checkInteger = (val: string): boolean => {
  const number = formatNumber(trimValue(val))
  if (isNaN(number)) return false
  return Number.isInteger(number)
}

// recognize an attachment-path column when a majority of non-empty values match an
// uploaded file; per-value mismatches don't block detection.
const matchesMostAttachments = (values: string[], attachmentsPaths: string[]): boolean => {
  const definedValues = values
    .filter(v => !!v)
    .map(v => v.trim())
    .filter(v => !!v)
  if (!definedValues.length) return false
  const validCount = definedValues.filter(v => attachmentsPaths.includes(v)).length
  return validCount > definedValues.length / 2
}
const booleanRegexp = new RegExp(`^${trimablePrefix}(0|1|-1|true|false|vrai|faux|oui|non|yes|no)${trimablePrefix}$`, 'i')
const dateTimeSchema = ajv.compile({ type: 'string', format: 'date-time' })
const dateSchema = ajv.compile({ type: 'string', format: 'date' })
// build an array with both the original and zero-padded variant (D->DD, M->MM, etc.)
// to handle strict mode in moment >= 2.30 where D won't match '01' etc.
const dateFormatsWithPadded = (format: string): string[] => {
  const paddedFormat = format
    .replace(/\bD\b/g, 'DD').replace(/\bM\b/g, 'MM')
    .replace(/\bH\b/g, 'HH').replace(/\bm\b/g, 'mm').replace(/\bs\b/g, 'ss')
  return paddedFormat !== format ? [format, paddedFormat] : [format]
}
const hasDateFormat = (format: string) => {
  const formats = dateFormatsWithPadded(format)
  return (value: string): boolean => moment(value, formats, true).isValid()
}

function checkAll (values: string[], check: (val: string) => boolean): boolean {
  const definedValues = values
    .filter(v => !!v)
    .map(v => v.trim())
    .filter(v => !!v)

  if (!definedValues.length) return false
  return definedValues.every(value => check(value))
}

const defaultSniffDateConfig: SniffDateConfig = {
  dateTimeFormats: [
    'D/M/YYYY H:m',
    'D/M/YY H:m',
    'D/M/YYYY, H:m',
    'D/M/YY, H:m',
    'D/M/YYYY H:m:s',
    'D/M/YY H:m:s',
    'D/M/YYYY, H:m:s',
    'D/M/YY, H:m:s',
    'YYYY-MM-DDTHH:mm:ss',
    'YYYY-MM-DD HH:mm:ss'
  ],
  dateFormats: [
    'D/M/YYYY',
    'D/M/YY',
    'YYYY/M/D'
  ]
}

// A "code" value: ascii letters/digits plus common code punctuation, no whitespace, and at
// least one digit. The digit requirement keeps short label columns (enums, French words)
// out — for them stemming/insensitive-sort genuinely matter.
const codeRegexp = /^[A-Za-z0-9_./-]+$/
const isCodeValue = (value: string): boolean => codeRegexp.test(value) && /\d/.test(value)

export const sniff = (values: string[], attachmentsPaths: string[] = [], existingField?: any, dateConfig?: SniffDateConfig): any => {
  if (!values.length) return { type: 'empty' }

  const { dateTimeFormats, dateFormats } = dateConfig ?? defaultSniffDateConfig

  if (attachmentsPaths && attachmentsPaths.length && matchesMostAttachments(values, attachmentsPaths)) {
    return { type: 'string', 'x-refersTo': 'http://schema.org/DigitalDocument' }
  }
  if (checkAll(values, val => booleanRegexp.test(val))) return { type: 'boolean' }
  if (checkAll(values, checkInteger)) return { type: 'integer' }
  if (checkAll(values, val => !isNaN(formatNumber(trimValue(val))))) return { type: 'number' }
  for (const dateTimeFormat of dateTimeFormats) {
    if (checkAll(values, hasDateFormat(dateTimeFormat))) return { type: 'string', format: 'date-time', dateTimeFormat }
  }
  if (checkAll(values, dateTimeSchema)) return { type: 'string', format: 'date-time' }
  for (const dateFormat of dateFormats) {
    if (checkAll(values, hasDateFormat(dateFormat))) return { type: 'string', format: 'date', dateFormat }
  }
  if (checkAll(values, dateSchema)) return { type: 'string', format: 'date' }
  return sniffText(values)
}

const sniffText = (values: string[]) => {
  if (checkAll(values, val => val.length <= 200)) {
    // machine codes: analyzed-french matching and insensitive sort are irrelevant
    // (mergeFileSchema translates this into default x-capabilities on NEW fields only)
    if (checkAll(values, isCodeValue)) return { type: 'string', codeLike: true }
    return { type: 'string' }
  }
  return { type: 'string', 'x-display': 'textarea' }
}

type DeclaredType = { type: string, format?: string, separator?: string }

// Type declared by a typed source file (parquet): it wins over the sniffed one, but a plain
// string column keeps what sniffing finds among strings (dates, codes, long texts).
export const sniffDeclared = (values: string[], attachmentsPaths: string[], declared: DeclaredType, dateConfig?: SniffDateConfig): any => {
  const sniffed = sniff(values, attachmentsPaths, undefined, dateConfig)
  if (sniffed.type === 'empty') return sniffed
  const separator = declared.separator ? { separator: declared.separator } : {}
  if (sniffed.type === declared.type && sniffed.format === declared.format) return { ...sniffed, ...separator }
  if (declared.type === 'string' && !declared.format) {
    return { ...(sniffed.type === 'string' ? sniffed : sniffText(values)), ...separator }
  }
  return { type: declared.type, ...(declared.format && { format: declared.format }), ...separator }
}

export const format = (value: any, prop: any, fileProp?: any, ignoreSeparator?: boolean, dateConfig?: FormatDateConfig): any => {
  if (value === null || value === undefined || value === '') return null
  if (!ignoreSeparator && typeof value === 'string' && prop.separator) {
    return value.split(prop.separator.trim())
      .map((part: string) => format(part.trim(), prop, fileProp, true, dateConfig))
      .filter((v: any) => v !== null)
  }
  if (typeof value !== 'string') value = JSON.stringify(value)
  value = value.trim()
  if (!value) return null

  const defaultTimeZone = dateConfig?.defaultTimeZone ?? 'Europe/Paris'

  if (prop.type === 'string' && prop.format === 'date') {
    const dateFormat = (fileProp && fileProp.dateFormat) || prop.dateFormat
    if (dateFormat) {
      const date = moment(value, dateFormatsWithPadded(dateFormat), true)
      if (date.isValid()) return date.format('YYYY-MM-DD')
    }
  }

  if (prop.type === 'string' && prop.format === 'date-time') {
    const dateTimeFormat = (fileProp && fileProp.dateTimeFormat) || prop.dateTimeFormat
    if (dateTimeFormat) {
      const timeZone = prop.timeZone || defaultTimeZone
      const date = moment.tz(value, dateFormatsWithPadded(dateTimeFormat), true, timeZone)
      if (date.isValid()) return date.format()
    } else {
      if (value[10] !== 'T') value = value.substring(0, 10) + 'T' + value.substring(11)
      const isValid = dateTimeSchema(value)
      if (!isValid) {
        const date = moment.tz(value, null as any, true, prop.timeZone || defaultTimeZone)
        value = date.format()
      }
    }
  }
  if (prop.type === 'string') return value
  const cleanValue = trimValue(value)
  if (!cleanValue) return null
  if (prop.type === 'boolean') return ['1', 'true', 'vrai', 'oui', 'yes'].includes(cleanValue.toLowerCase())
  if (prop.type === 'integer' || prop.type === 'number') return formatNumber(cleanValue)
}

// WARNING: this code is duplicated in public/assets/dataset-utils.js
export const escapeKey = (key: string, algorithm?: string): string => {
  if (algorithm === 'legacy') {
    key = key.replace(/\.|\s|\$|;|,|:|!/g, '_').replace(/"/g, '')
    // prefixing by _ is reserved to fields calculated by data-fair
    while (key.startsWith('_')) {
      key = key.slice(1)
    }
    return key
  } else if (algorithm === 'compat-ods') {
    return compatOdsEscapeKey(key)
  } else {
    return slug(key, { lower: true, strict: true, replacement: '_' })
  }
}

/**
 * List the schema properties whose key would corrupt the Elasticsearch mapping, with the normalized
 * form (see escapeKey) to suggest instead.
 *
 * A schema submitted through the API lands verbatim in the mapping (buildIndexMappings does
 * `properties[prop.key] = ...`), and two kinds of key break it:
 * - a dot, which Elasticsearch expands into an object path: the column is silently nested when it
 *   stands alone, and index creation fails outright — leaving the dataset stuck in status 'error'
 *   with no index — when a scalar column of the same name exists;
 * - a leading _, reserved for data-fair's own calculated columns, which it would shadow.
 *
 * Any other un-normalized key (camelCase, uppercase…) is harmless to the index and widely used by
 * API clients, so it is accepted. Offending keys are reported rather than rewritten: silently
 * renaming a column would break the line writes of the client that declared it.
 *
 * Only keys absent from `existingKeys` are checked, so datasets predating this gate keep being
 * patchable. Calculated and extension properties are exempt: they legitimately use _ prefixes and dots.
 */
export const unsafeKeys = (
  schema: { key: string, 'x-calculated'?: boolean, 'x-extension'?: string }[] | null | undefined,
  existingKeys: Iterable<string>,
  algorithm?: string
): { key: string, normalized: string }[] => {
  if (!schema) return []
  const known = new Set(existingKeys)
  const unsafe: { key: string, normalized: string }[] = []
  for (const prop of schema) {
    if (!prop?.key || prop['x-calculated'] || prop['x-extension']) continue
    if (known.has(prop.key)) continue
    if (!prop.key.includes('.') && !prop.key.startsWith('_')) continue
    unsafe.push({ key: prop.key, normalized: escapeKey(prop.key, algorithm) })
  }
  return unsafe
}

// the message for the columns of a file whose names escape to the same key (e.g. "ID" and "id")
export const keyCollisionsError = (columns: { key: string, 'x-originalName'?: string | null }[]): string | undefined => {
  const namesByKey = new Map<string, string[]>()
  for (const { key, 'x-originalName': name } of columns) {
    const names = namesByKey.get(key)
    if (names) names.push(name ?? key)
    else namesByKey.set(key, [name ?? key])
  }
  const collisions = [...namesByKey]
    .filter(([, names]) => names.length > 1)
    .map(([key, names]) => `${names.map(name => `"${name}"`).join(', ')} (key "${key}")`)
  if (!collisions.length) return
  return `Failed to analyze the file, some columns map to the same key: ${collisions.join('; ')}. Rename or remove the duplicates before loading the file.`
}

import { esProperty, currentIndexShape } from './operations.ts'

// A /lines read from doc values instead of stored fields (no #config import: unit-testable).
//
// ES loads each hit's stored fields (`_id`, `_source`) in its fetch phase, a block decompression per hit
// (~9 µs). For a narrow select of scalar columns the column-oriented doc values answer the same values
// about ten times faster (`stored_fields: "_none_"` + `docvalue_fields`). The rows must stay identical to
// those read from `_source`, which holds only for some columns (measured on ES 7.17, every row of two
// indices):
// - identical: long, double, boolean, a keyword under `ignore_above`, a `date` column (format date,
//   stored `YYYY-MM-DD`) read with the format `yyyy-MM-dd`;
// - different: a date-time (doc values are UTC epochs: the offset of `_source` is lost), a keyword over
//   `ignore_above` (no doc value: the cell would be empty), a multi-valued column (doc values are sorted
//   and deduplicated), text, geo and wildcard columns.
// The keys of a doc values hit come in the order of the request, those of `_source` in the order of the
// stored line, so only the formats that place values by column (compact-json, csv) keep their bytes; json
// writes each row object as is.

const formats = new Set(['compact-json', 'csv'])
const noAnalyzers = { search: '', index: '' }

const docValueField = (prop: any, dataset: any): string | { field: string, format: string } | null => {
  if (!prop || prop.key === '_id' || prop.separator) return null
  const esProp = esProperty(prop, noAnalyzers, currentIndexShape(dataset))
  if (!esProp || esProp.doc_values === false || esProp.enabled === false) return null
  switch (esProp.type) {
    case 'long':
    case 'integer':
    case 'double':
    case 'boolean':
      return prop.key
    case 'date':
      return prop.format === 'date' ? { field: prop.key, format: 'yyyy-MM-dd' } : null
    case 'keyword':
      // values over ignore_above have no doc value: only a column known to hold none of them, as
      // detected at the last finalize. Never on an editable dataset: a line write can add one at any time
      // and the flag waits for the next finalize (and for the 30 s of the memoized dataset of each process).
      if (dataset.isRest || dataset.status !== 'finalized' || !Array.isArray(dataset._esIgnoredKeywordFields)) return null
      return dataset._esIgnoredKeywordFields.includes(prop.key) ? null : prop.key
    default:
      return null
  }
}

/**
 * The `docvalue_fields` of a streamed /lines read whose rows doc values can give unchanged, else null.
 * `keys`: the `_source` keys of the read (sourceKeys).
 */
export const docValueFields = (dataset: any, query: Record<string, any>, keys: string[]): Array<string | { field: string, format: string }> | null => {
  if (!formats.has(query.format) || dataset.isVirtual || !keys.length) return null
  // derived fields that need what doc values do not give (_id, highlights, the image url of a thumbnail,
  // the geopoint of a distance, markdown rendered from the whole text)
  if (query.thumbnail || query.highlight || query.html || query.wkt || query.geo_distance || query._c_geo_distance) return null
  const fields = []
  for (const key of keys) {
    const field = docValueField(dataset.schema.find((p: any) => p.key === key), dataset)
    if (!field) return null
    fields.push(field)
  }
  return fields
}

/** Switch an /lines ES query from `_source` to the doc values. */
export const useDocValues = (esQuery: any, fields: Array<string | { field: string, format: string }>): void => {
  delete esQuery._source
  esQuery.stored_fields = '_none_'
  esQuery.docvalue_fields = fields
}

/** The `_source` equivalent of a hit read from doc values: each single value unwrapped from its array. */
export const docValuesSource = (fields: Record<string, any[]> | undefined): Record<string, any> => {
  const source: Record<string, any> = {}
  if (fields) for (const key in fields) source[key] = fields[key][0]
  return source
}

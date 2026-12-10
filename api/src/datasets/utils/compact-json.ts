import { sourceKeys, isAgentRead } from '../es/commons.ts'

// The columns of a compact-json /lines response: a JSON Schema description of each row position, so that
// every row can be a bare array of values. Only the annotations a reader needs to interpret a value are
// kept; `enum` and `x-cardinality` are left out (they can be long and say nothing of a position).
export type CompactJsonColumn = {
  key: string
  type?: string
  format?: string
  title?: string
  'x-originalName'?: string
  'x-refersTo'?: string
  'x-calculated'?: boolean
  separator?: string
}

const annotations = ['type', 'format', 'title', 'x-originalName', 'x-refersTo', 'x-calculated', 'separator'] as const

const describeField = (key: string, prop: any): CompactJsonColumn => {
  const column: Record<string, any> = { key }
  if (prop) {
    for (const annotation of annotations) {
      if (prop[annotation] !== undefined) column[annotation] = prop[annotation]
    }
  }
  return column as CompactJsonColumn
}

/**
 * The columns of a page: the fields read from the source, then the items' derived keys under the conditions
 * prepareResultItem adds them (a key already a schema column is not repeated).
 */
export const compactColumns = (dataset: any, query: Record<string, any>, resultCtx: any): CompactJsonColumn[] => {
  const schemaByKey = new Map<string, any>(dataset.schema.map((f: any) => [f.key, f]))
  const columns = sourceKeys(dataset, query).map(key => describeField(key, schemaByKey.get(key)))
  if (query.wkt === 'true') {
    // prepareResultItem turns the geometries into WKT strings
    for (const column of columns) {
      if (column.key === '_geoshape' || column.key === resultCtx.geometryField?.key) {
        column.type = 'string'
        delete column.format
      }
    }
  }
  const add = (key: string, type: string) => {
    if (!columns.some(c => c.key === key)) columns.push({ key, type })
  }
  if (!isAgentRead(query) || query.q) add('_score', 'number')
  if (resultCtx.selectIncludesId) add('_id', 'string')
  if (resultCtx.highlightKeys) add('_highlight', 'object')
  if (query.thumbnail) add('_thumbnail', 'string')
  if (resultCtx.geoDistanceParts) add('_geo_distance', 'number')
  return columns
}

/** The values of an item in the order of the columns: an absent value is null. */
export const rowValues = (columns: CompactJsonColumn[], item: Record<string, any>): any[] =>
  columns.map(c => item[c.key] ?? null)

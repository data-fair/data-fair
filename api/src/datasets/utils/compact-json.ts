import { sourceKeys, isAgentRead } from '../es/commons.ts'

/**
 * The columns of a compact-json /lines response: the keys of the row positions, so that every row can be a
 * bare array of values. The fields read from the source, then the items' derived keys under the conditions
 * prepareResultItem adds them (a key already a schema column is not repeated).
 */
export const compactColumns = (dataset: any, query: Record<string, any>, resultCtx: any): string[] => {
  const columns = sourceKeys(dataset, query)
  const add = (key: string) => {
    if (!columns.includes(key)) columns.push(key)
  }
  if (!isAgentRead(query) || query.q) add('_score')
  if (resultCtx.selectIncludesId) add('_id')
  if (resultCtx.highlightKeys) add('_highlight')
  if (query.thumbnail) add('_thumbnail')
  if (resultCtx.geoDistanceParts) add('_geo_distance')
  return columns
}

/** The values of an item in the order of the columns: an absent value is null. */
export const rowValues = (columns: string[], item: Record<string, any>): any[] =>
  columns.map(k => item[k] ?? null)

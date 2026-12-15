import { rowClass, rowArray, type CompactRow } from '@data-fair/lib-utils/compact-json/rows.js'

/**
 * The row builder of one compact-json page of the table: the array behind the lib's accessor class (one class
 * per page), or, for columns the accessor class refuses (a column named toJSON), a plain object per row,
 * null values omitted, for that page only.
 */
export const pageRowBuilder = (columns: string[]): (values: any[]) => CompactRow => {
  let Row: ReturnType<typeof rowClass>
  try {
    Row = rowClass(columns)
  } catch (err) {
    return values => {
      const o: Record<string, any> = {}
      for (let i = 0; i < columns.length; i++) {
        if (values[i] === null || values[i] === undefined) continue
        Object.defineProperty(o, columns[i], { value: values[i], enumerable: true, writable: true, configurable: true })
      }
      return o as CompactRow
    }
  }
  return values => new Row(values)
}

/** A plain object of a row of the table, null values omitted (the shape of format=json). */
export const rowToObject = (raw: CompactRow): Record<string, any> => rowArray in raw ? raw.toJSON() : { ...(raw as Record<string, any>) }

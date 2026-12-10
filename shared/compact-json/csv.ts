// CSV cells from the columns of a `format=compact-json` response of /lines. Works in the browser and in Node.
// Byte-identical to the server serializer (api/src/datasets/utils/csv-jit.ts): same quoting rules, same per-type cells.
// A null value (key absent in the compact-json row) gives the same cell as an undefined one on the server.

export type CsvSchemaProperty = { key: string, type?: string, 'x-originalName'?: string }
export type CsvOptions = { sep: string, header: boolean, bom: boolean }
export type CompiledCsv = { prologue: string, row: (values: any[]) => string }

// types of the special fields a request can add after the selected ones
const specialTypes: Record<string, string> = {
  _score: 'number',
  _geo_distance: 'number',
  _id: 'string',
  _thumbnail: 'string',
  _highlight: 'object'
}

const quote = (s: string) => '"' + s.replace(/"/g, '""').replace(/\0/g, '') + '"'

const makeFmt = (sep: string) => {
  const needsQuoteRe = new RegExp('["\r\n' + sep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ']')
  return (v: unknown): string => {
    if (v === null || v === undefined) return ''
    const t = typeof v
    if (t === 'string') return quote(v as string)
    if (t === 'number') return '' + (v as number)
    if (t === 'boolean') return v ? '1' : '0'
    if (t === 'bigint') return '' + (v as bigint)
    if (v instanceof Date) return '' + v.getTime()
    let s: string | undefined
    try {
      s = JSON.stringify(v)
    } catch {
      s = String(v)
    }
    if (s === undefined) return ''
    if (needsQuoteRe.test(s)) return quote(s)
    return s.replace(/\0/g, '')
  }
}

export const compileCsv = (columns: string[], schema: CsvSchemaProperty[], opts: CsvOptions): CompiledCsv => {
  const { sep } = opts
  const propByKey = new Map<string, CsvSchemaProperty>()
  for (const p of schema) propByKey.set(p.key, p)
  const fmt = makeFmt(sep)

  const header = opts.header ? columns.map(key => quote(propByKey.get(key)?.['x-originalName'] || key)).join(sep) + '\n' : ''
  const prologue = (opts.bom ? '﻿' : '') + header

  const cells: ((v: any) => string)[] = columns.map(key => {
    const type = propByKey.get(key)?.type ?? specialTypes[key]
    switch (type) {
      case 'string': return v => v == null ? '' : quote(v)
      case 'integer':
      case 'number': return v => v == null ? '' : '' + v
      case 'boolean': return v => v == null ? '' : v ? '1' : '0'
      default: return fmt
    }
  })
  const n = cells.length
  const row = (values: any[]): string => {
    let out = ''
    for (let i = 0; i < n; i++) out += (i ? sep : '') + cells[i](values[i])
    return out + '\n'
  }
  return { prologue, row }
}

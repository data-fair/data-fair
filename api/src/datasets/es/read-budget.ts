import os from 'node:os'
import type { Response } from 'express'
import config from '#config'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { collectReadBytesHeld, countReadBytesRefused } from './metrics.ts'

// Bytes budget of the process: the ES bytes read by the chunked reads of the /lines pages in progress,
// counted in one per-process counter and released when the response closes. A page is refused when the
// budget is already reached (admit, before its first chunk) or when one of its chunks crosses it (add):
// 503, never a wait. A page whose own bytes pass maxPage is refused with a 400 (a retry would fail the
// same way). The refusals carry `readBudget: true`: they are not ES errors and never go through manageESError.
// A page admitted with a weight counts its bytes times that weight, in the budget and against maxPage: the
// xlsx/ods pages, whose workbook is built whole in memory (SHEET_WEIGHT).

// measured: a 250 MB xlsx page took the process to about 4.6 GB (benchmark/INVESTIGATIONS.md §18)
export const SHEET_WEIGHT = 18

export interface PageBudget {
  admit (weight?: number): void
  add (bytes: number): void
  release (): void
}

// the 503 is exposed: lib-express would hide the message of a 5xx in production
const refusal = (status: number, message: string) => Object.assign(httpError(status, message, { expose: status === 503 }), { readBudget: true })

export class ReadBudget {
  held = 0
  readonly limit: number
  readonly maxPage: number
  constructor (limit: number, maxPage = Infinity) {
    this.limit = limit
    this.maxPage = maxPage
  }

  // onBudgetRefused runs just before a 503 is thrown (the route sets Retry-After)
  page (onBudgetRefused = () => {}): PageBudget {
    let pageBytes = 0
    let weight = 1
    let released = false
    const refuseBudget = () => {
      countReadBytesRefused('budget')
      onBudgetRefused()
      return refusal(503, 'Too many large pages are being read, retry later.')
    }
    return {
      admit: (w = 1) => {
        weight = w
        if (this.held >= this.limit) throw refuseBudget()
      },
      add: (bytes) => {
        if (released) return
        pageBytes += bytes * weight
        this.held += bytes * weight
        if (pageBytes > this.maxPage) {
          countReadBytesRefused('page')
          throw refusal(400, weight > 1
            ? 'The search response is too large for this format, request fewer lines or fewer columns, or use the csv format.'
            : 'The search response is too large, request fewer lines or fewer columns.')
        }
        if (this.held > this.limit) throw refuseBudget()
      },
      release: () => {
        if (released) return
        released = true
        this.held -= pageBytes
      }
    }
  }
}

// unconstrained, constrainedMemory() returns 0 or a huge number depending on the platform: the host's memory caps it
const memory = Math.min(process.constrainedMemory() || os.totalmem(), os.totalmem())
const limit = config.readBytesBudget ?? 0.5 * memory
const processBudget = new ReadBudget(limit, config.readBytesMaxPage ?? limit / 2)
collectReadBytesHeld(() => processBudget.held)

// one per /lines request, released when its response closes (sent, failed or abandoned)
export const pageBudget = (res: Response): PageBudget => {
  const page = processBudget.page(() => { if (!res.headersSent) res.setHeader('Retry-After', '10') })
  res.once('close', page.release)
  return page
}

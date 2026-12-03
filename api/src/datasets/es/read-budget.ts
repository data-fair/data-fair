import os from 'node:os'
import type { Response } from 'express'
import config from '#config'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { collectReadBytes, countReadBytesRefused } from './metrics.ts'

// Bytes budget of the process: the ES bytes read by the chunked reads of the /lines pages in progress,
// counted in one per-process counter and released when the response closes. A page is refused when the
// budget is already reached (admit, before its first chunk) or when one of its chunks crosses it (add):
// 503, never a wait. A page whose own bytes pass its cap is refused with a 400 (a retry would fail the
// same way). The refusals carry `readBudget: true`: they are not ES errors and never go through manageESError.
//
// An xlsx/ods page ('sheet') builds its whole workbook in memory, about SHEET_WEIGHT times its ES bytes. Only
// one workbook is built at a time in a process (results2sheet worker, maxThreads 1): a sheet page waiting
// for the worker holds only its raw bytes, counted once in the budget, and the workbook being built lives
// in the memory the budget leaves free. So a sheet page has its own cap, sheetMaxPage, sized for one workbook.

// measured: a 250 MB xlsx page took the process to about 4.6 GB (benchmark/INVESTIGATIONS.md §18)
export const SHEET_WEIGHT = 18

export type PageKind = 'lines' | 'sheet'

export interface PageBudget {
  admit (kind?: PageKind): void
  add (bytes: number): void
  release (): void
}

// the 503 is exposed: lib-express would hide the message of a 5xx in production
const refusal = (status: number, message: string) => Object.assign(httpError(status, message, { expose: status === 503 }), { readBudget: true })

const tooLarge = {
  lines: 'The search response is too large, request fewer lines or fewer columns.',
  sheet: 'The search response is too large for this format, request fewer lines or fewer columns, or use the csv format.'
}

export class ReadBudget {
  held = 0
  readonly limit: number
  readonly maxPage: number
  readonly sheetMaxPage: number
  // peaks since the last take (the metrics scrape)
  private peakHeld = 0
  private peakPage: Record<PageKind, number> = { lines: 0, sheet: 0 }

  readonly blocking: boolean

  // not blocking: the budget and the lines cap count their refusals (enforced="false") without refusing;
  // the refused page leaves the budget as it would once refused, so the counts follow the blocking behavior.
  // The sheet cap always refuses: past it, the workbook risks the process.
  constructor (limit: number, maxPage = Infinity, sheetMaxPage = maxPage, blocking = true) {
    this.limit = limit
    this.maxPage = maxPage
    this.sheetMaxPage = sheetMaxPage
    this.blocking = blocking
  }

  // each read resets its peak: one per metric, so no order between the two collects
  takeHeldPeak (): number {
    const peak = this.peakHeld
    this.peakHeld = this.held
    return peak
  }

  takePagePeaks (): Record<PageKind, number> {
    const peaks = this.peakPage
    this.peakPage = { lines: 0, sheet: 0 }
    return peaks
  }

  // onBudgetRefused runs just before a 503 is thrown (the route sets Retry-After)
  page (onBudgetRefused = () => {}): PageBudget {
    let pageBytes = 0
    let kind: PageKind = 'lines'
    let released = false
    const release = () => {
      if (released) return
      released = true
      this.held -= pageBytes
    }
    // the refusal to throw, or undefined when not blocking: counted, and the page leaves the budget
    const refuse = (reason: 'budget' | 'page', err: () => Error): Error | undefined => {
      const enforced = this.blocking || (reason === 'page' && kind === 'sheet')
      countReadBytesRefused(reason, enforced)
      if (enforced) return err()
      release()
    }
    const budgetError = () => {
      onBudgetRefused()
      return refusal(503, 'Too many large pages are being read, retry later.')
    }
    return {
      admit: (k = 'lines') => {
        kind = k
        if (this.held >= this.limit) {
          const err = refuse('budget', budgetError)
          if (err) throw err
        }
      },
      add: (bytes) => {
        if (released) return
        pageBytes += bytes
        this.held += bytes
        if (this.held > this.peakHeld) this.peakHeld = this.held
        if (pageBytes > this.peakPage[kind]) this.peakPage[kind] = pageBytes
        let err: Error | undefined
        if (pageBytes > (kind === 'sheet' ? this.sheetMaxPage : this.maxPage)) err = refuse('page', () => refusal(400, tooLarge[kind]))
        else if (this.held > this.limit) err = refuse('budget', budgetError)
        if (err) throw err
      },
      release
    }
  }
}

// one workbook at a time, in the half of the memory outside the default budget; not tied to READ_BYTES_*
export const sheetMaxPage = (memory: number) => Math.floor(memory / 2 / SHEET_WEIGHT)

// unconstrained, constrainedMemory() returns 0 or a huge number depending on the platform: the host's memory caps it
const memory = Math.min(process.constrainedMemory() || os.totalmem(), os.totalmem())
const limit = config.readBytesBudget ?? 0.5 * memory
const processBudget = new ReadBudget(limit, config.readBytesMaxPage ?? limit / 2, sheetMaxPage(memory), config.readBytesBlocking)
collectReadBytes(processBudget)

// one per /lines request, released when its response closes (sent, failed or abandoned)
export const pageBudget = (res: Response): PageBudget => {
  const page = processBudget.page(() => { if (!res.headersSent) res.setHeader('Retry-After', '10') })
  res.once('close', page.release)
  return page
}

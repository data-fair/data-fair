import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { register } from 'prom-client'

// read-budget.ts imports `#config` (validated at import) for the process instance: point node-config at
// the real api/config dir before the dynamic import (same pattern as lines-stream-parity.unit.spec.ts)
process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')
const { ReadBudget, sheetMaxPage, SHEET_WEIGHT } = await import('../../../api/src/datasets/es/read-budget.ts')

const refused = async (reason: string, enforced = 'true') => {
  const metric = await register.getSingleMetric('df_read_bytes_refused_total')!.get()
  return metric.values.find((v: any) => v.labels.reason === reason && v.labels.enforced === enforced)?.value ?? 0
}

test.describe('bytes budget of the process', () => {
  test('a page crossing the budget is refused with a 503, its bytes held until released', async () => {
    const budget = new ReadBudget(100)
    const a = budget.page()
    const b = budget.page()
    const c = budget.page()
    a.admit(); a.add(40)
    b.admit(); b.add(40)
    c.admit()
    const before = await refused('budget')
    // exposed: lib-express hides the message of an unexposed 5xx in production
    assert.throws(() => c.add(40), (err: any) => err.status === 503 && err.readBudget === true && err.expose === true)
    assert.equal(await refused('budget') - before, 1)
    assert.equal(budget.held, 120)
    c.release()
    assert.equal(budget.held, 80)
    c.release()
    assert.equal(budget.held, 80)
    a.release(); b.release()
    assert.equal(budget.held, 0)
  })

  test('admit refuses a page when the budget is already reached', async () => {
    const budget = new ReadBudget(100)
    const a = budget.page()
    a.admit(); a.add(100)
    const before = await refused('budget')
    assert.throws(() => budget.page().admit(), (err: any) => err.status === 503 && err.readBudget === true)
    assert.equal(await refused('budget') - before, 1)
    a.release()
    assert.equal(budget.held, 0)
    budget.page().admit()
  })

  test('a page passing its own cap is refused with a 400, before the budget', async () => {
    const budget = new ReadBudget(100, 30)
    const a = budget.page()
    a.admit(); a.add(20)
    const before = await refused('page')
    assert.throws(() => a.add(20), (err: any) => err.status === 400 && err.readBudget === true &&
      err.message === 'The search response is too large, request fewer lines or fewer columns.')
    assert.equal(await refused('page') - before, 1)
    assert.ok(budget.held < 100)
    a.release()
    assert.equal(budget.held, 0)
  })

  test('the refusal hook runs before a 503 only', () => {
    const budget = new ReadBudget(100, 60)
    let calls = 0
    const onBudgetRefused = () => { calls++ }
    const a = budget.page(onBudgetRefused)
    assert.throws(() => a.add(70), (err: any) => err.status === 400)
    assert.equal(calls, 0)
    a.release()
    const b = budget.page(onBudgetRefused)
    const c = budget.page(onBudgetRefused)
    b.add(50); c.add(50)
    assert.throws(() => c.add(10), (err: any) => err.status === 503)
    assert.equal(calls, 1)
    assert.throws(() => budget.page(onBudgetRefused).admit(), (err: any) => err.status === 503)
    assert.equal(calls, 2)
    b.release(); c.release()
    assert.equal(budget.held, 0)
  })

  test('a sheet page holds its raw bytes in the budget and has its own cap, pointing to csv', () => {
    const budget = new ReadBudget(1000, 400, 30)
    const sheet = budget.page()
    sheet.admit('sheet')
    sheet.add(20)
    // one workbook is built at a time: a sheet page waiting for the worker holds only its raw bytes
    assert.equal(budget.held, 20)
    const before = budget.held
    assert.throws(() => sheet.add(20), (err: any) => err.status === 400 && err.readBudget === true &&
      err.message === 'The search response is too large for this format, request fewer lines or fewer columns, or use the csv format.')
    assert.ok(budget.held >= before)
    sheet.release()
    assert.equal(budget.held, 0)
  })

  test('a json page is not held to the sheet cap', () => {
    const budget = new ReadBudget(1000, 400, 30)
    const json = budget.page()
    json.admit()
    json.add(300)
    json.release()
    assert.equal(budget.held, 0)
  })

  test('the peaks give the most held and the largest page of each kind since the last take, then reset', () => {
    const budget = new ReadBudget(1000, 400, 300)
    const a = budget.page(); a.admit(); a.add(100)
    const b = budget.page(); b.admit('sheet'); b.add(250)
    b.release()
    assert.equal(budget.takeHeldPeak(), 350)
    assert.deepEqual(budget.takePagePeaks(), { lines: 100, sheet: 250 })
    // after the reset: the bytes still held, and no page yet
    assert.equal(budget.takeHeldPeak(), 100)
    assert.deepEqual(budget.takePagePeaks(), { lines: 0, sheet: 0 })
    a.add(50)
    assert.equal(budget.takeHeldPeak(), 150)
    assert.deepEqual(budget.takePagePeaks(), { lines: 150, sheet: 0 })
    a.release()
  })

  test('df_read_bytes_held reads the process budget, with the peaks since the last scrape', async () => {
    const metric = await register.getSingleMetric('df_read_bytes_held')!.get()
    assert.equal(metric.values[0].value, 0)
    const peak = await register.getSingleMetric('df_read_bytes_held_peak')!.get()
    assert.equal(peak.values[0].value, 0)
    const page = await register.getSingleMetric('df_read_bytes_page_peak')!.get()
    assert.deepEqual(page.values.map((v: any) => v.labels.kind).sort(), ['lines', 'sheet'])
  })

  test('not blocking, a page over the budget or its cap is counted as refused, released, and served', async () => {
    const budget = new ReadBudget(100, 60, Infinity, false)
    let hooks = 0
    const a = budget.page(() => { hooks++ })
    const b = budget.page(() => { hooks++ })
    const c = budget.page(() => { hooks++ })
    const beforeBudget = await refused('budget', 'false')
    const beforePage = await refused('page', 'false')
    a.admit(); a.add(50)
    b.admit(); b.add(40)
    // crosses the budget: no throw, counted, and its bytes leave the budget as a refused page's would
    c.admit(); c.add(30)
    assert.equal(budget.held, 90)
    c.add(30)
    assert.equal(budget.held, 90)
    // passes its own cap
    a.add(20)
    assert.equal(budget.held, 40)
    // the budget is free again: a new page is admitted
    const d = budget.page(); d.admit(); d.add(10)
    assert.equal(budget.held, 50)
    assert.equal(await refused('budget', 'false') - beforeBudget, 1)
    assert.equal(await refused('page', 'false') - beforePage, 1)
    assert.equal(hooks, 0)
    a.release(); b.release(); c.release(); d.release()
    assert.equal(budget.held, 0)
  })

  test('not blocking, a page refused at admission is counted and never held', async () => {
    const budget = new ReadBudget(100, Infinity, Infinity, false)
    const a = budget.page(); a.admit(); a.add(100)
    const before = await refused('budget', 'false')
    const b = budget.page()
    b.admit(); b.add(50)
    assert.equal(budget.held, 100)
    assert.equal(await refused('budget', 'false') - before, 1)
    a.release(); b.release()
    assert.equal(budget.held, 0)
  })

  test('not blocking, the sheet cap still refuses: past it a workbook risks the process', () => {
    const budget = new ReadBudget(1000, 400, 30, false)
    const sheet = budget.page()
    sheet.admit('sheet')
    assert.throws(() => sheet.add(40), (err: any) => err.status === 400)
    sheet.release()
  })

  test('the sheet cap of the process leaves room for one workbook in the half of memory outside the budget', () => {
    assert.equal(sheetMaxPage(3.5 * 1024 ** 3), Math.floor(3.5 * 1024 ** 3 / 2 / SHEET_WEIGHT))
  })
})

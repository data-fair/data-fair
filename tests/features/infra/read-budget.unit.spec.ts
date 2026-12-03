import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { register } from 'prom-client'

// read-budget.ts imports `#config` (validated at import) for the process instance: point node-config at
// the real api/config dir before the dynamic import (same pattern as lines-stream-parity.unit.spec.ts)
process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')
const { ReadBudget } = await import('../../../api/src/datasets/es/read-budget.ts')

const refused = async (reason: string) => {
  const metric = await register.getSingleMetric('df_read_bytes_refused_total')!.get()
  return metric.values.find((v: any) => v.labels.reason === reason)?.value ?? 0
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

  test('a sheet page holds its bytes times its weight, in the budget and against its own cap', () => {
    const budget = new ReadBudget(1000, 400)
    const sheet = budget.page()
    sheet.admit(18)
    sheet.add(20)
    assert.equal(budget.held, 360)
    // 40 bytes of ES response weigh 720 > 400: refused, and pointed to csv
    assert.throws(() => sheet.add(20), (err: any) => err.status === 400 && err.readBudget === true &&
      err.message === 'The search response is too large for this format, request fewer lines or fewer columns, or use the csv format.')
    sheet.release()
    assert.equal(budget.held, 0)
  })

  test('a weighted sheet page fills the budget for the other pages', () => {
    const budget = new ReadBudget(1000)
    const sheet = budget.page()
    sheet.admit(18)
    sheet.add(50)
    const json = budget.page()
    json.admit()
    assert.throws(() => json.add(200), (err: any) => err.status === 503)
    sheet.release(); json.release()
    assert.equal(budget.held, 0)
  })

  test('df_read_bytes_held reads the process budget', async () => {
    const metric = await register.getSingleMetric('df_read_bytes_held')!.get()
    assert.equal(metric.values[0].value, 0)
  })
})

import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { register } from 'prom-client'
import { countEsError, esErrorStatusLabel, observeLinesChunks } from '../../../api/src/datasets/es/metrics.ts'

const counterValue = async (status: string) => {
  const metric = await register.getSingleMetric('df_es_errors_total')!.get()
  return metric.values.find((v: any) => v.labels.status === status)?.value ?? 0
}

test.describe('ES metrics', () => {
  test('esErrorStatusLabel keeps the alerting statuses and groups the others', () => {
    for (const s of [400, 429, 499, 503, 504]) assert.equal(esErrorStatusLabel(s), String(s))
    for (const s of [500, 502, 404]) assert.equal(esErrorStatusLabel(s), 'other')
  })

  test('countEsError increments df_es_errors_total by status label', async () => {
    const before = await counterValue('504')
    countEsError(504)
    countEsError(504)
    assert.equal(await counterValue('504') - before, 2)
  })

  test('observeLinesChunks feeds df_lines_chunks', async () => {
    observeLinesChunks(3)
    const metric = await register.getSingleMetric('df_lines_chunks')!.get()
    assert.ok(metric.values.some((v: any) => v.metricName === 'df_lines_chunks_count' && v.value >= 1))
  })
})

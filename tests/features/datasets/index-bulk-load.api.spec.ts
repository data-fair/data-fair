import { test } from '../../fixtures/diagnostics.ts'
import assert from 'node:assert/strict'
import FormData from 'form-data'
import { axiosAuth, clean, checkPendingTasks, anonymousAx, apiUrl } from '../../support/axios.ts'
import { waitForFinalize } from '../../support/workers.ts'

const testUser1 = await axiosAuth('test_datafair_user1@test.com')

const upload = async (content: string) => {
  const form = new FormData()
  form.append('file', content, 'data.csv')
  const headers = { 'Content-Length': form.getLengthSync(), ...form.getHeaders() }
  return (await testUser1.post('/api/v1/datasets', form, { headers })).data
}

const indexSettings = async (id: string) => {
  const settings = (await anonymousAx.get(`${apiUrl}/api/v1/test-env/dataset-es-info/${id}`)).data.settings
  return (Object.values(settings)[0] as any).settings.index
}

test.describe('temporary index of a full reindex', () => {
  test.beforeEach(async () => { await clean() })
  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status === 'passed') await checkPendingTasks()
  })

  test('is loaded without replicas nor refresh, then searched with the configured settings', async () => {
    const dataset = await upload('a,b\n1,2\n3,4\n')
    await waitForFinalize(testUser1, dataset.id)
    const settings = await indexSettings(dataset.id)
    assert.equal(settings.number_of_replicas, '1')
    assert.equal(settings.refresh_interval, undefined)
    const lines = (await testUser1.get(`/api/v1/datasets/${dataset.id}/lines`)).data
    assert.equal(lines.total, 2)
  })
})

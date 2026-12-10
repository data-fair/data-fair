import { strict as assert } from 'node:assert'
import { test, expect } from '../../fixtures/login.ts'
import { axiosAuth, clean } from '../../support/axios.ts'
import { waitForFinalize } from '../../support/workers.ts'

// The large CSV export (more lines than one page) reads format=compact-json pages of /lines and writes
// them as CSV in the browser: the file must equal the server's own CSV pages, with one BOM and one header.
test.describe('dataset large csv export', () => {
  let datasetId: string
  const select = ['label', 'num', 'flag']
  const pageSize = 100

  test.beforeAll(async () => {
    await clean()
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const dataset = (await ax.post('/api/v1/datasets/large-csv-export', {
      isRest: true,
      title: 'large-csv-export',
      schema: [
        { key: 'label', type: 'string', 'x-originalName': 'Label' },
        { key: 'num', type: 'number' },
        { key: 'flag', type: 'boolean' }
      ]
    })).data
    datasetId = dataset.id
    const lines = []
    for (let i = 0; i < 250; i++) {
      const line: Record<string, any> = { label: `line ${i}, "quoted"${i % 7 === 0 ? '\nsecond row' : ''}`, num: i / 4 }
      if (i % 3) line.flag = i % 2 === 0
      lines.push(line)
    }
    await ax.post(`/api/v1/datasets/${datasetId}/_bulk_lines`, lines)
    await waitForFinalize(ax, datasetId)
  })

  test('the large csv export equals the csv pages, one BOM at the start', async ({ page, goToWithAuth }) => {
    const ax = await axiosAuth('test_datafair_user1@test.com')
    const csvPages: string[] = []
    let url: string | undefined = `/api/v1/datasets/${datasetId}/lines?size=${pageSize}&page=1&format=csv&sep=%3B&select=${select.join(',')}`
    while (url) {
      const res: any = await ax.get(url, { responseType: 'text' })
      csvPages.push(res.data)
      const next = /<([^>]+)>;\s*rel="?next"?/.exec(res.headers.link ?? '')?.[1]
      if (next) {
        const nextUrl = new URL(next)
        nextUrl.searchParams.set('header', 'false')
        url = nextUrl.href
      } else url = undefined
    }
    assert.equal(csvPages.length, 3)
    const expected = '\uFEFF' + csvPages.map(p => p.replace(/^\uFEFF/, '')).join('')

    await goToWithAuth(`/data-fair/embed/dataset/${datasetId}/download?page-size=${pageSize}`, 'test_datafair_user1')
    await page.getByText('Télécharger au format CSV').click()
    await page.locator('.v-select .v-field').click()
    await page.getByRole('option', { name: ';' }).click()
    const downloadPromise = page.waitForEvent('download', { timeout: 30000 })
    await page.getByRole('button', { name: 'Valider' }).click()
    const download = await downloadPromise
    const stream = await download.createReadStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    const downloaded = new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.concat(chunks))
    expect(downloaded.split('\n').length).toBeGreaterThan(250)
    assert.equal(downloaded, expected)
  })
})

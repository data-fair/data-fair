import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { appendDatasetFileParams, datasetFileParamsBody, datasetRestParamsBody, newDatasetFileParams, newDatasetRestParams } from '../../../ui/src/utils/dataset-params.ts'

const fields = (params: ReturnType<typeof newDatasetFileParams>) => {
  const formData = new FormData()
  appendDatasetFileParams(formData, params)
  return [...formData.keys()]
}

test.describe('dataset file params', () => {
  test('send only the options that apply to the file', () => {
    const params = { ...newDatasetFileParams(), encoding: 'ISO-8859-1', normalizeOptions: { spreadsheetHeaderLine: 2 } }
    assert.deepEqual(fields(params), [])
    assert.deepEqual(fields({ ...params, file: new File(['a'], 'data.csv') }), ['dataset', 'dataset_encoding'])
    assert.deepEqual(fields({ ...params, file: new File(['a'], 'data.xlsx'), attachments: new File(['a'], 'files.zip') }), ['dataset', 'attachments', 'dataset_normalizeOptions'])
  })

  test('ask for attachments as images only with attachments', () => {
    const params = { ...newDatasetFileParams(), attachmentsAsImage: true, escapeKeyAlgorithm: 'compat-ods' }
    assert.deepEqual(datasetFileParamsBody(params), { analysis: { escapeKeyAlgorithm: 'compat-ods' } })
    assert.deepEqual(datasetFileParamsBody({ ...params, attachments: new File(['a'], 'files.zip') }).attachmentsAsImage, true)
  })
})

test.describe('dataset rest params', () => {
  test('add the attachments column when attachments are accepted', () => {
    assert.deepEqual(datasetRestParamsBody({ ...newDatasetRestParams(), history: true, attachmentsAsImage: true }, 'Attachment'), {
      rest: { history: true, lineOwnership: false },
      schema: []
    })
    const body = datasetRestParamsBody({ ...newDatasetRestParams(), attachments: true, attachmentsAsImage: true }, 'Attachment')
    assert.equal(body.attachmentsAsImage, true)
    assert.deepEqual(body.schema, [{ key: 'attachmentPath', type: 'string', title: 'Attachment', 'x-refersTo': 'http://schema.org/DigitalDocument' }])
  })
})

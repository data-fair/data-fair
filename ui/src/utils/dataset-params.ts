import { isTextFileName, isSpreadsheetFileName } from './dataset.ts'

// what a person chooses when loading data from a file (dataset-file-params.vue)
export type DatasetFileParams = {
  file: File | null
  attachments: File | null
  attachmentsAsImage: boolean
  encoding: string | null
  normalizeOptions: Record<string, any>
  escapeKeyAlgorithm: string | null
}

export const newDatasetFileParams = (): DatasetFileParams => ({ file: null, attachments: null, attachmentsAsImage: false, encoding: null, normalizeOptions: {}, escapeKeyAlgorithm: null })

/** The multipart fields of a file upload: the files and the per-file options read by the API's upload utils. */
export const appendDatasetFileParams = (formData: FormData, params: DatasetFileParams) => {
  if (!params.file) return
  formData.append('dataset', params.file)
  if (params.attachments) formData.append('attachments', params.attachments)
  if (params.encoding && isTextFileName(params.file.name)) formData.append('dataset_encoding', params.encoding)
  if (Object.keys(params.normalizeOptions).length && isSpreadsheetFileName(params.file.name)) {
    formData.append('dataset_normalizeOptions', JSON.stringify(params.normalizeOptions))
  }
}

/** The body keys of a first load from a file, at creation and at a change of type. */
export const datasetFileParamsBody = (params: DatasetFileParams) => {
  const body: Record<string, any> = {}
  if (params.attachments && params.attachmentsAsImage) body.attachmentsAsImage = true
  if (params.escapeKeyAlgorithm) body.analysis = { escapeKeyAlgorithm: params.escapeKeyAlgorithm }
  return body
}

// what a person chooses for an editable dataset (dataset-rest-params.vue)
export type DatasetRestParams = {
  history: boolean
  lineOwnership: boolean
  attachments: boolean
  attachmentsAsImage: boolean
}

export const newDatasetRestParams = (): DatasetRestParams => ({ history: false, lineOwnership: false, attachments: false, attachmentsAsImage: false })

/** The body keys of an editable dataset, at creation and at a change of type; `attachmentTitle` titles the attachments column. */
export const datasetRestParamsBody = (params: DatasetRestParams, attachmentTitle: string) => {
  const body: Record<string, any> = {
    rest: { history: params.history, lineOwnership: params.lineOwnership },
    schema: [] as any[]
  }
  if (params.attachments) {
    body.schema.push({ key: 'attachmentPath', type: 'string', title: attachmentTitle, 'x-refersTo': 'http://schema.org/DigitalDocument' })
    if (params.attachmentsAsImage) body.attachmentsAsImage = true
  }
  return body
}

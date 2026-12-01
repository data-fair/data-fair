// Deprecated: the page tools give way to the MCP tools of the API (data-fair's MCP server) and will be removed.
// The API renders its agent text with its own copy of these formatters (api/src/datasets/utils/agent-text-formatters.ts).
export * from './_utils.js'
export * as searchData from './search-data.js'
export * as aggregateData from './aggregate-data.js'
export * as calculateMetric from './calculate-metric.js'
export * as getFieldValues from './get-field-values.js'
export * as getDatasetSchema from './get-dataset-schema.js'
export * as listDatasets from './list-datasets.js'
export * as describeDataset from './describe-dataset.js'
export * as geocodeAddress from './geocode-address.js'
export * as datasetDataSkill from './dataset-data-skill.js'

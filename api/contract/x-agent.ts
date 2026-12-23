/**
 * The x-agent annotations that turn this API's OpenAPI document into agent tools through
 * `@data-fair/openapi-mcp` (vocabulary: docs/x-agent.md in that project). Mostly text: the
 * only code it runs is `agentSecurity()`, which reads the configured scope vocabulary to narrow
 * some tools to a tier. Each operation references its constant in one line; the
 * per-dataset operations are annotated once in dataset-api-docs.ts and so appear identically
 * on the root document and on every dataset's own document.
 *
 * The agent-facing surface these produce is pinned by tests/fixtures/agent-surface.json.
 *
 * `openWorldHint: false` marks the tools whose results only hold what the account's members wrote
 * (permissions, deletion acknowledgements): the agents service does not scan them as outside content
 * nor count them as exposure for its approval reviewer. Dataset metadata, data and files stay open:
 * they can come from uploaded files, remote sources or harvested catalogs. So do the form_* tools:
 * the application configuration form shares its group with the line forms, whose lines are data.
 */
import type { AgentRoot, AgentOperation, AgentOperationAnnotation, AgentProperty, AgentParamOverride, JsonSchema } from '@data-fair/openapi-mcp'
import { agentSecurity } from './scopes-security.ts'

export const filtersDescription = 'Column filters { "<column key><suffix>": "<value as a string>" }, e.g. { "ville_eq": "Paris", "age_lte": "30", "nom_search": "Jean" }. Suffixes: _eq _neq _in _nin (comma-separated) _gt _gte _lt _lte _starts _exists _nexists _search (words, the default for text) _contains (when enabled). A rejected suffix answers a 400 listing the column\'s. Never prefix with _c_.'

const datasetId: AgentParamOverride = { name: 'datasetId', description: 'The "id" of a datafair_list_account_datasets result, not its title or slug.' }
/** The account's resources on given portals: the back-office answer to "what does this portal publish", whatever site the call is made on. */
const publicationSitesFilter = (resources: string): AgentParamOverride => ({ description: `Keep only the ${resources} published on these portals: their keys from datafair_list_publication_sites, e.g. ["data-fair-portals:abc123"].` })

/** Geo and temporal filters, shared by every query operation. */
const queryParams: Record<string, AgentParamOverride> = {
  bbox: { description: 'Bounding box "lonMin,latMin,lonMax,latMax" (lon before lat), e.g. "-2.5,43,3,47". Geolocalized datasets only.' },
  geo_distance: { name: 'geoDistance', description: 'Proximity filter "lon,lat,distance" (lon first), e.g. "2.35,48.85,10km"; distance "0" = point-in-polygon. Geolocalized datasets only.' },
  date_match: { name: 'dateMatch', description: 'Date "YYYY-MM-DD" (single day) or "YYYY-MM-DD,YYYY-MM-DD" (range), e.g. "2023-11-21". Temporal datasets only.' },
  xyz: { exclude: true },
  qs: { exclude: true },
  q_mode: { exclude: true },
  q_ignored: { exclude: true },
  q_fields: { exclude: true },
  // a cache timestamp (see the dataset API doc): agents gain nothing from it, and a wrong value is a 400
  finalizedAt: { exclude: true },
  filters: { description: filtersDescription }
}

/** `q` where it keeps its name: aggregate_data and calculate_metric (the API's text is a syntax guide for people) */
const qFilter: AgentParamOverride = { description: 'Full-text search across all columns, restricting the rows. Prefer filters for structured criteria.' }

/** The row selection search_data and export_data share. */
const linesSelection: Record<string, AgentParamOverride> = {
  id: datasetId,
  q: { name: 'query', description: 'Full-text search across all columns. Prefer filters for structured criteria.' },
  page: { exclude: true },
  highlight: { exclude: true },
  thumbnail: { exclude: true },
  sampling: { exclude: true },
  html: { exclude: true },
  count: { exclude: true },
  hint: { exclude: true },
  collapse: { exclude: true },
  arrays: { exclude: true },
  truncate: { exclude: true },
  agent_text: { exclude: true },
  sort: { description: 'Array of column keys to sort by, one per element. Prefix a key with - for descending.' },
  select: { description: 'Column keys to include in the response, as an array. Use column keys from datafair_describe_dataset. If omitted, all columns are returned.' },
  ...queryParams
}

/** The root block of a single dataset's document: no cross-dataset workflow. */
export const datasetRoot: AgentRoot = {}

export const root: AgentRoot = {
  skills: [{
    name: 'workflow',
    // Served by both mcp servers (no tools: it is not bound to one listing): the body names only the tools both have.
    description: 'How to explore datasets: find them, read their schema, then search rows, aggregate or compute metrics. Read it before querying data.',
    // the body is agent-skills/workflow.md, served next to this document
    href: 'agents/skills/workflow.md'
  }, {
    name: 'applications',
    // offered while one of its tools is: an applications token at any tier. The form_* tools are left out: a
    // token granted only another form of the platform would be offered this skill
    description: 'How to build an application or a dashboard from the account\'s datasets: choose a base application, create the application, fill its configuration form, check the render, then permissions and publication; how a dashboard composes sub-applications with a territory filter. Read it before creating or configuring an application, and when a person asks for a chart, a map or key figures to show or share: those are applications. The form mechanics are in the form skill.',
    href: 'agents/skills/applications.md',
    tools: [
      'list_base_applications', 'create_application', 'describe_application', 'update_application', 'preview_application',
      'get_application_permissions', 'set_application_permissions', 'publish_application'
    ]
  }]
}

/** On dataset.schema[].key in the dataset component. */
export const datasetSchemaKeyHint: AgentProperty = { hint: 'use this key in filters, select, sort and field params' }
/**
 * On the column flag, rendered beside each `x-calculated: true`: describing a dataset, an
 * assistant had listed `_geopoint` among its columns, the flag alone saying nothing to it.
 */
export const datasetSchemaCalculatedHint: AgentProperty = { hint: 'computed by the platform, not part of the data: usable in queries, never presented as a column of the dataset' }

/**
 * PATCH /datasets/{id} body fields per tier: content (write) and exposure (manage — portals,
 * remote catalog publications, read API key, master-data exposure, and partOf, which replaces the
 * resource's permissions with its parent's). A test checks that every
 * field of the body is in exactly one list, so a field added to the API is placed deliberately.
 */
export const datasetPatchFields = {
  write: ['slug', 'title', 'summary', 'description', 'image', 'spatial', 'temporal', 'keywords', 'searchTerms', 'frequency', 'creator', 'modified', 'attachments', 'primaryKey', 'schema', 'projection', 'conformsTo', 'license', 'origin', 'constraints', 'extensions', 'requestedPublicationSites', 'attachmentsAsImage', 'virtual', 'rest', 'topics', 'relatedDatasets', 'thumbnails', 'extras', 'customMetadata', 'analysis', 'nonBlockingValidation'],
  manage: ['publications', 'publicationSites', 'readApiKey', 'masterData', 'partOf']
}

/**
 * PATCH /applications/{id} body fields per tier, checked like datasetPatchFields. form: offered by no view,
 * the configuration is written through the form datafair_application_config, which validates it against the
 * base application's schema and reads it back (a whole-value PATCH of a configuration the agent could not read
 * would undo it).
 */
export const applicationPatchFields = {
  write: ['slug', 'title', 'summary', 'description', 'image', 'url', 'urlDraft', 'requestedPublicationSites', 'topics', 'extras', 'preferLargeDisplay', 'attachments'],
  manage: ['publications', 'publicationSites', 'partOf'],
  form: ['configuration']
}

const applicationIdDescription = 'The "id" of a datafair_list_account_applications result.'
const applicationId: AgentParamOverride = { name: 'applicationId', description: applicationIdDescription }
/** the form's path parameter keeps the API's name (the editor bridge does not rename it), with this description */
export const applicationFormId: AgentParamOverride = { description: `${applicationIdDescription} The application whose configuration the form edits.` }
const configForm = 'the form "datafair_application_config" (form_* tools)'

/**
 * Checked labels (openapi-mcp docs/x-agent.md, "Checked labels"): a write naming its target by id also
 * carries the target's title, checked before the call. A person approving the call, or the agents
 * service's automatic reviewer, then reads which dataset or application it changes instead of an opaque
 * id. Every higher scope tier covers the read tier, so a token that may write may read the title.
 */
const labelDescription = (resource: string) => `The ${resource}'s current title, checked before the call (refused if it differs): it tells whoever reads the call what it acts on.`
const applicationLabels = { applicationId: { name: 'applicationTitle', operation: 'getApplication', field: '/title', description: labelDescription('application') } }
const datasetLabels = { datasetId: { name: 'datasetTitle', operation: 'readDescription', field: '/title', description: labelDescription('dataset') } }

/**
 * A per-dataset operation's annotation as the root document mounts it, under /datasets/{id}: every view
 * that writes gets the dataset's checked title. Only there: a dataset's own document has no id input.
 */
export const withDatasetLabels = (annotation: AgentOperationAnnotation | undefined, method: string): AgentOperationAnnotation | undefined => {
  if (!annotation || method === 'get' || method === 'head') return annotation
  const label = (view: AgentOperation): AgentOperation =>
    view.annotations?.readOnlyHint === true || view.editor !== undefined || view.params?.id?.name !== 'datasetId' ? view : { ...view, labels: { ...datasetLabels, ...view.labels } }
  return Array.isArray(annotation) ? annotation.map(label) : label(annotation)
}

/** The same for a per-application operation mounted under /applications/{id}: its writes get the application's checked title. */
export const withApplicationLabels = (annotation: AgentOperationAnnotation | undefined, method: string): AgentOperationAnnotation | undefined => {
  if (!annotation || method === 'get' || method === 'head') return annotation
  const label = (view: AgentOperation): AgentOperation =>
    view.annotations?.readOnlyHint === true || view.editor !== undefined || view.params?.id?.name !== 'applicationId' ? view : { ...view, labels: { ...applicationLabels, ...view.labels } }
  return Array.isArray(annotation) ? annotation.map(label) : label(annotation)
}

/**
 * Line edition (docs/architecture/agent-integration.md, "Line edition"): which tool writes the lines of
 * a dataset is said by datafair_describe_dataset, from its schema. The forms suggest the accepted
 * values of a column filled from a request (master-data); bulk_lines, plain JSON, is the default.
 */
const lineIdDescription = 'The line ID: the _id field of the rows returned by datafair_search_data.'
const lineId: AgentParamOverride = { description: lineIdDescription }
/** the forms' path parameter keeps the API's name (the editor bridge does not rename it), with this description */
const lineFormDatasetId: AgentParamOverride = { description: `${datasetId.description} The dataset whose line the form writes.` }
/** the form schema: the line's JSON Schema as the UI's line form asks for it, multi-valued columns as arrays, extension columns read-only */
const lineFormSchemaParams = { mimeType: 'application/schema+json', arrays: true, extension: true, platformFields: true }
const useFormsWhen = 'Use it when datafair_describe_dataset recommends the forms for the dataset (its "Writing lines" line); otherwise write lines with datafair_bulk_lines.'

/**
 * The column guide of datafair_bulk_lines, the one line tool without a form schema: it says only what
 * datafair_describe_dataset prints for an editable dataset, in its words.
 */
const lineColumnsGuide = 'Read the columns first with datafair_describe_dataset: its schema table gives each column\'s key and type, and its Notes the rules a line must meet. `required`: the value is mandatory. `pattern: <regular expression> (<what it means>)`: the value must match it. `multi-valued: array or values joined by "<separator>"`: send an array of values, or one string joining them with the separator. `labels (restricted): key=label, …`: only these keys are accepted; send the key, not the label. `refers to dataset <id>, key: <concept>`: the value is the key of a line of that reference dataset, its value in the column with that concept; find it with datafair_search_data on that dataset. Columns noted `read-only` are computed by the platform: never send them. Dates are "YYYY-MM-DD", date-times ISO 8601. Under the table, `Primary key:` names the columns the line ID is derived from, and each `Constraint:` a rule across lines or columns: a unique constraint refuses a duplicate with a 409, a dateCoherence constraint refuses an end date before the start date with a 400, and both errors name the rule.'

const lineIdGuide = 'The line ID (_id) is derived from the primary key when the dataset has one; otherwise a new line gets a generated one, returned in the answer, and an existing line is named by the _id field of the rows returned by datafair_search_data.'

/**
 * The body of datafair_bulk_lines on the platform document, whose line schema is a sample dataset's:
 * generic lines, their columns those datafair_describe_dataset gives for the target dataset.
 */
export const bulkLinesBody: JsonSchema = {
  type: 'array',
  description: 'The lines, each one its values by column key, with _action and _id.',
  items: {
    type: 'object',
    properties: {
      _action: {
        type: 'string',
        enum: ['create', 'update', 'createOrUpdate', 'patch', 'delete'],
        description: 'create: a new line (409 if its _id exists); update: replace a whole existing line; createOrUpdate (default): create the line, or replace it whole; patch: change only the given columns of an existing line (null clears a column); delete: delete the line.'
      },
      _id: { type: 'string', description: 'The line ID. Not needed to create a line, nor when the dataset has a primary key: it is then derived from the line\'s values.' }
    }
  }
}

const lineOperations = {
  readLine: {
    name: 'read_line',
    title: { fr: 'Lire une ligne', en: 'Read a line' },
    description: 'Read one line of an editable dataset by its line ID (the _id field of the rows returned by datafair_search_data).',
    params: { id: datasetId, lineId }
  },
  deleteLine: {
    name: 'delete_line',
    title: { fr: 'Supprimer une ligne', en: 'Delete a line' },
    description: 'Delete one line of an editable dataset by its line ID (the _id field of the rows returned by datafair_search_data). To delete several lines, use datafair_bulk_lines with _action delete.',
    params: { id: datasetId, lineId }
  },
  createLine: {
    name: 'create_line',
    title: { fr: 'Créer une ligne', en: 'Create a line' },
    // goes to the form skill's list of forms
    description: `Create one line of an editable dataset, with a form that suggests the accepted values of its columns filled from a reference (form_getFieldSuggestions). ${useFormsWhen} The form is emptied after each save, ready for the next line.`,
    params: { id: lineFormDatasetId },
    editor: { schemaOperation: 'readSchema', schemaParams: lineFormSchemaParams }
  },
  editLine: {
    name: 'edit_line',
    title: { fr: 'Modifier une ligne', en: 'Edit a line' },
    description: `Change one line of an editable dataset, by its line ID (the _id field of the rows returned by datafair_search_data), with a form loaded with the line. ${useFormsWhen}`,
    params: { id: lineFormDatasetId, lineId },
    // label: a change preview names the line the form edits
    editor: { schemaOperation: 'readSchema', schemaParams: lineFormSchemaParams, readOperation: 'readLine', label: { operation: 'readLine', field: '/_id' } }
  },
  bulkLines: {
    name: 'bulk_lines',
    title: { fr: 'Écrire des lignes', en: 'Write lines' },
    description: `The default way to write lines, one or many, in an editable dataset: each line of the body is an operation chosen by its _action (default createOrUpdate). ${lineIdGuide} ${lineColumnsGuide} The answer is per line: nbOk, nbCreated, nbModified, nbDeleted, nbErrors and errors[] (the first 50), one entry per refused line with its position in the list (line, from 0), its status and the error. A refused line is not written, the others are; the call answers 400 when no line was written. Send at most about 1 000 lines and 200 KB per call, and split a larger batch into several calls. To replace all the data with a whole file, use datafair_replace_dataset_file.`,
    // not destructive, though `_action: delete` deletes lines: marked so, every write (a creation too) would wait for
    // a person's approval where owners route destructive tools to one; datafair_delete_line is the destructive one
    params: {
      id: datasetId,
      drop: { exclude: true },
      async: { exclude: true },
      sep: { exclude: true },
      lock: { exclude: true }
    }
  }
} satisfies Record<string, AgentOperationAnnotation>

export const operations = {
  ...lineOperations,
  listPublicationSites: {
    name: 'list_publication_sites',
    title: { fr: 'Lister les sites de publication', en: 'List the publication sites' },
    description: 'List the portals and sites the active account publishes its datasets and applications on. Each entry is the publicationSite object catalogs_create_publication takes (copy its title, url and datasetUrlTemplate), and its key "<type>:<id>" is the one listed in the publicationSites of datafair_describe_dataset.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    params: {
      type: { description: 'The type of the active account (the account of sd_get_session): user or organization.' },
      id: { description: 'The id of the active account (the account of sd_get_session). For an organization, prefer "<id>:*": its sites and those of every department; "<id>" alone gives only the sites of no department, "<id>:<department>" those of one department.' }
    }
  },
  listDatasets: {
    name: 'list_account_datasets',
    title: { fr: 'Lister les jeux de données du compte', en: 'List the account\'s datasets' },
    description: 'List the datasets owned by the active account (its department included), with optional text search. Without q it lists all of them, page by page (count is the total): prefer that for an inventory, since a keyword can miss a dataset worded differently. Returns id, title, status, row count (absent while a dataset has no data yet), last update, and for an editable dataset its editPage: the page where its rows are added and corrected, to give to the person. Read the columns with datafair_describe_dataset.',
    params: {
      q: { description: 'French keywords for full-text search (simple terms, not sentences). Examples: "élus", "DPE", "entreprises"' },
      publicationSites: publicationSitesFilter('datasets'),
      size: { default: 10, maximum: 50 },
      page: { default: 1 },
      mine: { exclude: true },
      owner: { exclude: true },
      raw: { exclude: true },
      ids: { exclude: true },
      filename: { exclude: true },
      concepts: { exclude: true },
      topics: { exclude: true },
      'field-type': { exclude: true },
      'field-format': { exclude: true },
      file: { exclude: true },
      rest: { exclude: true },
      bbox: { exclude: true },
      queryable: { exclude: true },
      visibility: { exclude: true }
    },
    // isRest: the API sets editPage from it
    fixed: { mine: 'true', select: 'id,slug,title,summary,topics,count,status,updatedAt,page,isRest' },
    response: { rows: '/results', concise: ['id', 'slug', 'title', 'summary', 'count', 'status', 'updatedAt', 'page', 'editPage'], detailed: true }
  },
  listCatalogDatasets: {
    name: 'list_datasets',
    title: { fr: 'Lister les jeux de données', en: 'List datasets' },
    // served by the datasets server of data-fair/mcp only, which a portal calls: the platform server leaves it out
    description: 'List the datasets published on the portal you are called from, with optional text search. Returns id, title, row count, and last update.',
    params: {
      q: { description: 'French keywords for full-text search (simple terms, not sentences). Examples: "élus", "DPE", "entreprises"' },
      size: { default: 10, maximum: 50 },
      page: { default: 1 },
      files: { exclude: true },
      bbox: { exclude: true },
      queryable: { exclude: true }
    },
    fixed: { select: 'id,slug,title,summary,topics,count,updatedAt,page' },
    response: { rows: '/results', concise: ['id', 'slug', 'title', 'summary', 'count', 'updatedAt', 'page'], detailed: true }
  },
  readDescription: {
    name: 'describe_dataset',
    title: { fr: 'Décrire un jeu de données', en: 'Describe a dataset' },
    description: 'Get detailed metadata and column schema for a dataset: title, description, license, topics, row count, geo/temporal coverage and every column with its type, concept and enum values. Call datafair_search_data with size=3 afterwards to see sample rows.',
    params: { id: datasetId, agent_text: { exclude: true } },
    // the text the model reads is the API's agentText (status, geo and time, editing, the schema as a
    // table); the projected body stays the structuredContent of scripts
    fixed: { agent_text: 'true' },
    response: {
      concise: ['id', 'slug', 'title', 'summary', 'description', 'page', 'editPage', 'count', 'status', 'keywords', 'origin', 'license', 'topics', 'spatial', 'temporal', 'frequency', 'bbox', 'timePeriod', 'publicationSites', 'schema'],
      detailed: true,
      text: '/agentText'
    }
  },
  readLines: [
    {
      name: 'search_data',
      title: { fr: 'Rechercher des lignes de données', en: 'Search data rows' },
      description: 'Retrieve dataset rows matching filters and/or full-text search. Do NOT use it to compute statistics — use datafair_aggregate_data or datafair_calculate_metric. Paginate with the "after" value the result gives for its next page.',
      params: {
        ...linesSelection,
        after: { description: 'Deep pagination: the after value of the previous result\'s next page, given as is.' },
        size: { default: 12, maximum: 100 },
        format: { exclude: true }
      },
      // the text the model reads is the API's agentText (rows, filter query, table/map links); the
      // projected body stays the structuredContent of scripts. No hint=true: the performance advice
      // names parameters the tool lacks (count, agg_size); the correctness hints come without it
      fixed: { agent_text: 'true' },
      response: { rows: '/results', hints: '/meta/hints', text: '/agentText' }
    },
    {
      name: 'export_data',
      title: { fr: 'Exporter des lignes de données', en: 'Export data rows' },
      description: 'Export the dataset rows matching filters and/or full-text search to a CSV file, at most 10,000 rows, in the order of sort. Returns a link to the file, not its rows: use it to hand data to another tool or a script, and datafair_search_data to read rows yourself.',
      params: {
        ...linesSelection,
        after: { exclude: true },
        size: { default: 10000, maximum: 10000 }
      },
      fixed: { format: 'csv' },
      response: { file: true }
    }
  ],
  getValues: {
    name: 'get_field_values',
    title: { fr: 'Obtenir les valeurs distinctes', en: 'Get distinct values' },
    description: 'List distinct values of a column. Useful to discover values before filtering with _eq or _in.',
    params: {
      id: datasetId,
      field: { name: 'fieldKey', description: 'The column key (use keys from datafair_describe_dataset)' },
      q: { description: 'Optional text to filter values (prefix/substring match within this column)' },
      size: { default: 10, maximum: 1000 },
      ...queryParams
    }
  },
  getValuesAgg: {
    name: 'aggregate_data',
    title: { fr: 'Agréger des données', en: 'Aggregate data' },
    description: 'Aggregate dataset rows by 1-3 columns with an optional metric (avg, sum, min, max, value_count, cardinality). Defaults to counting rows per group. For a single global metric without grouping, use datafair_calculate_metric.',
    params: {
      id: datasetId,
      field: { name: 'groupByColumns', description: 'Columns to GROUP BY (like SQL GROUP BY), 1 to 3 keys from datafair_describe_dataset. NOT the column to compute the metric on.' },
      metric: { description: 'Metric computed ON EACH GROUP. Omit to count rows per group.' },
      metric_field: { name: 'metricColumn', description: 'The column to compute the metric on, for the average or sum of that column. Requires metric.' },
      q: qFilter,
      // Declared as an array (one size per nesting level); the vocabulary cannot target items, and
      // the server default of 20 is what agent-tools relies on too.
      agg_size: { exclude: true },
      sort: { description: 'Array with one sort key per aggregation level: "count"/"-count" (group size), "key"/"-key" (group value), "metric"/"-metric" (metric value). Example: ["-count"].' },
      interval: { exclude: true },
      html: { exclude: true },
      missing: { exclude: true },
      size: { exclude: true },
      select: { exclude: true },
      highlight: { exclude: true },
      thumbnail: { exclude: true },
      sampling: { exclude: true },
      hint: { exclude: true },
      ...queryParams
    },
    fixed: { size: '0', agent_text: 'true' },
    response: { rows: '/aggs', concise: ['value', 'total', 'metric'], hints: '/meta/hints', text: '/agentText' }
  },
  getMetricAgg: {
    name: 'calculate_metric',
    title: { fr: 'Calculer une métrique', en: 'Calculate a metric' },
    description: 'Calculate a single metric on a dataset column: avg, sum, min, max, stats, value_count, cardinality, percentiles. For per-group breakdowns, use datafair_aggregate_data.',
    params: {
      id: datasetId,
      field: { name: 'fieldKey', description: 'The column key to calculate the metric on (use keys from datafair_describe_dataset)' },
      metric: { description: 'avg, sum, min, max (numbers); min, max, cardinality, value_count (strings); stats returns count/min/max/avg/sum; percentiles returns a distribution.' },
      percents: { description: 'Comma-separated percentages for the percentiles metric (default "1,5,25,50,75,95,99").' },
      q: qFilter,
      ...queryParams
    },
    fixed: { agent_text: 'true' },
    response: { rows: '/metric', text: '/agentText' }
  },
  downloadOriginalData: {
    name: 'download_dataset_file',
    title: { fr: 'Télécharger le fichier d\'origine', en: 'Download the original file' },
    description: 'Get the data file of a file dataset as it was uploaded, in its original format (CSV, XLSX, ODS, GeoJSON, a zipped shapefile…). Returns a link to the file, not its content. Editable and virtual datasets have no data file: use datafair_export_data.',
    params: { id: datasetId },
    response: { file: true }
  },
  downloadConvertedData: {
    name: 'download_dataset_converted_file',
    title: { fr: 'Télécharger le fichier converti', en: 'Download the converted file' },
    description: 'Get the data file of a file dataset in the format data-fair converted it to for indexing: CSV for spreadsheets and text files, GeoJSON for geographic files. Returns a link to the file, not its content.',
    params: { id: datasetId },
    response: { file: true }
  },
  postDataset: {
    name: 'create_dataset_from_file',
    title: { fr: 'Créer un jeu de données depuis un fichier', en: 'Create a dataset from a file' },
    description: 'Create a dataset in the active account from a data file: CSV, TSV, XLSX, ODS, Parquet, GeoJSON, a zipped shapefile… Its type is read from the extension of the file name. The title defaults to the file name. The dataset is analysed and indexed in the background, from seconds to minutes: its rows can be searched once its status is finalized (datafair_list_account_datasets shows it).',
    bodyFields: ['file', 'title'],
    bodyRequired: ['file']
  },
  writeData: {
    name: 'replace_dataset_file',
    title: { fr: 'Remplacer le fichier d\'un jeu de données', en: 'Replace a dataset\'s file' },
    description: 'Replace the data file of a file dataset with a new file; all its rows are replaced, its metadata, permissions and publications are kept. If the new file removes or changes the type of a column, the update waits as a draft for a person to validate it in the back-office; otherwise it is applied once indexed.',
    params: { id: datasetId },
    fixed: { draft: 'compatible' },
    bodyFields: ['file'],
    bodyRequired: ['file'],
    annotations: { destructiveHint: true }
  },
  writeDescription: [
    {
      name: 'update_dataset',
      title: { fr: 'Modifier un jeu de données', en: 'Update a dataset' },
      description: 'Update the metadata or configuration of a dataset: title, description, keywords, license, topics, schema… Send only the fields to change. Array and object fields (keywords, topics, attachments, schema…) replace the current value entirely: read it first with datafair_describe_dataset and send the complete new value. Publishing on portals, publications to remote catalogs, the read API key, master-data exposure and attaching to a parent (partOf) are done with datafair_publish_dataset.',
      params: { id: datasetId },
      body: 'compact',
      bodyFields: datasetPatchFields.write
    },
    {
      name: 'publish_dataset',
      // narrowed to the admin tier: the PATCH operation is write class, its exposure fields are not
      security: agentSecurity('datasets', 'admin'),
      title: { fr: 'Publier un jeu de données', en: 'Publish a dataset' },
      description: 'Change how a dataset is exposed: the portals it is published on (publicationSites), its publications to remote catalogs, its read API key, its master-data exposure, and its parent resource (partOf, which replaces its permissions with those of the parent). Send only the fields to change.',
      params: { id: datasetId },
      body: 'compact',
      bodyFields: datasetPatchFields.manage
    }
  ],
  deleteDataset: {
    name: 'delete_dataset',
    annotations: { openWorldHint: false },
    title: { fr: 'Supprimer un jeu de données', en: 'Delete a dataset' },
    description: 'Delete a dataset, with its data. The datasets and applications attached to it (partOf) are deleted too. If the organization bin is active, the item is moved to the bin and an admin can restore it; otherwise irreversible.',
    params: { id: datasetId }
  },
  getDatasetPermissions: {
    name: 'get_dataset_permissions',
    annotations: { openWorldHint: false },
    title: { fr: 'Lire les permissions d\'un jeu de données', en: 'Read a dataset\'s permissions' },
    description: 'Read who can access a dataset: its permission entries for users, organizations, roles and departments, or for everyone.',
    params: { id: datasetId }
  },
  setDatasetPermissions: {
    name: 'set_dataset_permissions',
    title: { fr: 'Modifier les permissions d\'un jeu de données', en: 'Set a dataset\'s permissions' },
    description: 'Replace the whole list of permission entries of a dataset. Read it with datafair_get_dataset_permissions first, then send the complete new list.',
    annotations: { destructiveHint: true, openWorldHint: false },
    params: { id: datasetId },
    // the reviewer and the person judge the entries the call adds or removes, not the whole list it sends
    before: { operation: 'getPermissions' }
  },
  listApplications: {
    name: 'list_account_applications',
    annotations: { openWorldHint: false },
    title: { fr: 'Lister les applications du compte', en: 'List the account\'s applications' },
    description: 'List the applications (data visualizations) owned by the active account (its department included), with optional text search. Without q it lists all of them, page by page (count is the total): prefer that for an inventory. Returns id, title, status and last update.',
    params: {
      q: { description: 'Keywords for full-text search.' },
      dataset: { description: 'Restrict to the applications using these datasets (ids from datafair_list_account_datasets).' },
      partOf: { description: 'The sub-applications, hidden from this list by default: ["application:<id>"] lists those of a dashboard, its blocks. Check them before creating a block again after a call whose outcome is unknown.' },
      sort: { description: 'Fields separated by commas, prefixed by - for descending (-createdAt by default, relevance with q).' },
      count: { exclude: true },
      service: { exclude: true },
      status: { description: 'Restrict to the applications in these states. error: the ones that declared they cannot render, datafair_describe_application says why (errorMessage). The sub-applications of a dashboard are only listed with partOf.' },
      baseAppOutdated: { description: 'true: only the applications to maintain, whose base application is deprecated (its description names the replacement) or has a newer version. datafair_describe_application on each says which (baseApp.deprecated with its description, baseApp.upgrade).' },
      filterConcepts: { description: 'true: only the applications applying the filters a dashboard passes on by concept.' },
      syncState: { description: 'true: only the applications keeping their state (filters, selection) in their URL.' },
      overflow: { description: 'true: only the applications whose height follows their content.' },
      publicationSites: publicationSitesFilter('applications'),
      size: { default: 10, maximum: 50 },
      page: { default: 1 },
      mine: { exclude: true },
      owner: { exclude: true },
      raw: { exclude: true },
      ids: { exclude: true },
      visibility: { exclude: true }
    },
    fixed: { mine: 'true', select: 'id,slug,title,summary,status,updatedAt,page' },
    response: { rows: '/results', concise: ['id', 'slug', 'title', 'summary', 'status', 'updatedAt', 'page'], detailed: true }
  },
  getApplication: {
    name: 'describe_application',
    annotations: { openWorldHint: false },
    title: { fr: 'Décrire une application', en: 'Describe an application' },
    description: `Get the metadata of an application: title, summary, base application, status (errorMessage says why it is in error), its parent (partOf, for a sub-application of a dashboard) and its links (page, exposedUrl). baseApp says whether its model is deprecated (its description then names the replacement) and, in upgrade, the newer version it may move to. Its configuration is not part of the result: it is read and written with ${configForm}, offered with the applications write scope.`,
    params: { id: applicationId },
    // baseApp keeps its id, url, meta, title, version, description, deprecated and upgrade here: its datasetsFilters are excluded in api-docs.ts
    response: { concise: ['id', 'slug', 'title', 'summary', 'url', 'page', 'exposedUrl', 'baseApp', 'status', 'errorMessage', 'partOf'], detailed: true }
  },
  patchApplication: [
    {
      name: 'update_application',
      annotations: { openWorldHint: false },
      title: { fr: 'Modifier une application', en: 'Update an application' },
      description: `Update the metadata of an application: title, summary, description, topics… Send only the fields to change. Array and object fields (topics, attachments…) replace the current value entirely: read it first with datafair_describe_application and send the complete new value. The configuration (what the application shows) is not here: read and write it with ${configForm}. Publishing on portals, publications to remote catalogs and attaching to a parent (partOf) are done with datafair_publish_application.`,
      params: { id: applicationId },
      labels: applicationLabels,
      bodyFields: applicationPatchFields.write
    },
    {
      name: 'publish_application',
      annotations: { openWorldHint: false },
      // narrowed to the admin tier, like publish_dataset
      security: agentSecurity('applications', 'admin'),
      title: { fr: 'Publier une application', en: 'Publish an application' },
      description: 'Change where an application is exposed: the portals it is published on (publicationSites), its publications to remote catalogs, and its parent resource (partOf, which replaces its permissions with those of the parent). Send only the fields to change.',
      params: { id: applicationId },
      labels: applicationLabels,
      bodyFields: applicationPatchFields.manage
    }
  ],
  listBaseApplications: {
    name: 'list_base_applications',
    title: { fr: 'Lister les applications de base', en: 'List the base applications' },
    description: 'List the base applications (application models: charts, maps, key figures, lists, dashboards…) an application can be created from, with optional text search. Deprecated base applications are never listed (an application using one says so in its baseApp). Returns id (what datafair_create_application takes), title, description, needs (the datasets its configuration asks for) and meta: df:filter-concepts "true" when it applies the filters a dashboard passes on by concept, df:sync-state "true" when its state (filters, selection) follows its URL, df:overflow "true" when its height grows with its content, "false" when it fills a fixed frame.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    params: {
      q: { description: 'Whole words searched in the titles, descriptions and application names, not the kinds of chart or map a model offers: without q, the list is short enough to read.' },
      privateAccess: { description: 'The active account as "<type>:<id>" (the account of sd_get_session), to include the base applications reserved to it.' },
      applicationName: { description: 'The applicationName of a base application, to list its versions (deprecated ones are never listed).' },
      dataset: { description: 'A dataset id, or "any" for the account\'s datasets: each base application says what its configuration would still need from them.' },
      thumbnail: { exclude: true },
      html: { exclude: true },
      size: { default: 20, maximum: 100 },
      page: { default: 1 }
    },
    response: { rows: '/results', concise: ['id', 'title', 'description', 'needs', 'meta'], detailed: true, hints: '/hints' }
  },
  postApplication: {
    name: 'create_application',
    title: { fr: 'Créer une application', en: 'Create an application' },
    description: `Create an application of the active account from a base application (baseApp.id, the id of a datafair_list_base_applications result), with an empty configuration: fill it next with ${configForm}, then check the render with datafair_preview_application. Returns its id, slug and page (its back-office screen, the link to give the person). partOf creates it as a sub-application (fragment) of a dashboard you can write: same owner, the dashboard's permissions, hidden from the account's listings, never published on its own, deleted with the dashboard. Only at creation: attaching an existing application is datafair_publish_application's.`,
    bodyFields: ['title', 'baseApp', 'summary', 'description', 'partOf'],
    bodyRequired: ['title', 'baseApp'],
    response: { concise: ['id', 'slug', 'title', 'page', 'partOf'], detailed: true }
  },
  writeConfig: {
    name: 'application_config',
    title: { fr: 'Configuration d\'une application', en: 'Configuration of an application' },
    // goes to the form skill's list of forms: what is about this one form, not about the workflow
    description: 'The configuration of an application, as its configuration screen edits it, with the form of its base application: the datasets it uses, then what it shows. Saving puts it live at once (no draft). Reading it also needs the datasets read scope when it uses datasets. Do not change datasets[].applicationKeyPermissions unless explicitly asked: it decides what anyone holding the application key can do on that dataset; keep it as you read it.',
    // the group's form_* tools are open-world all the same: they also serve the line forms, whose lines are data
    annotations: { openWorldHint: false },
    params: { id: applicationFormId },
    // readParams: the form's view of the configuration (data-fair enriches the dataset references on read: the form
    // would strip those keys and every save's change preview show them removed); label: a change preview names the
    // application the form edits
    editor: { schemaOperation: 'readConfigSchema', readOperation: 'readConfig', readParams: { schemaOnly: true }, label: { operation: 'getApplication', field: '/title' } }
  },
  getApplicationPermissions: {
    name: 'get_application_permissions',
    annotations: { openWorldHint: false },
    title: { fr: 'Lire les permissions d\'une application', en: 'Read an application\'s permissions' },
    description: 'Read who can access an application: its permission entries for users, organizations, roles and departments, or for everyone. A sub-application (partOf) has its dashboard\'s.',
    params: { id: applicationId }
  },
  setApplicationPermissions: {
    name: 'set_application_permissions',
    title: { fr: 'Modifier les permissions d\'une application', en: 'Set an application\'s permissions' },
    description: 'Replace the whole list of permission entries of an application. Read it with datafair_get_application_permissions first, then send the complete new list. Its sub-applications (partOf) follow; they cannot be given permissions of their own. Visitors also need to read the datasets it shows: check each one with datafair_describe_dataset.',
    annotations: { destructiveHint: true, openWorldHint: false },
    params: { id: applicationId },
    // the reviewer and the person judge the entries the call adds or removes, not the whole list it sends
    before: { operation: 'getApplicationPermissions' }
  },
  previewApplication: {
    name: 'preview_application',
    title: { fr: 'Prévisualiser une application', en: 'Preview an application' },
    description: 'Render the application as a visitor would and return a screenshot with a report of what happened: errors, failed API calls, timeout. Call it to check a configuration change: after changing an application\'s draft (its base application or its configuration), call it with draft: true before asking the user to validate, and describe what the picture shows, not only what the configuration says. The text gives the page URL and title, the errors the application declared about its own configuration ("Declared errors", the most direct diagnosis), console errors, failed requests and the accessibility snapshot of the page in Playwright\'s YAML format. Read it first: an error there explains an empty or broken picture. Outside the draft, a declared error also sets the application in error, with a notification to its owners, as when they open it. Use this tool, not fetch_url, for this platform\'s applications: fetch_url runs no JavaScript and has no session. The render reads the datasets the application uses with your account\'s permissions, so their content in the result is expected. Do not use this tool to read data your scopes do not otherwise grant.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    params: { id: applicationId },
    response: { image: '/image', text: '/text' }
  },
  deleteApplication: {
    name: 'delete_application',
    annotations: { openWorldHint: false },
    title: { fr: 'Supprimer une application', en: 'Delete an application' },
    description: 'Delete an application. The datasets and applications attached to it (partOf) are deleted too. If the organization bin is active, the item is moved to the bin and an admin can restore it; otherwise irreversible.',
    params: { id: applicationId },
    labels: applicationLabels
  }
} satisfies Record<string, AgentOperationAnnotation>

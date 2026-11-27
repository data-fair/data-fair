import { formatSchemaTable, isPlatformColumn, cleanRow, toCsv, datasetIdProperty, pick } from './_utils.ts'

export const annotations = {
  fr: { title: 'Décrire un jeu de données' },
  en: { title: 'Describe a dataset' }
} as const

const schemaColumnProperty = {
  type: 'object' as const,
  properties: {
    key: { type: 'string' as const, description: 'Column identifier' },
    type: { type: 'string' as const, description: 'Data type of the column' },
    title: { type: 'string' as const, description: 'Human-readable column title' },
    description: { type: 'string' as const, description: 'Column description' },
    // Multi-type: data-fair emits integer/boolean enums on typed columns; a string-only
    // schema made MCP output validation reject the whole result (observed in real traces).
    enum: { type: 'array' as const, items: { type: ['string', 'number', 'boolean'] as const }, description: 'List of all possible values for this column' },
    enumTruncated: { type: 'boolean' as const, description: 'Whether the enum list was truncated because it exceeded 20 values' },
    enumTotal: { type: 'number' as const, description: 'Total number of enum values before truncation' },
    labels: { type: 'object' as const, description: 'Object mapping actual data values (keys) to human-readable labels (values). Use keys for filters.' },
    concept: { type: 'string' as const, description: 'Semantic concept associated with the column' },
    platform: { type: 'boolean' as const, description: 'Present and true for a column computed by the platform (_geopoint, _updatedAt…): usable in queries, not a column of the data' }
  }
} as const

export const schema = {
  name: 'describe_dataset',
  description: 'Get detailed metadata and column schema for a dataset. Returns title, description, status, owner, visibility, topics, and full column schema with types.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      datasetId: datasetIdProperty
    },
    required: ['datasetId'] as const
  },
  outputSchema: {
    type: 'object' as const,
    properties: {
      id: { type: 'string' as const, description: 'Unique dataset Id (required for search_data tools)' },
      slug: { type: 'string' as const, description: 'Human-readable unique identifier for the dataset, used in URLs' },
      title: { type: 'string' as const, description: 'Dataset title' },
      summary: { type: 'string' as const, description: 'A brief summary of the dataset content' },
      description: { type: 'string' as const, description: 'A markdown description of the dataset content' },
      page: { type: 'string' as const, description: 'Link to the dataset page (must be included in responses as citation source)' },
      count: { type: 'number' as const, description: 'Total number of data rows in the dataset' },
      keywords: { type: 'array' as const, items: { type: 'string' as const }, description: 'Keywords associated with the dataset' },
      origin: { type: 'string' as const, description: 'Source or provider of the dataset' },
      license: {
        type: 'object' as const,
        properties: {
          href: { type: 'string' as const, description: 'URL to the license text' },
          title: { type: 'string' as const, description: 'License name/title' }
        },
        description: 'Dataset license information (must be included in responses)'
      },
      topics: { type: 'array' as const, items: { type: 'string' as const }, description: 'Topics/categories the dataset belongs to' },
      spatial: { type: 'string' as const, description: 'Spatial coverage information (free-text description)' },
      temporal: { type: 'object' as const, description: 'Temporal coverage information' },
      frequency: { type: 'string' as const, description: 'Update frequency of the dataset' },
      editable: { type: 'boolean' as const, description: 'Present and true when the dataset accepts line writes (a REST dataset): rows can be added and corrected through its data-entry page' },
      geolocalized: { type: 'boolean' as const, description: 'Whether the dataset has geographic data' },
      bbox: { type: 'array' as const, items: { type: 'number' as const }, description: 'Geographic bounding box [lonMin, latMin, lonMax, latMax]' },
      temporalDataset: { type: 'boolean' as const, description: 'Whether the dataset has temporal data' },
      timePeriod: {
        type: 'object' as const,
        properties: {
          startDate: { type: 'string' as const, description: 'Start date of the time period' },
          endDate: { type: 'string' as const, description: 'End date of the time period' }
        },
        description: 'Time period covered by the dataset'
      },
      schema: {
        type: 'array' as const,
        items: schemaColumnProperty,
        description: 'Dataset column schema with types and metadata'
      },
      sampleLines: {
        type: 'array' as const,
        items: { type: 'object' as const },
        description: 'Array of 3 sample data rows showing real values from the dataset. Use these examples to understand exact formatting, casing, and typical values for _eq and _search filters.'
      }
    },
    // Only what a dataset always has. `page` and `count` are legitimately absent
    // for one just created through the wizard — never indexed, no public page —
    // and requiring them made describe_dataset throw on exactly the dataset the
    // assistant had helped create, the moment it looked at it.
    required: ['id', 'title'] as const
  }
} as const

/**
 * Build structuredContent from raw API dataset + sample lines data.
 */
export function buildStructuredContent (fetchedData: any, sampleLines?: any[], link?: string): Record<string, any> {
  const dataset: any = {
    id: fetchedData.id,
    title: fetchedData.title
  }

  // Guarded like every other field below, and for a concrete reason: a dataset
  // the wizard has just created has no rows and no public page, so assigning
  // these unconditionally left keys whose value is literally `undefined`. The
  // host rejects those ("Instances of 'undefined' type are not supported"), so
  // describe_dataset threw precisely when the assistant looked at a dataset it
  // had just helped create.
  const page = link ?? fetchedData.page
  if (page !== undefined) dataset.page = page
  if (fetchedData.count !== undefined) dataset.count = fetchedData.count

  if (fetchedData.slug) dataset.slug = fetchedData.slug
  if (fetchedData.summary) dataset.summary = fetchedData.summary
  if (fetchedData.description) {
    dataset.description = fetchedData.description.length > 2000
      ? fetchedData.description.slice(0, 2000) + '… (truncated, see dataset page for full description)'
      : fetchedData.description
  }
  // Presence is the signal — absent rather than false for a dataset whose rows
  // come from a file, where line entry is not a thing that exists.
  if (fetchedData.isRest) dataset.editable = true
  if (fetchedData.keywords) dataset.keywords = fetchedData.keywords
  if (fetchedData.origin) dataset.origin = fetchedData.origin
  // Pick only the declared fields — the raw API license/timePeriod may carry extra keys
  // (and structuredContent is validated by MCP hosts under additionalProperties:false).
  if (fetchedData.license) {
    dataset.license = pick(fetchedData.license, ['href', 'title'])
  }
  if (fetchedData.topics) dataset.topics = fetchedData.topics.map((topic: any) => topic.title)
  if (fetchedData.spatial) dataset.spatial = fetchedData.spatial
  if (fetchedData.temporal) dataset.temporal = fetchedData.temporal
  if (fetchedData.frequency) dataset.frequency = fetchedData.frequency

  if (Array.isArray(fetchedData.bbox) && fetchedData.bbox.length > 0) {
    dataset.geolocalized = true
    dataset.bbox = fetchedData.bbox
  }

  if (fetchedData.timePeriod) {
    dataset.temporalDataset = true
    dataset.timePeriod = pick(fetchedData.timePeriod, ['startDate', 'endDate'])
  }

  if (fetchedData.schema) {
    dataset.schema = fetchedData.schema
      .filter((col: any) => !['_i', '_id', '_rand'].includes(col.key))
      .map((col: any) => {
        const colResult: any = { key: col.key, type: col.type }
        if (col.title) colResult.title = col.title
        if (col.description) colResult.description = col.description
        if (col['x-concept']?.title || col['x-concept']?.id) {
          colResult.concept = col['x-concept']?.title || col['x-concept']?.id
        }
        if (col.enum) {
          if (col.enum.length <= 20) {
            colResult.enum = col.enum
          } else {
            colResult.enum = col.enum.slice(0, 20)
            colResult.enumTruncated = true
            colResult.enumTotal = col.enum.length
          }
        }
        if (col['x-labels']) colResult.labels = col['x-labels']
        if (isPlatformColumn(col)) colResult.platform = true
        return colResult
      })
  }

  if (sampleLines) {
    dataset.sampleLines = sampleLines.map(cleanRow)
  }

  return dataset
}

/**
 * Serialize full dataset metadata + schema into markdown.
 * Used by describe_dataset and read_dataset_info tools.
 */
/**
 * @param options.datasetLink overrides the link for the dataset. Defaults to the API
 * `page` field (public/portal page — right for portal & MCP). The back-office integration
 * passes a current-site builder so links don't point at the portal/primary site when the
 * back-office is served on a secondary domain. See list-datasets.formatResult.
 * @param options.editable the wording of an editable dataset's line (with datasetLink only):
 * 'page-tools' (default) sends the page assistant to the data-entry page for its line tools;
 * 'link' gives the dataset's `editPage` (set by the API) as a link for the person, for a reader without
 * navigation or page tools.
 */
export function formatResult (fetchedData: any, options?: { includeOwner?: boolean, sampleLines?: any[], datasetLink?: (d: any) => string, editable?: 'page-tools' | 'link' }): { text: string, structuredContent: Record<string, any> } {
  const link = options?.datasetLink ? options.datasetLink(fetchedData) : fetchedData.page
  const structuredContent = buildStructuredContent(fetchedData, options?.sampleLines, link)

  const meta: string[] = [
    `# ${fetchedData.title}`,
    `- **ID:** \`${fetchedData.id}\``,
    `- **Status:** ${fetchedData.status || 'unknown'}`,
    `- **Rows:** ${fetchedData.count ?? '?'}`
  ]
  if (options?.includeOwner) meta.push(`- **Owner:** ${fetchedData.owner?.name || '?'}`)
  meta.push(`- **Visibility:** ${fetchedData.visibility || '?'}`)
  if (fetchedData.slug) meta.push(`- **Slug:** ${fetchedData.slug}`)
  if (fetchedData.description) meta.push(`- **Description:** ${fetchedData.description.length > 2000 ? fetchedData.description.slice(0, 2000) + '…' : fetchedData.description}`)
  if (fetchedData.summary) meta.push(`- **Summary:** ${fetchedData.summary}`)
  if (fetchedData.topics?.length) meta.push(`- **Topics:** ${fetchedData.topics.map((t: any) => t.title).join(', ')}`)
  if (fetchedData.keywords?.length) meta.push(`- **Keywords:** ${fetchedData.keywords.join(', ')}`)
  if (fetchedData.license) meta.push(`- **License:** ${fetchedData.license.title}`)
  if (fetchedData.origin) meta.push(`- **Origin:** ${fetchedData.origin}`)
  if (fetchedData.creator) meta.push(`- **Producer:** ${fetchedData.creator}`)
  if (fetchedData.frequency) meta.push(`- **Frequency:** ${fetchedData.frequency}`)
  if (fetchedData.spatial) meta.push(`- **Spatial:** ${typeof fetchedData.spatial === 'string' ? fetchedData.spatial : JSON.stringify(fetchedData.spatial)}`)
  if (fetchedData.temporal) meta.push(`- **Temporal:** ${JSON.stringify(fetchedData.temporal)}`)
  if (Array.isArray(fetchedData.bbox) && fetchedData.bbox.length > 0) {
    meta.push(`- **Geolocalized:** yes (bbox: [${fetchedData.bbox.join(', ')}]). Geo filters (bbox, geoDistance) are available in search_data, aggregate_data, and calculate_metric.`)
  } else {
    // stated, not left out: judged runs offered a map of a dataset that had none
    meta.push('- **Geolocalized:** no — it has no map view and no geo filters, only its table.')
  }
  if (fetchedData.timePeriod) {
    meta.push(`- **Temporal dataset:** yes (${fetchedData.timePeriod.startDate} to ${fetchedData.timePeriod.endDate}). The dateMatch filter is available in search_data, aggregate_data, and calculate_metric.`)
  }
  // Stated rather than left to inference: a judged run concluded history was off on a
  // register that had it, from a 400 on selecting _updatedBy (which exists only with
  // updater tracking), and talked the person into creating a duplicate.
  if (fetchedData.isRest) {
    meta.push(`- **Row history:** ${fetchedData.rest?.history ? 'on' : 'off'}; **updater tracking** (who last changed each row, _updatedBy): ${fetchedData.rest?.storeUpdatedBy ? 'on' : 'off'}`)
  }
  if (link) meta.push(`- **Link:** ${link}`)
  // Only with a back-office link: /edit-data is a back-office route, and this same
  // formatter serves the portal and the MCP server, where it means nothing. A judged
  // run asked for a line to be recorded and a typo corrected in an editable dataset,
  // was told none of this, concluded it had no tool for either — the line tools live
  // behind `edit` and only the data-entry page passes it — and sent the person to
  // support. It reasoned correctly from what it was told; this is what it was not told.
  // `editable: 'link'` (the API's agent text, read by MCP clients that have no navigation nor
  // page tools): the page as the API gave it in `editPage` (only to a caller who may write the
  // rows, on the back-office host), as a link for the person, with no promise of tools.
  if (options?.editable === 'link') {
    if (fetchedData.isRest && fetchedData.editPage) meta.push(`- **Editable:** yes. Its rows are added and corrected on its data-entry page: ${fetchedData.editPage} (give this link to the person).`)
  } else if (fetchedData.isRest && options?.datasetLink) {
    meta.push(`- **Editable:** yes. Navigate to the data-entry page, ${link}/edit-data, to get your tools that add and correct its rows; they exist only on that page.`)
  }

  const sections = [...meta]
  if (fetchedData.schema?.length) {
    sections.push('', '## Schema', ...formatSchemaTable(fetchedData.schema))
  }

  if (structuredContent.sampleLines?.length) {
    sections.push('', '## Sample data', toCsv(structuredContent.sampleLines))
  }

  return { text: sections.join('\n'), structuredContent }
}

// The configuration schema of a base application is written for the vjsf form of the back-office:
// the form completes it (completeConfigSchema) and gives it a context (applicationConfigContext).
// A form running elsewhere (an agent's editor session) gets it with that context already resolved
// (resolveConfigSchemaContext), from the API.

type PartOf = { type: 'dataset' | 'application', id: string }
type Owner = { type: string, id: string, department?: string, name?: string }

/**
 * The `partOf` listing param for a picker opened from a resource: the standalone resources plus the
 * fragments of the resource's family (its own fragments, or its siblings when it is itself a fragment).
 * Fragments are hidden from every listing by default, without this a parent could not pick them.
 */
export const pickerPartOf = (type: PartOf['type'], resource: { id: string, partOf?: PartOf }) => {
  const parent = resource.partOf ?? { type, id: resource.id }
  return `false,${parent.type}:${parent.id}`
}

/**
 * The context of the configuration form of an application: its pickers list the resources of the
 * application's owner (its department unless fullOrg) and of the application's family, or the public datasets
 * of its portal for a visualisation of a portal user.
 */
export const applicationConfigContext = (application: { id: string, owner: Owner, partOf?: PartOf, attachments?: any[], originSite?: string }, opts: { fullOrg?: boolean } = {}) => {
  const owner = application.owner
  let ownerFilter = `${owner.type}:${owner.id}`
  if (owner.department && !opts.fullOrg) ownerFilter += ':' + owner.department
  return {
    owner,
    ownerFilter,
    // a visualisation of a portal user is built on the public datasets of its portal, not on its owner's
    datasetFilter: application.originSite
      ? `publicationSites=${application.originSite}&visibility=public`
      : `owner=${ownerFilter}&partOf=${pickerPartOf('application', application)}`,
    remoteServiceFilter: `privateAccess=${ownerFilter}`,
    // the attachments pickers (getItems.expr: context.attachments) list name and title
    attachments: application.attachments ?? []
  }
}

/**
 * The fixes the configuration form applies to a base application's schema. Mutates and returns it.
 */
export const completeConfigSchema = (schema: any, opts: { roDataset?: boolean } = {}): any => {
  // a base app can declare its datasets in a definition, directly in properties, or in an allOf branch,
  // and a built schema often carries a resolved copy next to the original definition. patch every occurrence:
  // stopping at the first one found silently misses the copy the form actually renders.
  const datasetsProps: any[] = []
  if (schema.definitions?.datasets) datasetsProps.push(schema.definitions.datasets)
  if (schema.properties?.datasets) datasetsProps.push(schema.properties.datasets)
  if (schema.allOf) {
    for (const allOfItem of schema.allOf) {
      if (allOfItem.properties?.datasets) datasetsProps.push(allOfItem.properties.datasets)
    }
  }

  // retro-compatibility of the use of "context.owner" replaced by "context.datasetFilter"
  const fixFromUrl = (fromUrl: string) => {
    return fromUrl.replace('owner={context.owner.type}:{context.owner.id}', '{context.datasetFilter}')
  }
  for (const datasetsProp of datasetsProps) {
    if (opts.roDataset) datasetsProp.readOnly = true
    if (datasetsProp['x-fromUrl']) datasetsProp['x-fromUrl'] = fixFromUrl(datasetsProp['x-fromUrl'])
    if (datasetsProp.items?.['x-fromUrl']) datasetsProp.items['x-fromUrl'] = fixFromUrl(datasetsProp.items['x-fromUrl'])
    if (Array.isArray(datasetsProp.items)) {
      // json-layout only considers a tuple entry required up to minItems, and base app schemas rarely declare it.
      // an application always needs its first dataset, so state it explicitly and let the validation enforce it.
      datasetsProp.minItems = datasetsProp.minItems ?? 1
      for (const item of datasetsProp.items) {
        if (item['x-fromUrl']) item['x-fromUrl'] = fixFromUrl(item['x-fromUrl'])
      }
    }
  }
  if (!schema.layout?.comp) schema.layout = 'expansion-panels'
  return schema
}

export type ConfigSchemaContext = Omit<ReturnType<typeof applicationConfigContext>, 'attachments'> & { attachments?: any[], publicUrl: string }

// {context.key}, ${context.key} and \${context.key} (an escaped js template some schemas carry), key a dotted path
const contextExpr = /(?:\\?\$)?\{context\.([\w.]+)\}/g
// a js expression that is a context value alone (getItems.expr: context.attachments)
const wholeContextExpr = /^\s*context\.([\w.]+)\s*$/

const isJsExprPath = (path: string[]) => path[path.length - 1] === 'expr' && path[path.length - 2] !== 'url'
// a URL with a scheme, protocol-relative or root-relative, or an expression left to the form
const notRelative = /^([a-z][a-z\d+.-]*:|\/|\$|\{)/i

const isFetchUrlPath = (path: string[]) => {
  const last = path[path.length - 1]
  if (last === 'x-fromUrl') return true
  if (last === 'url' && path[path.length - 2] === 'getItems') return true
  return last === 'expr' && path[path.length - 2] === 'url' && path[path.length - 3] === 'getItems'
}

/**
 * The schema as the form sees it with the given context: every {context.<key>} / ${context.<key>} in
 * a string replaced by its value, an expression that is a context value alone (`expr: context.attachments`)
 * replaced by its JSON literal, every relative fetch URL made absolute on the data-fair public URL.
 * The root accepts additional properties unless the schema decides: the form keeps what it does not know.
 * Returns a new schema.
 */
export const resolveConfigSchemaContext = (schema: any, ctx: ConfigSchemaContext): any => {
  const rawContextValue = (key: string) => {
    let value: any = ctx
    for (const part of key.split('.')) value = value?.[part]
    return value
  }
  const contextValue = (key: string) => {
    const value = rawContextValue(key)
    return ['string', 'number', 'boolean'].includes(typeof value) ? String(value) : undefined
  }
  const resolve = (node: any, path: string[]): any => {
    if (typeof node === 'string') {
      const whole = isJsExprPath(path) && node.match(wholeContextExpr)
      if (whole) {
        const value = rawContextValue(whole[1])
        return value === undefined ? node : JSON.stringify(value)
      }
      const resolved = node.replace(contextExpr, (match, key) => contextValue(key) ?? match)
      if (isFetchUrlPath(path) && !notRelative.test(resolved)) return `${ctx.publicUrl}/${resolved}`
      return resolved
    }
    if (Array.isArray(node)) return node.map((item, i) => resolve(item, [...path, String(i)]))
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, resolve(value, [...path, key])]))
    }
    return node
  }
  const resolved = resolve(schema, [])
  if (!('additionalProperties' in resolved)) resolved.additionalProperties = true
  return resolved
}

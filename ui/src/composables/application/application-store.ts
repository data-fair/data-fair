import type { Application, BaseApp, AppConfig, Event, Dataset, Permission } from '#api/types'
import { provide } from 'vue'
import debugModule from 'debug'

const debug = debugModule('application-store')

// Runtime properties added by the API but not in the schema
type ApplicationRuntime = Application & { userPermissions: string[], fullUpdatedAt?: string }

// we do not use SSR, so we can use a simple module level singleton
export type ApplicationStore = ReturnType<typeof createApplicationStore>
const applicationStoreKey = Symbol('application-store')

const createApplicationStore = (id: string) => {
  const applicationFetch = useFetch<ApplicationRuntime>($apiPath + `/applications/${id}`, { notifError: false })
  const application = ref<ApplicationRuntime | null>(null)
  watch(applicationFetch.error, () => { if (applicationFetch.error.value) application.value = null })
  watch(applicationFetch.data, () => { application.value = applicationFetch.data.value })

  const baseAppDraft = computed(() => {
    if (!application.value) return null
    return (application.value.baseAppDraft && Object.keys(application.value.baseAppDraft).length)
      ? application.value.baseAppDraft
      : application.value.baseApp
  })

  const patch = async (patch: Partial<ApplicationRuntime>) => {
    const patchedApplication = await $fetch<ApplicationRuntime>('/applications/' + id, { method: 'PATCH', body: patch })
    // preserve userPermissions: the PATCH response does not include them (unlike GET),
    // and destroying them locally would hide tabs/actions gated by can()
    patchedApplication.userPermissions = patchedApplication.userPermissions ?? application.value?.userPermissions ?? []
    application.value = patchedApplication
  }

  const canWriteConfig = computed(() => application.value?.userPermissions.includes('writeConfig'))

  // schemaOnly: same keys as the draft, to compare them
  const configFetch = useFetch<AppConfig>($apiPath + `/applications/${id}/configuration?schemaOnly=true`, { immediate: false })
  const config = ref<AppConfig | null>(null)
  watch(configFetch.data, () => { config.value = configFetch.data.value })
  const writeConfig = async (newConfig: AppConfig) => {
    debug('writeConfig', newConfig)
    await $fetch<AppConfig>('/applications/' + id + '/configuration', {
      method: 'PUT',
      body: newConfig,
      headers: {
        'Content-Type': 'application/json'
      }
    })
    config.value = newConfig
    configDraft.value = newConfig
    if (application.value) {
      application.value.status = 'configured'
      delete application.value.errorMessage
      delete application.value.errorMessageDraft
    }
  }

  const configDraftFetch = useFetch<AppConfig>($apiPath + `/applications/${id}/configuration-draft`, { immediate: false })
  const configDraft = ref<AppConfig | null>(null)
  watch(configDraftFetch.data, () => { configDraft.value = configDraftFetch.data.value })
  // Saves run one at a time and only the latest state waits: each one is a full configuration, and
  // parallel PUTs can land or answer out of order, which would bring the form back to an older state.
  let pendingConfigDraft: AppConfig | null = null
  let configDraftSave: Promise<void> | null = null
  const flushConfigDraft = async () => {
    while (pendingConfigDraft) {
      const newConfigDraft = pendingConfigDraft
      pendingConfigDraft = null
      await $fetch<AppConfig>('/applications/' + id + '/configuration-draft', {
        method: 'PUT',
        body: newConfigDraft,
        headers: {
          'Content-Type': 'application/json'
        }
      })
      if (pendingConfigDraft) continue
      configDraft.value = newConfigDraft
      if (application.value) {
        delete application.value.errorMessageDraft
        application.value.status = application.value.errorMessage ? 'error' : 'configured-draft'
      }
    }
  }
  const isSavingConfigDraft = () => !!configDraftSave
  const writeConfigDraft = async (newConfigDraft: AppConfig) => {
    debug('writeConfigDraft', newConfigDraft)
    pendingConfigDraft = newConfigDraft
    configDraftSave ??= flushConfigDraft().finally(() => { configDraftSave = null })
    await configDraftSave
  }
  const cancelConfigDraft = async () => {
    await $fetch('/applications/' + id + '/configuration-draft', { method: 'DELETE' })
    configDraft.value = config.value
    if (application.value) application.value.status = application.value.errorMessage ? 'error' : 'configured'
  }

  const schemaUrl = computed(() => {
    const url = application.value?.urlDraft || application.value?.url
    return url ? (url + 'config-schema.json') : null
  })
  const schemaFetch = useFetch<any>(() => schemaUrl.value, { immediate: false })

  const baseAppFetch = useFetch<BaseApp>($apiPath + `/applications/${id}/base-application`, { immediate: false })
  const privateAccess = computed(() => application.value && `${application.value.owner.type}:${application.value.owner.id}`)
  const baseAppsParams = computed(() => ({
    privateAccess: privateAccess.value,
    size: 10000,
    applicationName: baseAppFetch.data.value?.applicationName,
    // the versions a portal offers to its users, for one of their visualisations
    ...(application.value?.originSite ? { userVisualisations: true } : {})
  }))
  const baseAppsFetch = useFetch<{ results: BaseApp[] }>(() => baseAppsParams.value.privateAccess && baseAppsParams.value.applicationName && `${$apiPath}/base-applications`, { query: baseAppsParams, immediate: false })

  const session = useSessionAuthenticated()
  const can = (operation: string) => {
    if (session.state.user?.adminMode) return true
    return application.value?.userPermissions?.includes(operation) ?? false
  }

  const journalFetch = useFetch<Event[]>($apiPath + `/applications/${id}/journal`, { immediate: false })
  const journal = ref<Event[] | null>(null)
  watch(journalFetch.data, () => { journal.value = journalFetch.data.value })

  type ConfigRef = { id?: string, href?: string, [k: string]: unknown } | null
  const extractIds = (items: ConfigRef[] | undefined) =>
    (items || [])
      .map((d) => d?.id || d?.href?.split('/').pop())
      .filter(Boolean) as string[]

  const datasetsFetch = useFetch<{ results: Dataset[] }>(() => {
    const datasetsIds = extractIds(config.value?.datasets as ConfigRef[])
    if (!datasetsIds.length) return null
    return `${$apiPath}/datasets`
  }, {
    query: computed(() => {
      const datasetsIds = extractIds(config.value?.datasets as ConfigRef[])
      return {
        id: datasetsIds.join(','),
        size: 10000,
        select: 'title,description,status,topics,isVirtual,isRest,isMetaOnly,file,originalFile,draft,count,finalizedAt,visibility,partOf',
        sort: 'createdAt:-1'
      }
    }),
    immediate: false,
    watch: false
  })

  const childrenAppsFetch = useFetch<{ results: Application[] }>(() => {
    const appIds = extractIds(config.value?.applications as ConfigRef[])
    if (!appIds.length) return null
    return `${$apiPath}/applications`
  }, {
    query: computed(() => {
      const appIds = extractIds(config.value?.applications as ConfigRef[])
      return {
        id: appIds.join(','),
        size: 10000,
        select: 'title,description,status,topics,errorMessage,updatedAt,visibility,partOf',
        sort: 'createdAt:-1'
      }
    }),
    immediate: false,
    watch: false
  })

  // fragments are hidden from every other listing, so these must reach all of them: the size grows on demand
  const fragmentsSize = ref(100)
  const fragmentDatasetsFetch = useFetch<{ results: any[], count: number }>(() => application.value && !application.value.partOf ? `${$apiPath}/datasets` : null, {
    query: computed(() => ({ partOf: `application:${id}`, size: fragmentsSize.value, select: 'id,title,status,topics,isVirtual,isRest,isMetaOnly,file,originalFile,count,finalizedAt,updatedAt,visibility,owner,partOf' }))
  })
  const fragmentApplicationsFetch = useFetch<{ results: any[], count: number }>(() => application.value && !application.value.partOf ? `${$apiPath}/applications` : null, {
    query: computed(() => ({ partOf: `application:${id}`, size: fragmentsSize.value, select: 'title,id,status,description,updatedAt,owner,topics,visibility,partOf' }))
  })
  const fragments = computed(() => ({ datasets: fragmentDatasetsFetch.data.value?.results ?? [], applications: fragmentApplicationsFetch.data.value?.results ?? [] }))
  const nbFragments = computed(() => (fragmentDatasetsFetch.data.value?.count ?? 0) + (fragmentApplicationsFetch.data.value?.count ?? 0))
  const hasMoreFragments = computed(() => fragments.value.datasets.length + fragments.value.applications.length < nbFragments.value)
  const loadMoreFragments = () => { fragmentsSize.value += 100 }
  const detach = async () => {
    await patch({ partOf: null } as any)
  }

  // parent applications using this one (reverse reference, like virtual datasets for a dataset): counted,
  // and the first ones kept so that a single dashboard can be offered as the parent to attach this
  // application to (see fragment-attach-dialog)
  const nbParentAppsFetch = useFetch<{ count: number, results: { id: string, title: string, owner: any, partOf?: any, userPermissions?: string[] }[] }>(() => {
    if (!application.value) return null
    return `${$apiPath}/applications`
  }, {
    query: computed(() => ({ application: id, size: 2, select: 'id,title,owner,partOf,-links' }))
  })
  const nbParentApps = computed(() => nbParentAppsFetch.data.value?.count ?? 0)
  const parentApps = computed(() => nbParentAppsFetch.data.value?.results ?? [])

  const permissionsFetch = useFetch<Permission[]>($apiPath + `/applications/${id}/permissions`, { immediate: false, watch: false })
  const permissions = ref<Permission[] | null>(null)
  watch(permissionsFetch.data, () => {
    const perms = permissionsFetch.data.value
    if (!perms) {
      permissions.value = null
      return
    }
    perms.forEach(p => { if (!p.type) delete p.type })
    permissions.value = perms
  })
  const savePermissions = async (newPermissions: Permission[]) => {
    const clean = JSON.parse(JSON.stringify(newPermissions))
    clean.forEach((p: Record<string, unknown>) => {
      if (!p.type) delete p.type
      if (!p.id) delete p.id
      if (!p.department) delete p.department
    })
    await $fetch(`applications/${id}/permissions`, { method: 'PUT', body: clean })
    permissions.value = newPermissions
  }

  const remove = async () => {
    await $fetch('/applications/' + id, { method: 'DELETE' })
  }

  const changeOwner = async (owner: { type: string, id: string, department?: string }) => {
    await $fetch(`/applications/${id}/owner`, { method: 'PUT', body: owner })
  }

  return {
    id,
    applicationLink: $siteUrl + '/data-fair/app/' + id,
    application,
    applicationFetch,
    patch,
    configFetch,
    config,
    canWriteConfig,
    writeConfig,
    configDraftFetch,
    configDraft,
    writeConfigDraft,
    isSavingConfigDraft,
    cancelConfigDraft,
    schemaFetch,
    baseAppFetch,
    baseAppDraft,
    baseAppsFetch,
    can,
    journalFetch,
    journal,
    permissions,
    permissionsFetch,
    savePermissions,
    datasetsFetch,
    childrenAppsFetch,
    fragmentDatasetsFetch,
    fragmentApplicationsFetch,
    fragments,
    nbFragments,
    hasMoreFragments,
    loadMoreFragments,
    detach,
    nbParentApps,
    parentApps,
    remove,
    changeOwner,
  }
}

export const provideApplicationStore = (id: string) => {
  const store = createApplicationStore(id)
  provide(applicationStoreKey, store)
  return store
}

export const useApplicationStore = () => {
  const store = inject(applicationStoreKey) as ApplicationStore | undefined
  if (!store) throw new Error('application store was not initialized')
  return store
}

export default useApplicationStore

<template>
  <div class="d-flex flex-column ga-3">
    <v-autocomplete
      v-if="ownerItems.length > 1"
      v-model="owner"
      :items="ownerItems"
      :label="t('owner')"
      density="compact"
      variant="outlined"
      clearable
      multiple
    />
    <v-autocomplete
      v-if="statusItems.length"
      v-model="status"
      :items="statusItems"
      :label="t('status')"
      density="compact"
      variant="outlined"
      clearable
      multiple
    />
    <v-autocomplete
      v-if="baseApplicationItems.length"
      v-model="baseApplication"
      :items="baseApplicationItems"
      :label="t('baseApplication')"
      density="compact"
      variant="outlined"
      clearable
      multiple
    />
    <v-autocomplete
      v-if="visibilityItems.length"
      v-model="visibility"
      :items="visibilityItems"
      :label="t('visibility')"
      density="compact"
      variant="outlined"
      clearable
      multiple
    />
    <v-autocomplete
      v-if="topicsItems.length"
      v-model="topics"
      :items="topicsItems"
      :label="t('topics')"
      density="compact"
      variant="outlined"
      clearable
      multiple
    />
    <v-autocomplete
      v-if="publicationSitesItems.length"
      v-model="publicationSites"
      :items="publicationSitesItems"
      :label="t('publicationSites')"
      density="compact"
      variant="outlined"
      clearable
      multiple
    />
    <v-autocomplete
      v-if="requestedPublicationSitesItems.length"
      v-model="requestedPublicationSites"
      :items="requestedPublicationSitesItems"
      :label="t('requestedPublicationSites')"
      density="compact"
      variant="outlined"
      clearable
      multiple
    />
  </div>
</template>

<i18n lang="yaml">
en:
  owner: Owner
  status: Status
  statusValues:
    created: Created
    configured-draft: Draft
    configured: Configured
    error: In error
  noDepartment: No department
  baseApplication: Base application
  visibility: Visibility
  topics: Topics
  publicationSites: Publication sites
  requestedPublicationSites: Requested publications
  visibilityValues:
    public: Public
    private: Private
    protected: Protected
fr:
  owner: Propriétaire
  status: État
  statusValues:
    created: Créée
    configured-draft: Brouillon
    configured: Configurée
    error: En erreur
  noDepartment: Aucun département
  baseApplication: Modèle d'application
  visibility: Visibilité
  topics: Thématiques
  publicationSites: Sites de publication
  requestedPublicationSites: Publications demandées
  visibilityValues:
    public: Public
    private: Privé
    protected: Protégé
</i18n>

<script setup lang="ts">
const { t } = useI18n()
const { departmentLabel } = useDisplayOwner()

const props = defineProps<{
  facets: Record<string, { count: number, value: any }[]>
  showAll?: boolean
  account?: { type: string, id: string, department?: string } | null
}>()

const owner = defineModel<string[]>('owner', { default: () => [] })
const status = defineModel<string[]>('status', { default: () => [] })
const baseApplication = defineModel<string[]>('baseApplication', { default: () => [] })
const visibility = defineModel<string[]>('visibility', { default: () => [] })
const topics = defineModel<string[]>('topics', { default: () => [] })
const publicationSites = defineModel<string[]>('publicationSites', { default: () => [] })
const requestedPublicationSites = defineModel<string[]>('requestedPublicationSites', { default: () => [] })

const facetToItems = (key: string, labelFn?: (v: any) => string, valueFn?: (v: any) => string, filterFn?: (v: any) => boolean) => {
  return computed(() => {
    const values = props.facets[key]
    if (!values?.length) return []
    return values.filter(f => filterFn ? filterFn(f) : true).map(f => ({
      title: (labelFn ? labelFn(f) : f.value) + ` (${f.count})`,
      value: valueFn ? valueFn(f) : f.value,
    }))
  })
}

const ownerItems = computed(() => {
  const values = props.facets.owner
  if (!values?.length) return []

  if (!props.showAll && props.account) {
    // Mode normal : filtrer par org courante
    const orgFacets = values.filter(f =>
      f.value.type === props.account!.type && f.value.id === props.account!.id
    )
    return orgFacets.map(f => ({
      title: (departmentLabel(f.value.department, f.value.departmentName) ?? t('noDepartment')) + ` (${f.count})`,
      value: `${f.value.type}:${f.value.id}:${f.value.department || '-'}`
    }))
  }

  // Mode super admin (showAll) : regrouper par org
  const byOrg = new Map<string, typeof values>()
  for (const f of values) {
    const key = `${f.value.type}:${f.value.id}`
    if (!byOrg.has(key)) byOrg.set(key, [])
    byOrg.get(key)!.push(f)
  }

  const items: { title: string, value: string }[] = []
  for (const [orgKey, orgFacets] of byOrg) {
    const orgName = orgFacets[0].value.name || orgFacets[0].value.id
    const hasDepartments = orgFacets.some(f => f.value.department)

    if (!hasDepartments) {
      const total = orgFacets.reduce((s, f) => s + f.count, 0)
      items.push({
        title: `${orgName} (${total})`,
        value: `${orgKey}:-`
      })
    } else {
      const total = orgFacets.reduce((s, f) => s + f.count, 0)
      items.push({
        title: `${orgName} (${total})`,
        value: `${orgKey}:*`
      })
      for (const f of orgFacets) {
        const label = `${orgName} - ${departmentLabel(f.value.department, f.value.departmentName) ?? t('noDepartment')}`
        items.push({
          title: `${label} (${f.count})`,
          value: `${f.value.type}:${f.value.id}:${f.value.department || '-'}`
        })
      }
    }
  }
  return items
})
const baseApplicationItems = facetToItems(
  'base-application',
  (f) => `${f.value?.title || ''} ${f.value?.version || ''}`.trim() || f.value,
  (f) => f.value?.url || f.value
)
const statusItems = facetToItems('status', (f) => t('statusValues.' + f.value))
const visibilityItems = facetToItems('visibility', (f) => t('visibilityValues.' + f.value))
const topicsItems = facetToItems('topics', (f) => f.value?.title || f.value, (f) => f.value?.id || f.value)
// Fetch publication sites for current account to resolve names
const session = useSession()
const publicationSitesById = ref<Record<string, any>>({})
const pubSitesPath = computed(() => {
  const a = session.account.value
  return a ? $apiPath + '/settings/' + a.type + '/' + a.id + ':*/publication-sites' : null
})
const pubSitesFetch = useFetch<any[]>(() => pubSitesPath.value)
watch(() => pubSitesFetch.data.value, (sites) => {
  if (!sites) return
  const map: Record<string, any> = {}
  for (const site of sites) map[`${site.type}:${site.id}`] = site
  publicationSitesById.value = map
})

const nonNullFilter = (f: any) => f.value !== null
const publicationSitesLabelFn = (f: any) => {
  const site = publicationSitesById.value[f.value]
  return site?.title || site?.url || f.value
}
const publicationSitesItems = facetToItems('publicationSites', publicationSitesLabelFn, undefined, nonNullFilter)
const requestedPublicationSitesItems = facetToItems('requestedPublicationSites', publicationSitesLabelFn, undefined, nonNullFilter)
</script>

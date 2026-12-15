<template>
  <v-container>
    <!-- Skeleton loader (initial load) -->
    <template v-if="!catalog.initialized.value">
      <v-row
        v-if="viewMode === 'grid'"
        class="d-flex align-stretch"
      >
        <v-col
          v-for="i in 12"
          :key="i"
          cols="12"
          sm="6"
          md="4"
        >
          <card-skeleton />
        </v-col>
      </v-row>
      <v-list
        v-else
        lines="two"
        class="border rounded py-0"
      >
        <v-skeleton-loader
          v-for="i in 12"
          :key="i"
          type="list-item-two-line"
        />
      </v-list>
    </template>

    <!-- Empty state -->
    <df-layout-empty-state
      v-else-if="catalog.initialized.value && !catalog.totalCount.value"
      :can-create="canContribDep"
      :has-search="!!q"
      :icon="mdiDatabaseOff"
      :no-data-text="t('noDataset')"
      :btn-text="t('createDataset')"
      btn-to="/new-dataset"
    />

    <!-- Content: grid/list -->
    <template v-else>
      <!-- Grid view -->
      <v-row
        v-if="viewMode === 'grid'"
        class="d-flex align-stretch df-card-grid"
      >
        <v-col
          v-for="dataset in catalog.displayedItems.value"
          :key="dataset.id"
          cols="12"
          sm="6"
          md="4"
        >
          <dataset-card
            :dataset="dataset"
            :datasets-metadata="datasetsMetadataFetch.data.value"
          />
        </v-col>
        <template v-if="catalog.loading.value && catalog.initialized.value">
          <v-col
            v-for="i in 12"
            :key="`skeleton-${i}`"
            cols="12"
            sm="6"
            md="4"
          >
            <card-skeleton />
          </v-col>
        </template>
      </v-row>

      <!-- List view -->
      <v-list
        v-else
        lines="two"
        class="border rounded py-0"
      >
        <template
          v-for="(dataset, i) in catalog.displayedItems.value"
          :key="dataset.id"
        >
          <v-divider v-if="i > 0" />
          <dataset-list-row
            :dataset="dataset"
            :columns="listColumns"
            :datasets-metadata="datasetsMetadataFetch.data.value"
          />
        </template>
        <template v-if="catalog.loading.value && catalog.initialized.value">
          <v-skeleton-loader
            v-for="i in 12"
            :key="`skeleton-${i}`"
            type="list-item-two-line"
          />
        </template>
      </v-list>
    </template>

    <!-- Infinite scroll sentinel -->
    <div
      v-if="catalog.hasMore.value && !catalog.loading.value"
      v-intersect="(isIntersecting: boolean) => isIntersecting && catalog.loadMore()"
    />

    <!-- Right navigation: actions, search, sort, facets, view toggle -->
    <df-navigation-right v-if="catalog.initialized.value">
      <!-- New dataset action -->
      <v-list-item
        v-if="canContribDep"
        to="/new-dataset"
        link
      >
        <template #prepend>
          <v-icon
            :icon="mdiPlusCircle"
            color="primary"
          />
        </template>
        {{ t('createDataset') }}
      </v-list-item>

      <!-- Search field -->
      <df-search-field
        v-model="searchInput"
        class="mt-4"
      />

      <catalog-sort
        v-model="sort"
        :items="sortItems"
        :disabled="!!searchInput"
      />

      <!-- Super admin toggle -->
      <v-switch
        v-if="session.state.user?.adminMode"
        v-model="showAllToggle"
        :label="t('showAll')"
        color="admin"
        class="mt-4 mx-4 text-admin"
      />
      <v-switch
        v-if="session.state.user?.adminMode"
        v-model="showFragmentsToggle"
        :label="t('showFragments')"
        color="admin"
        class="mx-4 text-admin"
      />

      <!-- Facets -->
      <dataset-facets
        v-model:owner="facetOwner"
        v-model:status="facetStatus"
        v-model:draft-status="facetDraftStatus"
        v-model:visibility="facetVisibility"
        v-model:topics="facetTopics"
        v-model:keywords="facetKeywords"
        v-model:publication-sites="facetPublicationSites"
        v-model:requested-publication-sites="facetRequestedPublicationSites"
        v-model:services="facetServices"
        v-model:concepts="facetConcepts"
        v-model:type="facetType"
        :facets="catalog.facets.value"
        :show-all="showAll === 'true'"
        :account="account"
        class="mt-4 mx-4"
      />

      <!-- View toggle (below filters) -->
      <div class="d-flex justify-end mx-4 mt-4">
        <view-mode-toggle v-model="viewMode" />
      </div>
    </df-navigation-right>
  </v-container>
</template>

<i18n lang="yaml">
en:
  sortCreatedAt: Creation
  sortUpdatedAt: Update
  sortDataUpdatedAt: Data update
  sortTitle: Title
  sortCompleteness: Metadata completeness score
  showAll: Show all datasets
  showFragments: Also show fragments
  createDataset: Create a dataset
  noDataset: You haven't created a dataset yet.
  datasets: "{count} datasets"
fr:
  sortCreatedAt: Création
  sortUpdatedAt: Mise à jour
  sortDataUpdatedAt: Mise à jour des données
  sortTitle: Titre
  sortCompleteness: Score de complétion des métadonnées
  showAll: Voir tous les jeux de données
  showFragments: Voir aussi les fragments
  createDataset: Créer un nouveau jeu de données
  noDataset: Vous n'avez pas encore créé de jeu de données.
  datasets: "{count} jeux de données"
</i18n>

<script setup lang="ts">
import type { Dataset } from '#api/types'
import { mdiDatabaseOff, mdiPlusCircle } from '@mdi/js'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'
import cardSkeleton from '~/components/card/card-skeleton.vue'

const { t } = useI18n()
const session = useSession()
const account = session.account
const { canContribDep } = usePermissions()
const breadcrumbs = useBreadcrumbs()

// Search with debounce
const q = useStringSearchParam('q')
const searchInput = ref(q.value || '')
let searchTimeout: ReturnType<typeof setTimeout> | undefined
watch(searchInput, (val) => {
  clearTimeout(searchTimeout)
  searchTimeout = setTimeout(() => { q.value = val || '' }, 300)
})
watch(q, (val) => { if (val !== searchInput.value) searchInput.value = val || '' })

const sort = useStringSearchParam('sort', 'createdAt:-1')

const viewMode = useViewMode('datasets')

// Facet filter URL params
const facetOwner = useStringsArraySearchParam('owner')
const facetStatus = useStringsArraySearchParam('status')
const facetDraftStatus = useStringsArraySearchParam('draftStatus')
const facetVisibility = useStringsArraySearchParam('visibility')
const facetTopics = useStringsArraySearchParam('topics')
const facetKeywords = useStringsArraySearchParam('keywords')
const facetPublicationSites = useStringsArraySearchParam('publicationSites')
const facetRequestedPublicationSites = useStringsArraySearchParam('requestedPublicationSites')
const facetServices = useStringsArraySearchParam('services')
const facetConcepts = useStringsArraySearchParam('concepts')
const facetType = useStringsArraySearchParam('type')

// Virtual datasets filter (children of a specific dataset)
const children = useStringSearchParam('children')

// Include shared datasets for a given owner
const shared = useStringSearchParam('shared')

// Super admin: show all datasets toggle
const showAll = useStringSearchParam('showAll')
const showAllToggle = computed({
  get: () => showAll.value === 'true',
  set: (v: boolean) => { showAll.value = v ? 'true' : '' }
})

// Super admin: also list fragments, hidden by default (docs/architecture/fragments.md §6)
const showFragments = useStringSearchParam('showFragments')
const showFragmentsToggle = computed({
  get: () => showFragments.value === 'true',
  set: (v: boolean) => { showFragments.value = v ? 'true' : '' }
})

// Owner scoping: default to current account unless facet overrides
const ownerParam = computed(() => {
  if (facetOwner.value?.length) return facetOwner.value.join(',')
  if (showAll.value === 'true') return undefined
  const a = account.value
  if (!a) return undefined
  let o = a.type + ':' + a.id
  if (a.department) o += ':' + a.department
  return o
})

const datasetsQuery = computed(() => {
  const params: Record<string, any> = {
    select: 'title,description,status,topics,isVirtual,isRest,isMetaOnly,file,originalFile,draft.file,draft.originalFile,count,finalizedAt,updatedAt,dataUpdatedAt,createdAt,visibility,owner,draftReason,integrity,partOf,publicationSites,requestedPublicationSites,completeness',
  }
  if (q.value) params.q = q.value
  // many datasets share a score: the id keeps the pages from repeating or skipping them
  else params.sort = sort.value.startsWith('completeness.score:') ? `${sort.value},id:1` : sort.value
  if (ownerParam.value) params.owner = ownerParam.value
  if (facetStatus.value?.length) params.status = facetStatus.value.join(',')
  if (facetDraftStatus.value?.length) params.draftStatus = facetDraftStatus.value.join(',')
  if (facetVisibility.value?.length) params.visibility = facetVisibility.value.join(',')
  if (facetTopics.value?.length) params.topics = facetTopics.value.join(',')
  if (facetKeywords.value?.length) params.keywords = facetKeywords.value.join(',')
  if (facetPublicationSites.value?.length) params.publicationSites = facetPublicationSites.value.join(',')
  if (facetRequestedPublicationSites.value?.length) params.requestedPublicationSites = facetRequestedPublicationSites.value.join(',')
  if (facetServices.value?.length) params.services = facetServices.value.join(',')
  if (facetConcepts.value?.length) params.concepts = facetConcepts.value.join(',')
  if (facetType.value?.length) params.type = facetType.value.join(',')
  if (children.value) params.children = children.value
  if (shared.value) params.shared = shared.value
  else if (showAll.value !== 'true') params.shared = 'false'
  if (showFragments.value === 'true') params.partOf = 'false,true'
  return params
})

const catalog = useCatalogList<Dataset>({
  fetchUrl: computed(() => $apiPath + '/datasets'),
  query: datasetsQuery,
  facetsFields: 'status,visibility,topics,keywords,publicationSites,requestedPublicationSites,services,concepts,owner,draftStatus',
})

// Breadcrumb updates
watch(() => catalog.totalCount.value, (count) => {
  breadcrumbs.receive({ breadcrumbs: [{ text: t('datasets', { count }) }] })
}, { immediate: true })

// the score exists only once the account activated it in its settings
const datasetsMetadataFetch = useFetch<Record<string, any> & { completeness?: { active?: boolean } }>(() => account.value && `${$apiPath}/settings/${account.value.type}/${account.value.id}/datasets-metadata`)

// optional columns of the list mode, left out when empty on every displayed row (same owner rule as the rows)
const listColumns = computed(() => {
  const items = catalog.displayedItems.value
  return {
    topics: items.some(d => d.topics?.length),
    completeness: items.some(d => d.completeness),
    owner: showAll.value === 'true' || (!session.state.account?.department && items.some(d => d.owner?.department))
  }
})

const sortItems = computed(() => [
  { title: t('sortCreatedAt'), value: 'createdAt' },
  { title: t('sortUpdatedAt'), value: 'updatedAt' },
  { title: t('sortDataUpdatedAt'), value: 'dataUpdatedAt' },
  { title: t('sortTitle'), value: 'title' },
  ...(datasetsMetadataFetch.data.value?.completeness?.active ? [{ title: t('sortCompleteness'), value: 'completeness.score' }] : [])
])
</script>

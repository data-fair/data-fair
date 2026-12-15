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
      :icon="mdiImageMultiple"
      :no-data-text="t('noApplication')"
      :btn-text="t('newApplication')"
      btn-to="/new-application"
    />

    <!-- Content: grid/list -->
    <template v-else>
      <!-- Grid view -->
      <v-row
        v-if="viewMode === 'grid'"
        class="d-flex align-stretch df-card-grid"
      >
        <v-col
          v-for="application in catalog.displayedItems.value"
          :key="application.id"
          cols="12"
          sm="6"
          md="4"
        >
          <application-card :application="application" />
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
          v-for="(application, i) in catalog.displayedItems.value"
          :key="application.id"
        >
          <v-divider v-if="i > 0" />
          <application-list-row
            :application="application"
            :columns="listColumns"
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
      <!-- New application action -->
      <v-list-item
        v-if="canContribDep"
        to="/new-application"
        link
      >
        <template #prepend>
          <v-icon
            :icon="mdiPlusCircle"
            color="primary"
          />
        </template>
        {{ t('newApplication') }}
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

      <!-- Facets -->
      <application-facets
        v-model:owner="facetOwner"
        v-model:base-application="facetBaseApplication"
        v-model:visibility="facetVisibility"
        v-model:topics="facetTopics"
        v-model:publication-sites="facetPublicationSites"
        v-model:requested-publication-sites="facetRequestedPublicationSites"
        :facets="catalog.facets.value"
        :show-all="showAll === 'true'"
        :account="account"
        class="mt-4 mx-4"
      />

      <!-- View toggle -->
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
  sortTitle: Title
  showAll: Show all applications
  newApplication: Create a new application
  noApplication: You haven't configured any application yet.
  applications: "{count} applications"
fr:
  sortCreatedAt: Création
  sortUpdatedAt: Mise à jour
  sortTitle: Titre
  showAll: Voir toutes les applications
  newApplication: Créer une nouvelle application
  noApplication: Vous n'avez pas encore configuré d'application.
  applications: "{count} applications"
</i18n>

<script setup lang="ts">
import type { Application } from '#api/types'
import { mdiImageMultiple, mdiPlusCircle } from '@mdi/js'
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

const viewMode = useViewMode('applications')

// Facet filter URL params
const facetOwner = useStringsArraySearchParam('owner')
const facetBaseApplication = useStringsArraySearchParam('base-application')
const facetVisibility = useStringsArraySearchParam('visibility')
const facetTopics = useStringsArraySearchParam('topics')
const facetPublicationSites = useStringsArraySearchParam('publicationSites')
const facetRequestedPublicationSites = useStringsArraySearchParam('requestedPublicationSites')

// Parent applications filter (applications using a specific application)
const parentApp = useStringSearchParam('application')

// Include shared applications for a given owner
const shared = useStringSearchParam('shared')

// Super admin: show all applications toggle
const showAll = useStringSearchParam('showAll')
const showAllToggle = computed({
  get: () => showAll.value === 'true',
  set: (v: boolean) => { showAll.value = v ? 'true' : '' }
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

const applicationsQuery = computed(() => {
  const params: Record<string, any> = {
    select: 'title,description,status,updatedAt,createdAt,publicationSites,requestedPublicationSites,topics,visibility,owner,url,partOf',
  }
  if (q.value) params.q = q.value
  else params.sort = sort.value
  if (ownerParam.value) params.owner = ownerParam.value
  if (facetBaseApplication.value?.length) params['base-application'] = facetBaseApplication.value.join(',')
  if (facetVisibility.value?.length) params.visibility = facetVisibility.value.join(',')
  if (facetTopics.value?.length) params.topics = facetTopics.value.join(',')
  if (facetPublicationSites.value?.length) params.publicationSites = facetPublicationSites.value.join(',')
  if (facetRequestedPublicationSites.value?.length) params.requestedPublicationSites = facetRequestedPublicationSites.value.join(',')
  if (parentApp.value) params.application = parentApp.value
  if (shared.value) params.shared = shared.value
  else if (showAll.value !== 'true') params.shared = 'false'
  return params
})

const catalog = useCatalogList<Application>({
  fetchUrl: computed(() => $apiPath + '/applications'),
  query: applicationsQuery,
  facetsFields: 'visibility,topics,publicationSites,requestedPublicationSites,base-application,owner',
})

// Breadcrumb updates
watch(() => catalog.totalCount.value, (count) => {
  breadcrumbs.receive({ breadcrumbs: [{ text: t('applications', { count }) }] })
}, { immediate: true })

// optional columns of the list mode, left out when empty on every displayed row (same owner rule as the rows)
const listColumns = computed(() => {
  const items = catalog.displayedItems.value
  return {
    topics: items.some(a => a.topics?.length),
    owner: showAll.value === 'true' || (!session.state.account?.department && items.some(a => a.owner?.department))
  }
})

const sortItems = computed(() => [
  { title: t('sortCreatedAt'), value: 'createdAt' },
  { title: t('sortUpdatedAt'), value: 'updatedAt' },
  { title: t('sortTitle'), value: 'title' }
])
</script>

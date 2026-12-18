<template>
  <v-container data-iframe-height>
    <!-- Skeleton loader (initial load) -->
    <v-row
      v-if="!listFetch.data.value"
      class="d-flex align-stretch"
    >
      <v-col
        v-for="i in 3"
        :key="i"
        cols="12"
        sm="6"
        md="4"
      >
        <v-skeleton-loader
          class="w-100"
          height="200"
          type="article"
        />
      </v-col>
    </v-row>

    <!-- Empty state -->
    <df-layout-empty-state
      v-else-if="!listFetch.data.value.count && !q"
      :icon="mdiImageMultiple"
      :no-data-text="t('empty')"
      :btn-text="t('create')"
      :btn-to="newPath"
      can-create
    />

    <v-row
      v-else
      class="d-flex align-stretch"
    >
      <v-col
        v-for="application in listFetch.data.value.results"
        :key="application.id"
        cols="12"
        sm="6"
        md="4"
      >
        <application-card
          :application="application"
          :to="`/embed/user-visualisations/${application.id}`"
        />
      </v-col>
    </v-row>

    <!-- Right navigation: actions and search -->
    <df-navigation-right>
      <v-list-item
        :to="newPath"
        link
      >
        <template #prepend>
          <v-icon
            :icon="mdiPlusCircle"
            color="primary"
          />
        </template>
        {{ t('create') }}
      </v-list-item>
      <df-search-field
        v-model="searchInput"
        class="mt-4"
      />
    </df-navigation-right>
  </v-container>
</template>

<i18n lang="yaml">
en:
  create: Create a new visualisation
  empty: Build charts and maps from the public data of this portal, then share them.
fr:
  create: Créer une nouvelle visualisation
  empty: Créez des graphiques et des cartes à partir des données publiques de ce portail, puis partagez-les.
</i18n>

<script setup lang="ts">
import { mdiImageMultiple, mdiPlusCircle } from '@mdi/js'
import { watchDebounced } from '@vueuse/core'

const { t } = useI18n()
const site = useStringSearchParam('site')
const q = useStringSearchParam('q')
const searchInput = ref(q.value || '')
watchDebounced(searchInput, (val) => { q.value = val || '' }, { debounce: 300 })

const newPath = computed(() => `/embed/user-visualisations/new?site=${encodeURIComponent(site.value ?? '')}`)

const listFetch = useFetch<{ count: number, results: any[] }>(() => site.value ? `${$apiPath}/applications` : null, {
  query: computed(() => ({ originSite: site.value, mine: true, size: 100, sort: 'updatedAt:-1', ...(q.value ? { q: q.value } : {}) }))
})
</script>

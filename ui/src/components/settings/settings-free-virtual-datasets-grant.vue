<template>
  <v-row
    class="align-center"
    density="compact"
  >
    <v-col
      cols="12"
      sm="4"
    >
      <v-autocomplete
        v-model:search="orgSearch"
        :model-value="grant.id ? { id: grant.id, name: grant.name } : null"
        :items="orgsFetch.data.value?.results ?? []"
        :loading="orgsFetch.loading.value"
        :label="t('organization')"
        item-title="name"
        item-value="id"
        density="compact"
        return-object
        hide-no-data
        @update:model-value="(org: { id: string, name?: string } | null) => update({ id: org?.id ?? '', name: org?.name })"
      />
    </v-col>
    <v-col
      cols="12"
      sm="3"
    >
      <v-checkbox
        :model-value="!!grant.all"
        :label="t('all')"
        color="admin"
        density="compact"
        hide-details
        @update:model-value="(all: boolean | null) => update({ all: !!all })"
      />
    </v-col>
    <v-col
      cols="10"
      sm="4"
    >
      <v-autocomplete
        v-if="!grant.all"
        v-model:search="datasetSearch"
        :model-value="grant.datasets ?? []"
        :items="datasetItems"
        :loading="datasetsFetch.loading.value"
        :label="t('datasets')"
        :hint="t('datasetsHint')"
        item-title="title"
        item-value="id"
        density="compact"
        persistent-hint
        return-object
        multiple
        chips
        closable-chips
        @update:model-value="(datasets: { id: string, title?: string }[]) => update({ datasets: datasets.map(d => ({ id: d.id, title: d.title })) })"
      />
    </v-col>
    <v-col
      cols="2"
      sm="1"
    >
      <v-btn
        :icon="mdiDelete"
        :title="t('remove')"
        variant="text"
        color="warning"
        density="comfortable"
        @click="emit('remove')"
      />
    </v-col>
  </v-row>
</template>

<i18n lang="yaml">
en:
  organization: Organization
  all: All the data of this account
  datasets: Covered datasets
  datasetsHint: A virtual dataset covers the data it exposes.
  remove: Remove the organization
fr:
  organization: Organisation
  all: Toutes les données de ce compte
  datasets: Jeux de données couverts
  datasetsHint: Un jeu virtuel couvre les données qu'il expose.
  remove: Retirer l'organisation
</i18n>

<script setup lang="ts">
import type { Settings } from '#api/types'
import type { AccountKeys } from '@data-fair/lib-vue/session.js'
import { mdiDelete } from '@mdi/js'

type Grant = NonNullable<Settings['freeVirtualDatasets']>[number]

const grant = defineModel<Grant>({ required: true })
const { owner } = defineProps<{ owner: AccountKeys }>()
const emit = defineEmits<{ remove: [] }>()

const { t } = useI18n()

const update = (patch: Partial<Grant>) => {
  const value: Grant = { ...grant.value, ...patch }
  if (value.all) delete value.datasets
  grant.value = value
}

const orgSearch = ref('')
const orgsFetch = useFetch<{ results: { id: string, name?: string }[] }>(`${$sdUrl}/api/organizations`, { query: () => ({ q: orgSearch.value, size: 20 }) })

const datasetSearch = ref('')
const datasetsFetch = useFetch<{ results: { id: string, title?: string }[] }>(`${$apiPath}/datasets`, {
  query: () => ({ owner: `${owner.type}:${owner.id}`, q: datasetSearch.value, select: 'id,title', size: 20 })
})
// the selected datasets stay in the items, whatever the search
const datasetItems = computed(() => {
  const selected = grant.value.datasets ?? []
  return [...selected, ...(datasetsFetch.data.value?.results ?? []).filter(d => !selected.some(s => s.id === d.id))]
})
</script>

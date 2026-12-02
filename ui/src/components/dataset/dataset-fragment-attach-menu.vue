<template>
  <v-menu
    v-model="menu"
    :close-on-content-click="false"
  >
    <template #activator="{ props: menuProps }">
      <v-btn
        v-bind="menuProps"
        :prepend-icon="mdiLinkVariantPlus"
        color="primary"
        variant="outlined"
      >
        {{ t('attachDataset') }}
      </v-btn>
    </template>
    <v-card
      :title="t('title')"
      width="500"
      data-iframe-height
    >
      <v-card-text>
        <v-autocomplete
          v-model="selectedId"
          v-model:search="search"
          :items="items"
          :loading="sourcesFetch.loading.value || othersFetch.loading.value"
          :label="t('chooseDataset')"
          :no-data-text="t('noCandidate')"
          :placeholder="t('search')"
          item-title="title"
          item-value="id"
          variant="outlined"
          density="compact"
          no-filter
        >
          <template #item="{ props: itemProps, item }">
            <dataset-list-item
              v-bind="{ ...itemProps, title: undefined }"
              :dataset="(item as any)"
              :hint="refusal(item as any)"
              :disabled="!!refusal(item as any)"
              no-link
            />
          </template>
        </v-autocomplete>
        <template v-if="selected">
          <p class="mt-4">
            {{ t('intro', { title: selected.title ?? selected.id, parent: parent.title }) }}
          </p>
          <v-alert
            color="warning"
            variant="outlined"
            class="mt-4"
          >
            {{ t('warning') }}
          </v-alert>
        </template>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="menu = false">
          {{ t('cancel') }}
        </v-btn>
        <v-btn
          :disabled="!selected"
          :loading="attach.loading.value"
          color="warning"
          variant="flat"
          @click="attach.execute()"
        >
          {{ t('attach') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-menu>
</template>

<i18n lang="yaml">
en:
  attachDataset: Attach a dataset
  title: Attach a dataset
  chooseDataset: Choose a dataset
  search: Search
  noCandidate: No dataset to attach
  sources: Sources of this virtual dataset
  others: Other datasets
  intro: "\"{title}\" will become a fragment of \"{parent}\"."
  warning: "The dataset's own permissions will be permanently lost and replaced by permissions derived from this dataset: detaching it later will not restore them. It will no longer be listed by default and will be deleted with this dataset."
  reasonOwner: Another owner
  reasonPortal: Published on a portal
  reasonCatalog: Published on a catalog
  reasonMasterData: Reference data
  cancel: Cancel
  attach: Attach
  attached: Dataset attached
fr:
  attachDataset: Rattacher un jeu de données
  title: Rattachement d'un jeu de données
  chooseDataset: Choisissez un jeu de données
  search: Rechercher
  noCandidate: Aucun jeu de données à rattacher
  sources: Sources de ce jeu virtuel
  others: Autres jeux de données
  intro: "« {title} » deviendra un fragment de « {parent} »."
  warning: "Les permissions propres du jeu de données seront définitivement perdues et remplacées par celles dérivées de ce jeu de données : le détacher ensuite ne les restaurera pas. Il ne sera plus listé par défaut et sera supprimé avec ce jeu de données."
  reasonOwner: Autre propriétaire
  reasonPortal: Publié sur un portail
  reasonCatalog: Publié sur un catalogue
  reasonMasterData: Donnée de référence
  cancel: Annuler
  attach: Rattacher
  attached: Jeu de données rattaché
</i18n>

<script setup lang="ts">
import { mdiLinkVariantPlus } from '@mdi/js'
import { useDebounce } from '@vueuse/core'
import { isMasterData } from '../../../../api/contract/master-data.js'
import { $apiPath } from '../../context.js'

type Owner = { type: string, id: string, department?: string }

const { parent } = defineProps<{
  parent: { id: string, title: string, owner: Owner, isVirtual?: boolean, virtual?: { children?: string[] } }
}>()
const emit = defineEmits<{ attached: [] }>()
const { t } = useI18n()

const menu = ref(false)
const selectedId = ref<string | null>(null)
const search = ref('')
const debouncedSearch = useDebounce(search, 300)

const select = 'id,owner,title,status,topics,isVirtual,isRest,isMetaOnly,file,originalFile,count,finalizedAt,visibility,partOf,publicationSites,requestedPublicationSites,publications,masterData,-userPermissions,-links'
const sourceIds = computed(() => parent.isVirtual ? (parent.virtual?.children ?? []) : [])
const ownerFilter = computed(() => [parent.owner.type, parent.owner.id, parent.owner.department].filter(Boolean).join(':'))

// read only while the menu is open
const sourcesFetch = useFetch<{ results: any[] }>(() => menu.value && sourceIds.value.length ? `${$apiPath}/datasets` : null, {
  query: computed(() => ({ id: sourceIds.value.join(','), size: 1000, select }))
})
const othersFetch = useFetch<{ results: any[] }>(() => menu.value ? `${$apiPath}/datasets` : null, {
  query: computed(() => ({ owner: ownerFilter.value, partOf: 'false', q: debouncedSearch.value || undefined, size: 50, select }))
})

// the API's own refusals (validatePartOf), shown up front; a dataset that has fragments itself is left to the API
const refusal = (d: any) => {
  if (d.owner.type !== parent.owner.type || d.owner.id !== parent.owner.id || (d.owner.department ?? null) !== (parent.owner.department ?? null)) return t('reasonOwner')
  if (d.publicationSites?.length || d.requestedPublicationSites?.length) return t('reasonPortal')
  if (d.publications?.length) return t('reasonCatalog')
  if (isMasterData(d.masterData)) return t('reasonMasterData')
}

const matches = (d: any) => !debouncedSearch.value || (d.title ?? d.id).toLowerCase().includes(debouncedSearch.value.toLowerCase())

const items = computed(() => {
  const sources = (sourcesFetch.data.value?.results ?? []).filter(d => !d.partOf && matches(d))
  const others = (othersFetch.data.value?.results ?? []).filter(d => d.id !== parent.id && !sourceIds.value.includes(d.id))
  if (!sources.length) return others
  return [
    { type: 'subheader', title: t('sources') },
    ...sources,
    ...(others.length ? [{ type: 'subheader', title: t('others') }, ...others] : [])
  ]
})
const selected = computed(() => items.value.find((i: any) => i.id === selectedId.value) as { id: string, title: string } | undefined)

watch(menu, () => {
  selectedId.value = null
  search.value = ''
})

const attach = useAsyncAction(async () => {
  await $fetch(`datasets/${selectedId.value}`, { method: 'PATCH', body: { partOf: { type: 'dataset', id: parent.id } } })
  menu.value = false
  emit('attached')
}, { success: t('attached') })
</script>

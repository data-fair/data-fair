<template>
  <v-container>
    <v-alert
      v-if="binFetch.error.value"
      type="info"
      variant="tonal"
    >
      {{ t('unavailable') }}
    </v-alert>
    <template v-else>
      <h2
        v-if="binFetch.data.value"
        class="text-title-large mb-2"
      >
        {{ q ? t('results', { n: binFetch.data.value.count }, binFetch.data.value.count) : t('count', { n: binFetch.data.value.count }, binFetch.data.value.count) }}
      </h2>
      <p class="text-body-medium mb-4">
        {{ t('intro', { n: binSettings.retentionDays.value }) }}
      </p>

      <v-text-field
        v-model="search"
        :placeholder="t('search')"
        :prepend-inner-icon="mdiMagnify"
        variant="outlined"
        density="compact"
        max-width="400"
        clearable
        hide-details
        class="mb-4"
      />

      <div
        v-if="selectedItems.length"
        class="d-flex align-center mb-2"
      >
        <span class="text-body-medium mr-2">{{ t('selected', { n: selectedItems.length }, selectedItems.length) }}</span>
        <confirm-menu
          :title="t('purgeTitle')"
          :text="t('bulkPurgeText', { n: selectedItems.length }, selectedItems.length)"
          :label="t('bulkPurge', { n: selectedItems.length }, selectedItems.length)"
          :btn-props="{ color: 'error', variant: 'tonal', size: 'small', loading: bulkPurge.loading.value, disabled: restore.loading.value || purge.loading.value }"
          yes-color="error"
          alert="warning"
          @confirm="bulkPurge.execute()"
        />
      </div>

      <v-card>
        <v-data-table
          v-model="selected"
          show-select
          :item-value="itemKey"
          :loading="binFetch.loading.value"
          :loading-text="t('loading')"
          :no-data-text="t('empty')"
          :headers="headers"
          :items="binFetch.data.value?.results ?? []"
          :items-per-page="-1"
          hide-default-footer
        >
          <template #item="{ item, internalItem, isSelected, toggleSelect }">
            <tr>
              <td>
                <v-checkbox-btn
                  :model-value="isSelected(internalItem)"
                  :aria-label="item.title"
                  @update:model-value="toggleSelect(internalItem)"
                />
              </td>
              <td>
                <v-icon
                  :icon="item.type === 'datasets' ? mdiDatabase : mdiImageMultiple"
                  :title="item.type === 'datasets' ? t('dataset') : t('application')"
                  size="small"
                />
              </td>
              <td>
                <div class="font-weight-bold">
                  {{ item.title }}
                </div>
                <div class="text-medium-emphasis">
                  {{ item.slug }}
                </div>
                <div
                  v-if="item.fragments"
                  class="text-body-small text-medium-emphasis"
                >
                  {{ t('fragments', { n: item.fragments }, item.fragments) }}
                </div>
                <div
                  v-if="item.parent"
                  class="text-body-small text-medium-emphasis"
                >
                  {{ t(item.parent.type === 'dataset' ? 'fragmentOfDataset' : 'fragmentOfApplication', { title: item.parent.title || item.parent.id }) }}
                  <template v-if="item.parent.shelved">
                    {{ t('parentShelved') }}
                  </template>
                </div>
              </td>
              <td>{{ item.owner.department ? (item.owner.departmentName || item.owner.department) : '—' }}</td>
              <td>{{ item.shelved.by.name }}</td>
              <td>{{ dayjs(item.shelved.at).format('ll') }}</td>
              <td :class="{ 'text-error': remainingDays(item) <= 3 }">
                {{ remainingLabel(item) }}
              </td>
              <td>{{ item.storage ? formatBytes(item.storage.size, locale) : '' }}</td>
              <td class="text-no-wrap text-right">
                <v-btn
                  color="primary"
                  variant="tonal"
                  size="small"
                  :loading="restore.loading.value && restoring === item.id"
                  :disabled="restore.loading.value || purge.loading.value || bulkPurge.loading.value"
                  @click="restore.execute(item)"
                >
                  {{ t('restore') }}
                </v-btn>
                <confirm-menu
                  :title="t('purgeTitle')"
                  :text="t('purgeText', { title: item.title })"
                  :tooltip="t('purgeTitle')"
                  :icon="mdiDeleteForever"
                  :btn-props="{ color: 'error', icon: true, variant: 'text', size: 'small', class: 'ml-1', disabled: restore.loading.value || purge.loading.value || bulkPurge.loading.value }"
                  yes-color="error"
                  alert="warning"
                  @confirm="purge.execute(item)"
                />
              </td>
            </tr>
          </template>
        </v-data-table>
      </v-card>
    </template>

    <v-snackbar
      v-model="showRestored"
      :timeout="10000"
      color="success"
    >
      <template v-if="restored">
        {{ t('restored', { title: restored.title }) }}
        <div
          v-if="restored.type === 'datasets' && $uiConfig.catalogsIntegration"
          class="text-body-small mt-1"
        >
          {{ t('restoredCatalogs') }}
        </div>
      </template>
      <template #actions>
        <v-btn
          v-if="restored"
          variant="text"
          :to="restored.type === 'datasets' ? `/dataset/${restored.id}` : `/application/${restored.id}`"
        >
          {{ t('open') }}
        </v-btn>
      </template>
    </v-snackbar>
    <v-snackbar
      v-model="showBulkErrors"
      :timeout="10000"
      color="error"
    >
      {{ t('bulkPurgeErrors', { n: bulkErrors }, bulkErrors) }}
    </v-snackbar>
  </v-container>
</template>

<i18n lang="yaml">
fr:
  bin: Corbeille
  intro: Les éléments supprimés sont conservés {n} jours avant suppression définitive. Pendant ce délai ils sont invisibles et inaccessibles, mais restent comptés dans les consommations.
  unavailable: La corbeille n'est pas activée pour ce compte ou vous n'avez pas le rôle administrateur.
  search: Rechercher dans la corbeille…
  loading: Chargement en cours...
  empty: La corbeille est vide.
  type: Type
  dataset: Jeu de données
  application: Application
  title: Titre
  department: Département
  deletedBy: Supprimé par
  deletedAt: Le
  purgeAt: Suppression définitive
  size: Taille
  fragments: "+ {n} fragment | + {n} fragment | + {n} fragments"
  fragmentOfDataset: "Fragment du jeu de données « {title} »"
  fragmentOfApplication: "Fragment de l'application « {title} »"
  parentShelved: (dans la corbeille, à restaurer en premier)
  remaining: "dans {n} jour | dans {n} jour | dans {n} jours"
  remainingHours: "dans {n} heure | dans {n} heure | dans {n} heures"
  imminent: imminente
  restore: Restaurer
  purgeTitle: Supprimer définitivement
  purgeText: "« {title} » sera définitivement supprimé. Cette action est irréversible."
  restored: "« {title} » a été restauré"
  restoredCatalogs: Ses publications sur les catalogues distants ne sont pas restaurées.
  open: Ouvrir
  count: "La corbeille est vide | {n} élément dans la corbeille | {n} éléments dans la corbeille"
  results: "Aucun résultat | {n} résultat | {n} résultats"
  selected: "{n} élément sélectionné | {n} élément sélectionné | {n} éléments sélectionnés"
  bulkPurge: "Supprimer définitivement ({n})"
  bulkPurgeText: "{n} élément sera définitivement supprimé. Cette action est irréversible. | {n} élément sera définitivement supprimé. Cette action est irréversible. | {n} éléments seront définitivement supprimés. Cette action est irréversible."
  bulkPurgeErrors: "{n} élément n'a pas pu être supprimé | {n} élément n'a pas pu être supprimé | {n} éléments n'ont pas pu être supprimés"
en:
  bin: Bin
  intro: Deleted items are kept {n} days before being permanently deleted. Meanwhile they are invisible and inaccessible, but still counted in the consumptions.
  unavailable: The bin is not enabled for this account or you do not have the admin role.
  search: Search in the bin…
  loading: Loading...
  empty: The bin is empty.
  type: Type
  dataset: Dataset
  application: Application
  title: Title
  department: Department
  deletedBy: Deleted by
  deletedAt: On
  purgeAt: Permanent deletion
  size: Size
  fragments: "+ {n} fragment | + {n} fragment | + {n} fragments"
  fragmentOfDataset: "Fragment of the dataset \"{title}\""
  fragmentOfApplication: "Fragment of the application \"{title}\""
  parentShelved: (in the bin, restore it first)
  remaining: "in {n} day | in {n} day | in {n} days"
  remainingHours: "in {n} hour | in {n} hour | in {n} hours"
  imminent: imminent
  restore: Restore
  purgeTitle: Delete permanently
  purgeText: "\"{title}\" will be permanently deleted. This cannot be undone."
  restored: "\"{title}\" was restored"
  restoredCatalogs: Its publications on remote catalogs are not restored.
  open: Open
  count: "The bin is empty | {n} item in the bin | {n} items in the bin"
  results: "No result | {n} result | {n} results"
  selected: "{n} item selected | {n} item selected | {n} items selected"
  bulkPurge: "Delete permanently ({n})"
  bulkPurgeText: "{n} item will be permanently deleted. This cannot be undone. | {n} item will be permanently deleted. This cannot be undone. | {n} items will be permanently deleted. This cannot be undone."
  bulkPurgeErrors: "{n} item could not be deleted | {n} item could not be deleted | {n} items could not be deleted"
</i18n>

<script setup lang="ts">
import type { DataTableHeader } from 'vuetify'
import { mdiDatabase, mdiDeleteForever, mdiImageMultiple, mdiMagnify } from '@mdi/js'
import { refDebounced } from '@vueuse/core'
import ConfirmMenu from '~/components/confirm-menu.vue'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'
import { useBinSettings } from '~/composables/use-bin-settings'

type BinItem = {
  type: 'datasets' | 'applications'
  id: string
  slug: string
  title: string
  owner: { type: string, id: string, name?: string, department?: string, departmentName?: string }
  shelved: { at: string, by: { id: string, name: string } }
  storage?: { size: number }
  fragments: number
  purgeAt: string
  parent?: { type: 'dataset' | 'application', id: string, title?: string, shelved: boolean }
}

const { t, locale } = useI18n()
const { dayjs } = useLocaleDayjs()
const breadcrumbs = useBreadcrumbs()
breadcrumbs.receive({ breadcrumbs: [{ text: t('bin') }] })
const binSettings = useBinSettings()

const search = ref<string | null>('')
const q = refDebounced(search, 300)
const binFetch = useFetch<{ count: number, results: BinItem[] }>($apiPath + '/bin', {
  query: computed(() => q.value ? { q: q.value } : {}),
  notifError: false
})

const itemKey = (item: BinItem) => `${item.type}/${item.id}`
const selected = ref<string[]>([])
// the selection follows the listing: an item gone (search, restore, purge elsewhere) leaves it
const selectedItems = computed(() => (binFetch.data.value?.results ?? []).filter(item => selected.value.includes(itemKey(item))))

const headers = computed<DataTableHeader[]>(() => ([
  { title: t('type'), key: 'type', sortable: false },
  { title: t('title'), key: 'title', sortable: false },
  { title: t('department'), key: 'department', sortable: false },
  { title: t('deletedBy'), key: 'deletedBy', sortable: false },
  { title: t('deletedAt'), key: 'deletedAt', sortable: false },
  { title: t('purgeAt'), key: 'purgeAt', sortable: false },
  { title: t('size'), key: 'size', sortable: false },
  { title: '', key: 'actions', sortable: false }
]))

const remainingMs = (item: BinItem) => new Date(item.purgeAt).getTime() - Date.now()
const remainingDays = (item: BinItem) => Math.ceil(remainingMs(item) / 86400000)
const remainingLabel = (item: BinItem) => {
  const ms = remainingMs(item)
  // the hourly purge task deletes an item up to an hour after its date: under an hour it is imminent
  if (ms < 3600000) return t('imminent')
  if (ms < 86400000) {
    const hours = Math.floor(ms / 3600000)
    return t('remainingHours', { n: hours }, hours)
  }
  return t('remaining', { n: remainingDays(item) }, remainingDays(item))
}

const restoring = ref<string | null>(null)
const restored = ref<BinItem | null>(null)
const showRestored = ref(false)
const restore = useAsyncAction(async (item: BinItem) => {
  restoring.value = item.id
  try {
    await $fetch(`/bin/${item.type}/${encodeURIComponent(item.id)}/_restore`, { method: 'POST' })
  } finally {
    restoring.value = null
  }
  restored.value = item
  showRestored.value = true
  await binFetch.refresh()
})

const purge = useAsyncAction(async (item: BinItem) => {
  await $fetch(`/bin/${item.type}/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
  await binFetch.refresh()
})

// one request per item, in sequence: a failure is counted and does not stop the others
const bulkErrors = ref(0)
const showBulkErrors = ref(false)
const bulkPurge = useAsyncAction(async () => {
  let errors = 0
  for (const item of selectedItems.value) {
    try {
      await $fetch(`/bin/${item.type}/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
    } catch {
      errors++
    }
  }
  selected.value = []
  bulkErrors.value = errors
  showBulkErrors.value = errors > 0
  await binFetch.refresh()
})
</script>

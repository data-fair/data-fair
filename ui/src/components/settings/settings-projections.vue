<template>
  <div style="max-width: 800px">
    <v-alert
      type="info"
      variant="outlined"
      density="compact"
      class="mb-4"
    >
      <template v-if="isDefault">
        {{ t('defaultInfo') }}
      </template>
      <template v-else>
        {{ t('customInfo') }}
        <v-btn
          :text="t('resetDefault')"
          variant="text"
          size="small"
          color="primary"
          class="ml-2"
          @click="projections = []"
        />
      </template>
    </v-alert>
    <v-list
      density="compact"
      border
      rounded
    >
      <v-list-item
        v-for="code in editProjections ?? []"
        :key="code"
        :title="code"
        :subtitle="titles[code]"
      >
        <template #append>
          <v-btn
            :icon="mdiDelete"
            :title="t('remove')"
            variant="text"
            color="warning"
            density="comfortable"
            @click="editProjections = (editProjections ?? []).filter(c => c !== code)"
          />
        </template>
      </v-list-item>
    </v-list>
    <v-autocomplete
      v-if="adding"
      v-model:search="search"
      :model-value="null"
      :items="items"
      :item-title="(p: Item) => `${p.code} ${p.title}`"
      :label="t('searchLabel')"
      :hint="t('hint')"
      :loading="searching"
      item-value="code"
      class="mt-4"
      persistent-hint
      no-filter
      autofocus
      @update:model-value="add"
    >
      <template #append>
        <v-btn
          :icon="mdiClose"
          :title="t('cancel')"
          variant="text"
          density="comfortable"
          @click="adding = false"
        />
      </template>
    </v-autocomplete>
    <v-btn
      v-else
      :prepend-icon="mdiPlus"
      variant="text"
      color="primary"
      class="mt-2"
      @click="adding = true"
    >
      {{ t('add') }}
    </v-btn>
  </div>
</template>

<i18n lang="yaml">
fr:
  defaultInfo: "La liste par défaut de la plateforme est utilisée. Ajoutez ou retirez des projections pour personnaliser la liste de votre organisation."
  customInfo: "Votre organisation utilise sa propre liste."
  resetDefault: "Revenir à la liste par défaut"
  add: Ajouter une projection
  remove: Retirer la projection
  cancel: Annuler
  searchLabel: Rechercher une projection
  hint: "Un code ou un nom, par exemple 3943 ou Lambert. Les imports et conversions acceptent tout code EPSG, même absent de cette liste."
en:
  defaultInfo: "The default list of the platform is used. Add or remove projections to customize your organization's list."
  customInfo: "Your organization uses its own list."
  resetDefault: "Back to the default list"
  add: Add a projection
  remove: Remove the projection
  cancel: Cancel
  searchLabel: Search a projection
  hint: "A code or a name, for example 3943 or Lambert. Imports and conversions accept any EPSG code, even outside this list."
</i18n>

<script setup lang="ts">
import type { Settings } from '#api/types'
import { watchDebounced } from '@vueuse/core'
import { mdiClose, mdiDelete, mdiPlus } from '@mdi/js'

type Item = { code: string, title: string }

const projections = defineModel<Settings['projections']>()
// always valid: every code offered comes from the registry
defineModel<boolean>('valid', { default: true })
const editProjections = ref<string[]>()
const { t } = useI18n()

// the titles of every projection fetched so far
const titles = ref<Record<string, string>>({})
const remember = (list: Item[]) => { for (const p of list) titles.value[p.code] = p.title }

// the deployment default list, shown while the organization has no list of its own
const defaultsFetch = useFetch<Item[]>(`${$apiPath}/projections`)
watch(defaultsFetch.data, (list) => { if (list) remember(list) }, { immediate: true })
const defaultCodes = computed(() => defaultsFetch.data.value?.map(p => p.code))
const isDefault = computed(() => !projections.value?.length)

const sameSet = (a?: string[], b?: string[]) => {
  if (!a?.length || !b?.length) return !a?.length && !b?.length
  return a.length === b.length && a.every(code => b.includes(code))
}

watch([projections, defaultCodes], () => {
  const shown = isDefault.value ? defaultCodes.value : projections.value
  if (!sameSet(shown, editProjections.value)) editProjections.value = shown && [...shown]
}, { immediate: true, deep: true })

// an empty list or the default set is stored as an empty list, so that it follows the deployment default
// (an empty array and not undefined: the settings are saved with a PATCH, where undefined is dropped)
watch(editProjections, () => {
  const edit = editProjections.value
  const stored = !edit?.length || sameSet(edit, defaultCodes.value) ? [] : edit
  if (!sameSet(stored, projections.value)) projections.value = stored
}, { deep: true })

// a saved code outside the default list: its title is fetched once
watch(editProjections, async (codes) => {
  for (const code of codes ?? []) {
    if (titles.value[code]) continue
    remember(await $fetch<Item[]>(`${$apiPath}/projections`, { query: { q: code, size: 1 } }))
  }
}, { immediate: true })

const adding = ref(false)
const search = ref('')
const searchResults = ref<Item[]>([])
const searching = ref(false)
watchDebounced(search, async (q) => {
  if (!q) {
    searchResults.value = []
    return
  }
  searching.value = true
  try {
    searchResults.value = await $fetch<Item[]>(`${$apiPath}/projections`, { query: { q, size: 50 } })
    remember(searchResults.value)
  } finally {
    searching.value = false
  }
}, { debounce: 250 })

// the projections not selected yet: the search results, or without a search the default ones removed
const items = computed<Item[]>(() => {
  const selected = editProjections.value ?? []
  const list = search.value ? searchResults.value : (defaultsFetch.data.value ?? [])
  return list.filter(p => !selected.includes(p.code))
})

const add = (code: string | null) => {
  if (!code) return
  editProjections.value = [...(editProjections.value ?? []), code]
  search.value = ''
  adding.value = false
}
</script>

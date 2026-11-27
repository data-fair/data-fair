<template>
  <v-defaults-provider :defaults="{ global: { hideDetails: 'auto' } }">
    <v-alert
      v-if="!editProjections?.length"
      type="info"
      variant="outlined"
      density="compact"
      class="mb-4"
    >
      {{ t('emptyInfo') }}
      <span v-if="defaultsFetch.data.value?.length">
        {{ defaultsFetch.data.value.map(p => p.code).join(', ') }}
      </span>
    </v-alert>
    <v-form v-model="valid">
      <vjsf
        v-model="editProjections"
        :schema="settingsSchema.properties.projections"
        :options="vjsfOptions"
      />
    </v-form>
  </v-defaults-provider>
</template>

<i18n lang="yaml">
fr:
  emptyInfo: "Aucune sélection : les projections par défaut sont proposées."
en:
  emptyInfo: "No selection: the default projections are offered."
</i18n>

<script setup lang="ts">
import { type Settings, settingsSchema } from '#api/types'
import Vjsf, { type Options as VjsfOptions } from '@koumoul/vjsf'

const projections = defineModel<Settings['projections']>()
const valid = defineModel<boolean>('valid', { default: true })
const editProjections = ref<Settings['projections']>()
watchDeepDiff(projections, () => {
  editProjections.value = projections.value
}, { immediate: true })
watchDeepDiff(editProjections, () => {
  projections.value = editProjections.value
}, {})
const { locale, t } = useI18n()

// the deployment default list, offered while the selection is empty
const defaultsFetch = useFetch<{ code: string, title: string }[]>(`${$apiPath}/projections`)

const vjsfOptions = computed<VjsfOptions>(() => ({
  validateOn: 'input',
  updateOn: 'blur',
  density: 'comfortable',
  // a schema default is a fallback read by the code, never stored with the settings
  useDefault: false,
  xI18n: true,
  locale: locale.value,
  // read by the schema's getItems url, $apiPath includes the site path prefix
  context: { apiPath: $apiPath }
}))
</script>

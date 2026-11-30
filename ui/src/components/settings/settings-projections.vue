<template>
  <v-defaults-provider :defaults="{ global: { hideDetails: 'auto' } }">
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
          variant="text"
          size="small"
          color="primary"
          class="ml-2"
          :text="t('resetDefault')"
          @click="projections = []"
        />
      </template>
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
  defaultInfo: "La liste par défaut de la plateforme est utilisée. Ajoutez ou retirez des projections pour personnaliser la liste de votre organisation."
  customInfo: "Votre organisation utilise sa propre liste."
  resetDefault: "Revenir à la liste par défaut"
en:
  defaultInfo: "The default list of the platform is used. Add or remove projections to customize your organization's list."
  customInfo: "Your organization uses its own list."
  resetDefault: "Back to the default list"
</i18n>

<script setup lang="ts">
import { type Settings, settingsSchema } from '#api/types'
import Vjsf, { type Options as VjsfOptions } from '@koumoul/vjsf'

const projections = defineModel<Settings['projections']>()
const valid = defineModel<boolean>('valid', { default: true })
const editProjections = ref<Settings['projections']>()
const { locale, t } = useI18n()

// the deployment default list, shown selected while the organization has no list of its own
const defaultsFetch = useFetch<{ code: string, title: string }[]>(`${$apiPath}/projections`)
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

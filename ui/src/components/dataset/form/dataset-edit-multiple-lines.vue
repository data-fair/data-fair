<template>
  <template
    v-if="editSchema && patch"
  >
    <df-tutorial-alert
      id="edit-multiple-lines"
      :text="t('warning')"
      persistent
    />
    <vjsf
      v-model="patch"
      :schema="editSchema"
      :options="vjsfOptions"
    >
      <template
        v-for="prop in homogeneity?.heterogenousProperties"
        #[`${prop}-before`]="slotProps"
      >
        <v-alert
          v-if="patch[prop] === null || patch[prop] === undefined"
          :key="`null-${prop}`"
          color="info"
          density="compact"
          variant="text"
          class="py-1 px-2 mb-1"
        >
          "{{ slotProps.node.layout.label || prop }}" contient {{ homogeneity?.propertyValues[prop].length.toLocaleString() }} valeurs différentes
        </v-alert>
        <v-alert
          v-else
          :key="`overwrite-${prop}`"
          color="warning"
          density="compact"
          variant="text"
          class="py-1 px-2 mb-1"
        >
          {{ homogeneity?.propertyValues[prop].length.toLocaleString() }} valeurs différentes de "{{ slotProps.node.layout.label || prop }}" seront écrasées
        </v-alert>
      </template>
    </vjsf>
  </template>
</template>

<i18n lang="yaml">
en:
  warning: When editing multiple lines, values are shown only if they are equal in all the selected lines. Properties whose values differ are empty; if you leave them empty, they will not be modified when saving.
fr:
  warning: En mode édition de lignes multiples les valeurs sont visibles uniquement si elles sont égales dans toutes les lignes sélectionnées. Les propriétés dont les valeurs sont hétérogènes sont vides, si vous les laissez vides elles ne seront pas modifiées à l'enregistrement.
</i18n>

<script setup lang="ts">
import Vjsf, { type Options as VjsfOptions } from '@koumoul/vjsf'
import VjsfMarkdown from '@koumoul/vjsf-markdown'
import { v2compat } from '@koumoul/vjsf/compat/v2'
import equal from 'fast-deep-equal'
import { withoutPlatformFields } from '~/composables/dataset/agent-edit-line-logic'

const { lines, selectedCols } = defineProps({
  lines: { type: Object as () => Record<string, any>[], required: true },
  selectedCols: { type: Array as () => string[], required: true }
})

const patch = defineModel<Record<string, string>>()

const { jsonSchemaFetch, restDataset } = useDatasetStore()
const { t, locale } = useI18n()

const vjsfOptions = computed<VjsfOptions>(() => ({
  titleDepth: 4,
  density: 'comfortable',
  locale: locale.value,
  xI18n: true,
  fetchBaseURL: $sitePath + '/data-fair/',
  initialValidation: 'always',
  removeAdditional: true,
  plugins: [VjsfMarkdown]
}))

const homogeneity = computed(() => {
  const jsonSchema = jsonSchemaFetch.data.value && withoutPlatformFields(jsonSchemaFetch.data.value)
  if (!jsonSchema) return
  const homogenousProperties = []
  const heterogenousProperties = []
  const propertyValues: Record<string, any[]> = {}
  for (const key of Object.keys(jsonSchema.properties as Record<string, unknown>)) {
    const values: any[] = []
    for (const line of lines) {
      if (!values.some(v => equal(v, line[key]))) values.push(line[key])
    }
    if (values.length <= 1) homogenousProperties.push(key)
    else heterogenousProperties.push(key)
    propertyValues[key] = values
  }
  return { homogenousProperties, heterogenousProperties, propertyValues }
})

const editSchema = computed(() => {
  const jsonSchema = jsonSchemaFetch.data.value
  if (!jsonSchema) return
  const schema = v2compat(withoutPlatformFields(jsonSchema))
  // multi-line edition uses a patch action, required properties are meaningless in this case
  delete schema.required
  Object.keys(schema.properties).forEach(key => {
    if (typeof schema.properties[key].layout === 'string') schema.properties[key].layout = { comp: schema.properties[key].layout }
    if (selectedCols.length && !selectedCols.includes(key)) {
      schema.properties[key].readOnly = true
    }
    if (restDataset.value?.primaryKey?.includes(key)) {
      schema.properties[key].readOnly = true
    }
    if (!homogeneity.value?.homogenousProperties.includes(key)) {
      schema.properties[key].layout = schema.properties[key].layout || {}
      schema.properties[key].layout.slots = { before: { name: `${key}-before` } }
      if (['string', 'number', 'integer'].includes(schema.properties[key].type) && !schema.properties[key].format && !schema.properties[key].layout?.comp) {
        schema.properties[key].layout.props = schema.properties[key].layout.props || {}
        schema.properties[key].layout.props.variant = 'filled'
      } else {
        // schema.properties[key].readOnly = true
      }
    }
    if (schema.properties[key]['x-refersTo'] === 'http://schema.org/DigitalDocument' && schema.properties[key].layout?.comp !== 'text-field') {
      // attachment columns cannot be edited in a bulk patch, drop them from the form and the patch
      delete schema.properties[key]
      return
    }
    if (schema.properties[key]['x-extension']) {
      // extension results are computed, they must not be part of a bulk patch
      delete schema.properties[key]
    }
  })
  return schema
})

const initPatch = () => {
  if (!homogeneity.value) return
  const homogeneousContent: Record<string, any> = {}
  for (const prop of homogeneity.value?.homogenousProperties) {
    homogeneousContent[prop] = lines[0][prop]
  }
  patch.value = homogeneousContent
}
watch(homogeneity, initPatch)
watch(editSchema, initPatch)
watch(() => lines, initPatch, { immediate: true })

</script>

<style lang="css">
.vjsf-property.heterogenous {
  border: 1px solid grey;
  padding: 4px;
  margin-top: 4px;
  margin-bottom: 4px;
  border-radius: 4px;
}
</style>

<template>
  <dataset-conforms-to-edit
    v-if="conformsToActive"
    :model-value="conformsTo ?? null"
    :original-value="originalConformsTo ?? null"
    :owner="owner ?? null"
    :active="!!conformsToActive"
    :disabled="!can('writeDescription')"
    @update:model-value="(v: ConformsTo | null) => emit('update:conformsTo', v)"
  />

  <div class="d-flex align-center flex-wrap ga-2 mb-2">
    <h3
      v-if="editableColumns.length"
      class="text-headline-small"
    >
      {{ editableColumns.length.toLocaleString() }} {{ t('column', editableColumns.length) }}
    </h3>
    <dataset-add-column-dialog
      v-if="dataset?.isRest"
      :schema="modelValue"
      @add="addColumn"
    />
    <search-field
      v-if="editableColumns.length > 10"
      v-model="searchQuery"
      immediate
    />
    <df-agent-chat-action
      :visible-prompt="t('helpAnnotateSchema')"
      :hidden-context="'Set titles, descriptions, concepts and groups on the dataset columns, following the annotate-schema skill. Coded values get value labels (label-column-values skill), not a description.'"
      :title="t('helpAnnotateSchema')"
      action-id="help-annotate-schema"
    />
    <df-agent-chat-action
      :visible-prompt="t('helpLabelValues')"
      :hidden-context="'Give readable labels to the coded values of this dataset (1 becomes Homme, COM becomes Commune), following the label-column-values skill: read the real values first and only label what you have seen.'"
      :title="t('helpLabelValues')"
      action-id="help-label-values"
    />
    <df-agent-chat-action
      :visible-prompt="t('helpReorderColumns')"
      :hidden-context="'The user wants the columns in a more logical order. Read the schema and propose a grouping (identification, then descriptive attributes, then location, then measures, enriched columns next to the ones they enrich). Present the proposed order and ask for the go: call reorder_columns only after the user approves it in a reply.'"
      :title="t('helpReorderColumns')"
      action-id="help-reorder-columns"
    />
    <df-agent-chat-action
      :visible-prompt="t('helpConfigureProperties')"
      :hidden-context="'Help optimize column types and indexing capabilities, following the optimize-column-config skill. Ask the user what they need first: type corrections, capability optimization for performance, or both. Then present the proposed changes and wait for the go before calling set_property_config.'"
      :title="t('helpConfigureProperties')"
      action-id="help-configure-properties"
    />
  </div>

  <v-select
    v-if="editableColumns.length && dataset?.isRest"
    :model-value="primaryKey ?? []"
    :label="t('primaryKey')"
    :disabled="!!dataset?.count"
    :messages="dataset?.count ? t('primaryKeyMsgData') : t('primaryKeyMsgNoData')"
    :items="primaryKeyItems"
    item-title="title"
    item-value="value"
    max-width="500"
    class="mb-4"
    multiple
    @update:model-value="emit('update:primaryKey', $event)"
  />

  <v-select
    v-if="showProjection"
    :model-value="projection"
    :label="t('projection')"
    :items="projectionItems"
    :value-comparator="sameProjection"
    :loading="projectionsFetch.loading.value"
    :disabled="!can('writeDescriptionBreaking')"
    item-title="title"
    item-value="code"
    max-width="500"
    class="mb-4"
    return-object
    clearable
    @update:model-value="emit('update:projection', $event)"
  />

  <p
    v-if="dataset?.isRest"
    class="text-body-medium mb-2"
  >
    {{ t('sortProperties') }}
  </p>

  <dataset-columns-list
    v-if="filteredColumns.length"
    :columns="filteredColumns"
    :original-schema="props.originalSchema"
    :sortable="(dataset?.isRest || !!dataset?.file) && !searchQuery"
    :active-column-key="activeColumnKey"
    class="mb-4"
    @update:model-value="onSort"
    @update:active-column-key="activeColumnKey = $event"
  />

  <dataset-column-editor
    :column="activeColumn"
    :all-columns="props.modelValue"
    :editable="true"
    :attachments-as-image="attachmentsAsImage"
    @remove="removeColumn"
    @update:attachments-as-image="emit('update:attachmentsAsImage', $event)"
  />
</template>

<i18n lang="yaml">
en:
  column: column | columns
  primaryKey: Primary key
  primaryKeyMsgData: The primary key cannot be changed once data has been inserted.
  primaryKeyMsgNoData: Optional. Use one or more columns of the schema to build a primary key that will uniquely identify each line of the data.
  projection: Map projection
  sortProperties: You can sort the columns by drag and drop.
  helpAnnotateSchema: Help annotate schema
  helpLabelValues: Label coded values
  helpReorderColumns: Reorder the columns
  helpConfigureProperties: Optimize types and capabilities
fr:
  column: colonne | colonnes
  primaryKey: Cle primaire
  primaryKeyMsgData: La cle primaire ne peut pas être modifiée une fois que des données ont été insérées.
  primaryKeyMsgNoData: Optionnel. Utilisez une ou plusieurs colonnes du schema pour construire une cle primaire qui identifiera de manière unique chaque ligne de la donnée.
  projection: Projection cartographique
  sortProperties: Vous pouvez changer l'ordre des colonnes par glisser-déposer.
  helpAnnotateSchema: Aide-moi à annoter le schéma
  helpLabelValues: Libeller les valeurs codées
  helpReorderColumns: Réordonner les colonnes
  helpConfigureProperties: Optimiser les types et capacités
</i18n>

<script setup lang="ts">
import { DfAgentChatAction } from '@data-fair/lib-vuetify-agents'
import type { SchemaProperty } from '#api/types'
import { useDatasetStore } from '~/composables/dataset/dataset-store'

const coordXUri = 'http://data.ign.fr/def/geometrie#coordX'
const coordYUri = 'http://data.ign.fr/def/geometrie#coordY'
const projectGeomUri = 'http://data.ign.fr/def/geometrie#Geometry'

type ConformsTo = { title?: string | null, version?: string | null, url?: string | null }

const props = defineProps<{
  modelValue: SchemaProperty[]
  originalSchema?: SchemaProperty[]
  primaryKey?: string[]
  projection?: { title?: string, code?: string } | null
  conformsTo?: ConformsTo | null
  originalConformsTo?: ConformsTo | null
  owner?: { type: string, id: string } | null
  conformsToActive?: boolean
  attachmentsAsImage?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: SchemaProperty[]]
  'update:primaryKey': [value: string[]]
  'update:projection': [value: { title?: string, code?: string } | null]
  'update:conformsTo': [value: ConformsTo | null]
  'update:attachmentsAsImage': [value: boolean]
}>()

const { t } = useI18n()

const { dataset } = useDatasetStore()

const can = (op: string) => dataset.value?.userPermissions?.includes(op) ?? false

const showProjection = computed(() => {
  const schema = props.modelValue
  return !!(schema && (
    (schema.find(p => p['x-refersTo'] === coordXUri) && schema.find(p => p['x-refersTo'] === coordYUri)) ||
    schema.find(p => p['x-refersTo'] === projectGeomUri)
  ))
})

// the organization's list shapes the choices only: the current projection stays shown even when it is not in the list
const projectionsFetch = useFetch<{ title?: string, code?: string }[]>(() => showProjection.value && dataset.value?.owner ? `${$apiPath}/settings/${dataset.value.owner.type}/${dataset.value.owner.id}/projections` : null)
const sameProjection = (a: any, b: any) => a?.code === b?.code
const projectionItems = computed(() => {
  const items = projectionsFetch.data.value ?? []
  if (props.projection?.code && !items.some(p => p.code === props.projection?.code)) return [{ ...props.projection, title: props.projection.title ?? props.projection.code }, ...items]
  return items
})

const searchQuery = ref('')
const activeColumnKey = ref<string | null>(null)
const editableColumns = computed(() => props.modelValue.filter(p => !p['x-calculated']))

const filteredColumns = computed(() => {
  const filter = searchQuery.value?.toLowerCase()
  if (!filter) return editableColumns.value
  return editableColumns.value.filter(p => {
    const search = `${(p.title || '').toLowerCase()} ${(p['x-originalName'] || '').toLowerCase()} ${p.key.toLowerCase()}`
    return search.includes(filter)
  })
})

const primaryKeyItems = computed(() => {
  return editableColumns.value.map(p => ({
    title: p.title || p['x-originalName'] || p.key,
    value: p.key
  }))
})

const activeColumn = computed(() => {
  if (!activeColumnKey.value) return null
  return props.modelValue.find(c => c.key === activeColumnKey.value) ?? null
})

function addColumn (column: SchemaProperty) {
  emit('update:modelValue', [...props.modelValue, column])
}

function removeColumn (key: string) {
  emit('update:modelValue', props.modelValue.filter(p => p.key !== key))
}

function onSort (sorted: SchemaProperty[]) {
  // Merge sorted editable columns with non-editable (calculated) ones
  const calculated = props.modelValue.filter(p => p['x-calculated'])
  const sortedKeys = sorted.map(s => s.key)
  const reordered = sortedKeys
    .map(key => props.modelValue.find(p => p.key === key))
    .filter((col): col is SchemaProperty => col !== undefined)
  emit('update:modelValue', [...reordered, ...calculated])
}

watch(() => props.modelValue.length, () => {
  activeColumnKey.value = null
})
</script>

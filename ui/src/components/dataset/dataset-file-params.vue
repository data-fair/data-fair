<template>
  <div>
    <v-file-input
      :model-value="params.file"
      :label="t('selectFile')"
      :prepend-inner-icon="mdiPaperclip"
      :accept="accepted.join(', ')"
      :disabled="disabled"
      variant="outlined"
      density="compact"
      max-width="500"
      prepend-icon=""
      hide-details
      @update:model-value="v => params.file = (Array.isArray(v) ? v[0] : v) ?? null"
    />

    <v-alert
      v-if="suggestArchive"
      type="info"
      variant="outlined"
      density="compact"
      max-width="500"
      class="mt-2"
    >
      {{ t('suggestArchive', { name: params.file?.name }) }}
    </v-alert>

    <v-file-input
      v-if="withAttachments"
      :model-value="params.attachments"
      :label="t('selectAttachments')"
      :prepend-inner-icon="mdiZipBox"
      :disabled="disabled"
      variant="outlined"
      density="compact"
      accept=".zip"
      max-width="500"
      class="mt-4"
      prepend-icon=""
      hide-details
      clearable
      @update:model-value="v => params.attachments = (Array.isArray(v) ? v[0] : v) ?? null"
    />

    <v-checkbox
      v-if="initial && params.attachments"
      v-model="params.attachmentsAsImage"
      :label="t('attachmentsAsImage')"
      :disabled="disabled"
      density="compact"
      hide-details
    />

    <dataset-normalize-options
      v-if="params.file && isSpreadsheetFileName(params.file.name)"
      v-model="params.normalizeOptions"
      class="mt-4"
    />

    <template v-if="initial || isTextFile">
      <!-- Advanced options -->
      <div
        class="text-title-small mt-4 mb-2 d-flex align-center"
        style="cursor: pointer"
        @click="showAdvanced = !showAdvanced"
      >
        {{ t('advancedOptions') }}
        <v-icon
          :icon="showAdvanced ? mdiChevronUp : mdiChevronDown"
          class="ml-1"
        />
      </div>
      <template v-if="showAdvanced">
        <v-select
          v-if="initial"
          v-model="params.escapeKeyAlgorithm"
          :label="t('escapeKeyAlgorithm')"
          :items="escapeKeyOptions"
          :hint="t('escapeKeyAlgorithmHint')"
          :disabled="disabled"
          variant="outlined"
          density="compact"
          max-width="500"
          class="mb-4"
          clearable
          persistent-hint
        />
        <v-combobox
          v-if="isTextFile"
          v-model="params.encoding"
          :label="t('encoding')"
          :items="commonEncodings"
          :hint="t('encodingHint')"
          :disabled="disabled"
          variant="outlined"
          density="compact"
          max-width="500"
          clearable
          persistent-hint
        />
      </template>
    </template>
  </div>
</template>

<i18n lang="yaml">
en:
  selectFile: Select or drag and drop a file
  selectAttachments: Attachments (zip archive, optional)
  suggestArchive: The file "{name}" is large. Consider compressing it to .gz or .zip before uploading to reduce transfer time.
  attachmentsAsImage: Process the attachments as images
  advancedOptions: Advanced options
  escapeKeyAlgorithm: Key normalization algorithm
  escapeKeyAlgorithmHint: Only useful for advanced API backward-compatibility management.
  encoding: File encoding
  encodingHint: Leave empty to use automatic encoding detection.
fr:
  selectFile: Sélectionnez ou glissez/déposez un fichier
  selectAttachments: Pièces jointes (archive zip, optionnel)
  suggestArchive: Le fichier "{name}" est volumineux. Pensez à le compresser en .gz ou .zip avant l'envoi pour réduire le temps de transfert.
  attachmentsAsImage: Traiter les pièces jointes comme des images
  advancedOptions: Paramètres avancés
  escapeKeyAlgorithm: Algorithme de normalisation des clés
  escapeKeyAlgorithmHint: Paramètre utile uniquement pour une gestion avancée de la rétro-compatibilité d'API.
  encoding: Encodage du fichier
  encodingHint: Laissez vide pour utiliser un algorithme de détection automatique de l'encodage.
</i18n>

<script setup lang="ts">
import type { DatasetFileParams } from '~/utils/dataset-params'
import { mdiChevronDown, mdiChevronUp, mdiPaperclip, mdiZipBox } from '@mdi/js'
import { accepted, isSpreadsheetFileName, isTextFileName } from '~/utils/dataset'

// initial: the first data of the dataset, with the options that are set only then
defineProps<{
  initial?: boolean
  withAttachments?: boolean
  disabled?: boolean
}>()

const params = defineModel<DatasetFileParams>({ required: true })

const { t } = useI18n()

const commonEncodings = ['UTF-8', 'ISO-8859-1', 'Windows-1252', 'ISO-8859-15', 'US-ASCII']
const escapeKeyOptions = [
  { title: 'Slug strict', value: 'slug' },
  { title: 'Slug custom (compat-ods)', value: 'compat-ods' }
]

const showAdvanced = ref(false)
const isTextFile = computed(() => !!params.value.file && isTextFileName(params.value.file.name))
const suggestArchive = computed(() => {
  const file = params.value.file
  return !!file && file.size > 50_000_000 && /\.(csv|tsv|txt|geojson)$/i.test(file.name)
})
</script>

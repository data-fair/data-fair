<template>
  <div>
    <v-checkbox
      v-model="params.history"
      :disabled="disabled"
      :label="t('history')"
      density="comfortable"
      hide-details
    />
    <v-checkbox
      v-model="params.lineOwnership"
      :disabled="disabled"
      :label="t('lineOwnership')"
      density="comfortable"
      hide-details
    />
    <v-checkbox
      v-if="withAttachments"
      v-model="params.attachments"
      :disabled="disabled"
      :label="t('attachments')"
      density="comfortable"
      hide-details
    />
    <v-checkbox
      v-if="withAttachments && params.attachments"
      v-model="params.attachmentsAsImage"
      :disabled="disabled"
      :label="t('attachmentsAsImage')"
      density="comfortable"
      hide-details
    />
  </div>
</template>

<i18n lang="yaml">
en:
  history: Keep a full history of the revisions of the lines of the dataset
  lineOwnership: Accept giving ownership of lines to users (collaborative use-cases)
  attachments: Accept attachments
  attachmentsAsImage: Process the attachments as images
fr:
  history: Conserver un historique complet des révisions des lignes du jeu de données
  lineOwnership: Permet de donner la propriété d'une ligne à des utilisateurs (scénarios collaboratifs)
  attachments: Accepter des pièces jointes
  attachmentsAsImage: Traiter les pièces jointes comme des images
</i18n>

<script setup lang="ts">
import type { DatasetRestParams } from '~/utils/dataset-params'

// withAttachments: false when the dataset keeps the columns it has (a file changed into an editable dataset)
defineProps<{
  withAttachments?: boolean
  disabled?: boolean
}>()

const params = defineModel<DatasetRestParams>({ required: true })

const { t } = useI18n()
</script>

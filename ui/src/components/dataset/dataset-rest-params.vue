<template>
  <div>
    <v-checkbox
      v-model="params.history"
      :label="t('history')"
      density="comfortable"
      hide-details
    />
    <v-checkbox
      v-model="params.lineOwnership"
      :label="t('lineOwnership')"
      density="comfortable"
      hide-details
    />
    <v-checkbox
      v-model="params.attachments"
      :label="t('attachments')"
      density="comfortable"
      hide-details
    />
    <v-checkbox
      v-if="params.attachments"
      v-model="params.attachmentsAsImage"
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

const params = defineModel<DatasetRestParams>({ required: true })

const { t } = useI18n()
</script>

<template>
  <v-dialog
    v-model="showDialog"
    max-width="600"
    persistent
  >
    <template #activator="{ props: activatorProps }">
      <slot
        :props="activatorProps"
        name="activator"
      />
    </template>
    <v-card :title="t('title')">
      <v-card-text>
        <dataset-file-params
          v-model="fileParams"
          :with-attachments="!!digitalDocumentField"
          :disabled="upload.uploading.value"
        />

        <file-upload-progress
          v-if="upload.uploading.value"
          :percent="upload.percent.value"
          :total="upload.progress.value.total"
          class="mt-4"
        />
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="upload.uploading.value ? upload.cancel() : (showDialog = false)">
          {{ t('cancel') }}
        </v-btn>
        <v-btn
          :disabled="!fileParams.file || uploadAction.loading.value"
          :loading="uploadAction.loading.value"
          color="primary"
          variant="flat"
          @click="uploadAction.execute()"
        >
          {{ t('upload') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<i18n lang="yaml">
en:
  title: Update data file
  cancel: Cancel
  upload: Upload
  uploadSuccess: File uploaded successfully
fr:
  title: Mettre à jour le fichier de données
  cancel: Annuler
  upload: Charger
  uploadSuccess: Fichier chargé avec succès
</i18n>

<script setup lang="ts">
import useDatasetStore from '~/composables/dataset/dataset-store'
import { useFileUpload } from '~/composables/dataset/file-upload'
import { appendDatasetFileParams, newDatasetFileParams } from '~/utils/dataset-params'

const { t, locale } = useI18n()
const { sendUiNotif } = useUiNotif()
const { id: datasetId, datasetFetch, digitalDocumentField } = useDatasetStore()

const showDialog = ref(false)
const fileParams = ref(newDatasetFileParams())
const upload = useFileUpload(locale)

watch(showDialog, (val) => {
  if (val) fileParams.value = newDatasetFileParams()
})

const uploadAction = useAsyncAction(async () => {
  const formData = new FormData()
  appendDatasetFileParams(formData, fileParams.value)
  if (!await upload.post(`${$apiPath}/datasets/${datasetId}`, formData, { draft: 'true' })) return
  showDialog.value = false
  datasetFetch.refresh()
  sendUiNotif({ type: 'success', msg: t('uploadSuccess') })
})
</script>

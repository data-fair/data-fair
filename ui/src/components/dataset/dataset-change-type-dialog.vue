<template>
  <v-dialog
    v-model="showDialog"
    max-width="700"
    persistent
  >
    <v-card
      :title="t('title')"
      :loading="changeType.loading.value ? 'warning' : undefined"
    >
      <v-card-text>
        <p class="mb-4">
          {{ t('intro.' + from) }}
        </p>
        <v-radio-group
          v-model="target"
          class="mb-4"
          hide-details
        >
          <v-radio
            v-for="type of targets"
            :key="type"
            :label="t('to.' + type)"
            :value="type"
          />
        </v-radio-group>

        <v-file-input
          v-if="target === 'file'"
          v-model="file"
          :label="t('selectFile')"
          :prepend-inner-icon="mdiPaperclip"
          :accept="accepted.join(', ')"
          variant="outlined"
          density="compact"
          class="mb-4"
          prepend-icon=""
          hide-details
        />

        <file-upload-progress
          v-if="target === 'file' && changeType.loading.value"
          :percent="uploadPercent"
          :total="uploadProgress.total"
        />

        <v-progress-linear
          v-if="dryRun.loading.value"
          class="mb-4"
          indeterminate
        />
        <v-alert
          v-else-if="dryRunError"
          type="error"
          variant="tonal"
          class="mb-4"
        >
          {{ dryRunError }}
        </v-alert>
        <template v-else-if="target && dependents">
          <v-alert
            v-if="lost"
            type="error"
            variant="outlined"
            class="mb-4"
          >
            {{ lost }}
          </v-alert>
          <v-alert
            v-if="dependents.blocking"
            type="error"
            variant="tonal"
            class="mb-4"
          >
            <p>{{ t('blocking') }}</p>
            <ul class="mt-2 ml-4">
              <li
                v-for="d of [...dependents.virtualParents, ...dependents.masterDataConsumers]"
                :key="d.id"
              >
                {{ d.title }}
              </li>
            </ul>
          </v-alert>
          <v-alert
            v-if="target === 'metaOnly' && dependents.applications.length"
            type="warning"
            variant="tonal"
            class="mb-4"
          >
            <p>{{ t('applications') }}</p>
            <ul class="mt-2 ml-4">
              <li
                v-for="a of dependents.applications"
                :key="a.id"
              >
                {{ a.title }}
              </li>
            </ul>
          </v-alert>
          <v-alert
            type="warning"
            variant="outlined"
          >
            {{ t('kept') }}
          </v-alert>
        </template>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn
          :disabled="changeType.loading.value"
          @click="showDialog = false"
        >
          {{ t('cancel') }}
        </v-btn>
        <v-btn
          :disabled="!canConfirm"
          :loading="changeType.loading.value"
          color="warning"
          variant="flat"
          @click="changeType.execute()"
        >
          {{ t('confirm') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<i18n lang="yaml">
en:
  title: Change the type
  intro:
    metaOnly: This dataset only contains metadata. It can become a dataset with data, loaded from a file or edited line by line.
    file: The data of this dataset comes from a file. It can become editable, its lines then being entered in the interface or through the API, or keep only its metadata.
    rest: The lines of this dataset are edited in the interface or through the API. It can keep only its metadata.
  to:
    file: File, the data comes from a file to upload
    rest: Editable, the lines are entered in the interface or through the API
    metaOnly: Metadata only, the data is deleted
  selectFile: Data file
  lost:
    rest: The lines of the file are copied into the editable dataset, then the original file is deleted.
    metaOnly: All the data is deleted (lines, data files, line attachments, read API key, history). This cannot be undone.
  blocking: "Other datasets use this data, remove these links first:"
  applications: "These applications use this dataset, they will show no data:"
  kept: The address, metadata, metadata attachments, publications, permissions and traceability of the dataset are kept.
  cancel: Cancel
  confirm: Confirm
  successMsg: The dataset type was changed
  errorMsg: Failed to change the dataset type
fr:
  title: Changer le type
  intro:
    metaOnly: Ce jeu de données ne contient que des métadonnées. Il peut devenir un jeu de données avec des données, chargées depuis un fichier ou saisies ligne par ligne.
    file: Les données de ce jeu viennent d'un fichier. Il peut devenir éditable, ses lignes étant alors saisies dans l'interface ou par l'API, ou ne garder que ses métadonnées.
    rest: Les lignes de ce jeu sont saisies dans l'interface ou par l'API. Il peut ne garder que ses métadonnées.
  to:
    file: Fichier, les données viennent d'un fichier à charger
    rest: Éditable, les lignes sont saisies dans l'interface ou par l'API
    metaOnly: Métadonnées seules, les données sont supprimées
  selectFile: Fichier de données
  lost:
    rest: Les lignes du fichier sont copiées dans le jeu éditable, puis le fichier d'origine est supprimé.
    metaOnly: Toutes les données sont supprimées (lignes, fichiers de données, pièces jointes des lignes, clé d'API en lecture, historique). Cette opération est définitive.
  blocking: "D'autres jeux de données utilisent ces données, retirez d'abord ces liens :"
  applications: "Ces applications utilisent ce jeu de données, elles n'afficheront plus de données :"
  kept: L'adresse, les métadonnées, les pièces jointes de métadonnées, les publications, les permissions et la traçabilité du jeu de données sont conservées.
  cancel: Annuler
  confirm: Confirmer
  successMsg: Le type du jeu de données a changé
  errorMsg: Échec du changement de type du jeu de données
</i18n>

<script setup lang="ts">
import type { DatasetType } from '@data-fair/data-fair-shared/permissions/operations.ts'
import { mdiPaperclip } from '@mdi/js'
import axios from 'axios'
import { getErrorMsg } from '@data-fair/lib-vue/ui-notif'
import { datasetContext, datasetTypeOf, datasetTypeTargets } from '@data-fair/data-fair-shared/permissions/operations.ts'
import { accepted } from '~/utils/dataset'

type Dependent = { id: string, title: string }
type Dependents = { virtualParents: Dependent[], applications: Dependent[], masterDataConsumers: Dependent[], blocking: boolean }

const props = defineProps<{
  dataset: { id: string, isMetaOnly?: boolean, isRest?: boolean, isVirtual?: boolean }
}>()

const emit = defineEmits<{
  changed: []
}>()

const { t } = useI18n()

const showDialog = defineModel<boolean>({ default: false })
const from = computed(() => datasetTypeOf(datasetContext(props.dataset as any)) ?? 'metaOnly')
const targets = computed(() => datasetTypeTargets(datasetContext(props.dataset as any)))
const target = ref<DatasetType | null>(null)
const file = ref<File | File[] | null>(null)
const selectedFile = computed(() => (Array.isArray(file.value) ? file.value[0] : file.value) ?? null)
const uploadProgress = ref<{ loaded: number, total?: number }>({ loaded: 0 })
const uploadPercent = computed(() => uploadProgress.value.total ? (uploadProgress.value.loaded / uploadProgress.value.total) * 100 : 0)
const dependents = ref<Dependents | null>(null)
const dryRunError = ref<string | null>(null)
const lost = computed(() => target.value && from.value !== 'metaOnly' ? t('lost.' + target.value) : null)

watch(showDialog, (val) => {
  if (!val) return
  target.value = null
  file.value = null
  uploadProgress.value = { loaded: 0 }
  dependents.value = null
  dryRunError.value = null
})

// the dry run checks the preconditions and lists the dependents before anything is changed
const dryRun = useAsyncAction(async () => {
  dependents.value = null
  dryRunError.value = null
  try {
    dependents.value = await $fetch<Dependents>(`datasets/${props.dataset.id}/type`, { method: 'POST', query: { dryRun: true }, body: { type: target.value } })
  } catch (err) {
    dryRunError.value = getErrorMsg(err)
  }
})
watch(target, (val) => { if (val) dryRun.execute() })

const canConfirm = computed(() => !!target.value && !!dependents.value && !dependents.value.blocking && !dryRunError.value && (target.value !== 'file' || !!selectedFile.value))

const changeType = useAsyncAction(
  async () => {
    const url = `${$apiPath}/datasets/${props.dataset.id}/type`
    if (target.value === 'file') {
      if (!selectedFile.value) return
      const formData = new FormData()
      formData.append('type', 'file')
      formData.append('dataset', selectedFile.value)
      await axios.post(url, formData, {
        onUploadProgress: (e) => {
          if (e.lengthComputable) uploadProgress.value = { loaded: e.loaded, total: e.total }
        }
      })
    } else {
      await $fetch(`datasets/${props.dataset.id}/type`, { method: 'POST', body: { type: target.value } })
    }
    showDialog.value = false
    emit('changed')
  },
  {
    success: t('successMsg'),
    error: t('errorMsg')
  }
)
</script>

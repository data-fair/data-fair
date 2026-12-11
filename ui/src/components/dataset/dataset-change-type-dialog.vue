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
          <template
            v-for="type of targets"
            :key="type"
          >
            <v-radio
              :label="t('to.' + type)"
              :value="type"
              :disabled="!!refusals[type] || upload.uploading.value"
            />
            <p
              v-if="refusals[type]"
              class="text-body-small text-medium-emphasis ml-10 mb-2"
            >
              {{ t('refusal.' + refusals[type]) }}
            </p>
          </template>
        </v-radio-group>

        <dataset-file-params
          v-if="target === 'file'"
          v-model="fileParams"
          :disabled="upload.uploading.value"
          class="mb-4"
          initial
          with-attachments
        />
        <dataset-rest-params
          v-if="target === 'rest'"
          v-model="restParams"
          :with-attachments="from === 'metaOnly'"
          :disabled="changeType.loading.value"
          class="mb-4"
        />

        <div
          v-if="upload.uploading.value"
          class="mb-4"
        >
          <p class="text-body-medium mb-2">
            {{ t('uploading') }}
          </p>
          <file-upload-progress
            :percent="upload.percent.value"
            :total="upload.progress.value.total"
          />
        </div>

        <v-progress-linear
          v-if="dependentsFetch.loading.value"
          class="mb-4"
          indeterminate
        />
        <template v-else-if="target">
          <v-alert
            v-if="lost"
            :type="target === 'metaOnly' ? 'error' : 'warning'"
            :icon="mdiAlert"
            variant="outlined"
            class="mb-4"
          >
            <p>{{ lost }}</p>
            <p
              v-if="binActive"
              class="mt-2"
            >
              {{ t('notInBin') }}
            </p>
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
        <v-alert
          v-if="refusals.metaOnly === 'dependents'"
          type="info"
          variant="tonal"
          class="mt-4"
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
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn
          :disabled="changeType.loading.value && !upload.uploading.value"
          @click="upload.uploading.value ? upload.cancel() : (showDialog = false)"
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
  uploading: Sending the file, the dialog closes once it is received and the analysis starts.
  attachment: Attachment
  lost:
    rest: The lines of the file are copied into the editable dataset, then the original file is deleted.
    metaOnly: All the data is deleted (lines, data files, line attachments, read API key, line history). This cannot be undone.
  notInBin: The deleted data does not go to the bin, it cannot be restored.
  blocking: "These datasets use the data of this dataset:"
  refusal:
    unsupported: This change is not possible.
    notFinalized: Not possible while the dataset is being processed or has a draft in progress.
    integrity: Not possible while integrity control is active, disable it first.
    attachments: Not possible with line attachments.
    hasFragments: Not possible while datasets are attached to this one, detach them first.
    dependents: Not possible while other datasets use this data, remove these links first.
  applications: "These applications use this dataset, they will show no data:"
  kept: The URL, metadata, attachments, publications and traceability of the dataset are kept. Permissions are kept too, except individually granted operations that do not apply to the new type.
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
  uploading: Envoi du fichier, la fenêtre se ferme une fois le fichier reçu, au début de l'analyse.
  attachment: Document numérique attaché
  lost:
    rest: Les lignes du fichier sont copiées dans le jeu éditable, puis le fichier d'origine est supprimé.
    metaOnly: Toutes les données sont supprimées (lignes, fichiers de données, pièces jointes de lignes, clé d'API en lecture, historique des lignes). Cette opération est définitive.
  notInBin: Les données supprimées ne passent pas par la corbeille, elles ne pourront pas être restaurées.
  blocking: "Ces jeux de données utilisent les données de ce jeu :"
  refusal:
    unsupported: Ce changement n'est pas possible.
    notFinalized: Impossible pendant le traitement du jeu de données ou avec un brouillon en cours.
    integrity: Impossible tant que le contrôle d'intégrité est actif, désactivez-le d'abord.
    attachments: Impossible avec des pièces jointes de lignes.
    hasFragments: Impossible tant que des jeux de données sont rattachés à celui-ci, détachez-les d'abord.
    dependents: Impossible tant que d'autres jeux de données utilisent ces données, retirez d'abord ces liens.
  applications: "Ces applications utilisent ce jeu de données, elles n'afficheront plus de données :"
  kept: L'URL, les métadonnées, les pièces jointes, les publications et la traçabilité du jeu de données sont conservées. Les permissions aussi, sauf les opérations accordées une à une qui ne s'appliquent pas au nouveau type.
  cancel: Annuler
  confirm: Confirmer
  successMsg: Le type du jeu de données a changé
  errorMsg: Échec du changement de type du jeu de données
</i18n>

<script setup lang="ts">
import type { DatasetType, DatasetTypeChangeRefusal } from '@data-fair/data-fair-shared/permissions/operations.ts'
import { mdiAlert } from '@mdi/js'
import { datasetContext, datasetTypeOf, datasetTypeTargets, datasetTypeChangeRefusal } from '@data-fair/data-fair-shared/permissions/operations.ts'
import { useFileUpload } from '~/composables/dataset/file-upload'
import { appendDatasetFileParams, datasetFileParamsBody, datasetRestParamsBody, newDatasetFileParams, newDatasetRestParams } from '~/utils/dataset-params'

type Dependent = { id: string, title: string }

const props = defineProps<{
  dataset: { id: string, isMetaOnly?: boolean, isRest?: boolean, isVirtual?: boolean }
  nbFragments: number
  binActive?: boolean
}>()

const emit = defineEmits<{
  changed: []
}>()

const { t, locale } = useI18n()
const { sendUiNotif } = useUiNotif()

const showDialog = defineModel<boolean>({ default: false })
const from = computed(() => datasetTypeOf(datasetContext(props.dataset as any)) ?? 'metaOnly')
const targets = computed(() => datasetTypeTargets(datasetContext(props.dataset as any)))
const target = ref<DatasetType | null>(null)
const fileParams = ref(newDatasetFileParams())
const restParams = ref(newDatasetRestParams())
const upload = useFileUpload(locale)
const lost = computed(() => target.value && from.value !== 'metaOnly' ? t('lost.' + target.value) : null)

// only what the user can see is listed, the API also refuses for datasets hidden from them
const dependents = ref<{ virtualParents: Dependent[], masterDataConsumers: Dependent[], applications: Dependent[] }>({ virtualParents: [], masterDataConsumers: [], applications: [] })
const dependentsFetch = useAsyncAction(async () => {
  const query = { size: 100, select: 'id,title' }
  const [virtualParents, masterDataConsumers, applications] = await Promise.all([
    $fetch<{ results: Dependent[] }>('datasets', { query: { ...query, children: props.dataset.id } }),
    $fetch<{ results: Dependent[] }>('datasets', { query: { ...query, services: 'dataset:' + props.dataset.id } }),
    $fetch<{ results: Dependent[] }>('applications', { query: { ...query, dataset: props.dataset.id } })
  ])
  dependents.value = { virtualParents: virtualParents.results, masterDataConsumers: masterDataConsumers.results, applications: applications.results }
})

const refusals = computed(() => {
  const related = { fragments: props.nbFragments, virtualParents: dependents.value.virtualParents.length, masterDataConsumers: dependents.value.masterDataConsumers.length }
  const result: Partial<Record<DatasetType, DatasetTypeChangeRefusal>> = {}
  for (const type of targets.value) {
    const refusal = datasetTypeChangeRefusal(props.dataset as any, type, related)
    if (refusal) result[type] = refusal
  }
  return result
})

watch(showDialog, async (val) => {
  if (!val) return
  target.value = null
  fileParams.value = newDatasetFileParams()
  restParams.value = newDatasetRestParams()
  if (targets.value.includes('metaOnly')) await dependentsFetch.execute()
  const available = targets.value.filter(type => !refusals.value[type])
  if (available.length === 1 && !target.value) target.value = available[0]
})

const canConfirm = computed(() => !!target.value && !refusals.value[target.value] && !dependentsFetch.loading.value && (target.value !== 'file' || !!fileParams.value.file))

const changeType = useAsyncAction(
  async () => {
    const url = `${$apiPath}/datasets/${props.dataset.id}/type`
    if (target.value === 'file') {
      const formData = new FormData()
      appendDatasetFileParams(formData, fileParams.value)
      formData.append('body', JSON.stringify({ type: 'file', ...datasetFileParamsBody(fileParams.value) }))
      if (!await upload.post(url, formData)) return
    } else if (target.value === 'rest') {
      const { schema, attachmentsAsImage, rest } = datasetRestParamsBody(restParams.value, t('attachment'))
      // a file dataset keeps its own columns
      const body = from.value === 'metaOnly' ? { schema, attachmentsAsImage, rest } : { rest }
      await $fetch(url, { method: 'POST', body: { type: 'rest', ...body } })
    } else {
      await $fetch(url, { method: 'POST', body: { type: target.value } })
    }
    showDialog.value = false
    emit('changed')
    sendUiNotif({ type: 'success', msg: t('successMsg') })
  },
  {
    error: t('errorMsg')
  }
)
</script>

<template>
  <v-stepper
    v-model="currentStep"
    class="bg-background"
    flat
  >
    <v-stepper-header class="bg-surface">
      <v-stepper-item
        :value="1"
        :complete="!!currentDataset"
        :color="currentStep === 1 ? 'primary' : ''"
        :icon="mdiDatabase"
        :title="t('stepDataset')"
        :subtitle="currentDataset ? truncateMiddle(currentDataset.title, 26, 4, '...') : undefined"
        editable
      />

      <!-- FILE steps -->
      <template v-if="!!currentDataset?.file">
        <v-divider />
        <v-stepper-item
          :value="2"
          :complete="!!fileParams.file"
          :color="currentStep === 2 ? 'primary' : ''"
          :icon="mdiPaperclip"
          :title="t('stepFile')"
          :subtitle="fileParams.file ? truncateMiddle(fileParams.file.name, 26, 4, '...') : undefined"
          editable
        />
        <v-divider />

        <v-stepper-item
          :value="3"
          :complete="!!imported"
          :editable="!!fileParams.file"
          :color="currentStep === 3 ? 'primary' : ''"
          :icon="mdiCheckAll"
          :title="t('stepAction')"
        />
        <v-divider />

        <v-stepper-item
          :value="4"
          :editable="!!imported"
          :title="t('stepReview')"
          color="primary"
        />
      </template>

      <!-- REST steps -->
      <template v-if="currentDataset?.isRest">
        <v-divider />
        <v-stepper-item
          :value="2"
          :editable="!!currentDataset"
          :color="currentStep === 2 ? 'primary' : ''"
          :icon="mdiTable"
          :title="t('editTable')"
        />
      </template>

      <v-btn
        v-if="currentDataset && $uiConfig.openapiViewerIntegration && currentDatasetStore?.can('readApiDoc').value"
        :icon="mdiCog"
        :href="apiDocHref"
        :title="t('apiDocBtn')"
        target="_blank"
        variant="text"
        size="small"
        color="primary"
        class="mr-4"
      />
    </v-stepper-header>

    <v-stepper-window :class="{ 'ma-0': currentDataset?.isRest }">
      <v-stepper-window-item :value="1">
        <dataset-select-cards
          v-if="!initialFetch"
          v-model="selectedDataset"
          :extra-params="datasetsFilter"
        />
      </v-stepper-window-item>

      <dataset-store-provider
        v-if="currentDatasetId"
        :id="currentDatasetId"
        :key="currentDatasetId"
        ref="dataset-store-provider"
        v-slot="{ datasetStore }"
        :journal="!selectedDataset?.isRest"
        :task-progress="!selectedDataset?.isRest"
        html="vuetify"
        watch
        draft-mode
      >
        <v-alert
          v-if="currentDataset && missingPermissions.length"
          variant="outlined"
          type="error"
          class="ma-4"
        >
          {{ t('missingPermissions') }}
          <ul
            style="list-style-type: disc;"
          >
            <li
              v-for="p of missingPermissions"
              :key="p"
            >
              {{ t('permissions.' + p) }}
            </li>
          </ul>
        </v-alert>

        <template v-else>
          <!-- FILE steps -->
          <template v-if="currentDataset?.file">
            <v-stepper-window-item
              :value="2"
              class="pa-6"
            >
              <p class="mb-3">
                {{ t('loadMainFile') }}
              </p>
              <dataset-file-params
                v-model="fileParams"
                :with-attachments="!!digitalDocumentField"
              />
              <p
                v-if="digitalDocumentField"
                class="text-body-medium mt-2"
              >
                {{ t('attachmentsMsg2') }}
              </p>
              <v-btn
                :disabled="!fileParams.file"
                class="mt-4"
                color="primary"
                @click="currentStep += 1"
              >
                {{ t('continue') }}
              </v-btn>

              <h3
                class="text-title-large mt-4"
              >
                {{ t('formats') }}
              </h3>
              <dataset-file-formats />
            </v-stepper-window-item>

            <v-stepper-window-item
              :value="3"
              class="pa-6"
            >
              <template v-if="fileParams.file">
                <p class="mb-3">
                  {{ t('updateMsg') }}
                </p>
                <div
                  v-if="updateDataset.loading.value"
                  class="d-flex align-center my-3"
                  style="max-width: 600px;"
                >
                  <file-upload-progress
                    :percent="upload.percent.value"
                    :total="upload.progress.value.total"
                    class="flex-grow-1"
                  />
                  <v-btn
                    :icon="mdiCancel"
                    :title="t('cancel')"
                    color="warning"
                    density="compact"
                    class="ml-2"
                    @click="upload.cancel()"
                  />
                </div>
                <v-btn
                  :disabled="updateDataset.loading.value"
                  color="primary"
                  @click="updateDataset.execute()"
                >
                  {{ t('update') }}
                </v-btn>
              </template>
            </v-stepper-window-item>

            <v-stepper-window-item :value="4">
              <template v-if="imported">
                <div class="mx-4 mb-4">
                  <journal-view
                    v-if="datasetStore.journal.value"
                    :journal="datasetStore.journal.value"
                    :after="imported"
                    :task-progress="datasetStore.taskProgress.value"
                    type="dataset"
                  />
                </div>
                <v-alert
                  v-if="draftCancelledEvent"
                  type="error"
                  variant="outlined"
                  class="mx-4"
                >
                  {{ t('draftCancelled') }}
                  <template #append>
                    <v-btn
                      color="warning"
                      variant="flat"
                      @click="currentStep = 2"
                    >
                      {{ t('changeFile') }}
                    </v-btn>
                  </template>
                </v-alert>
                <v-card
                  v-else-if="datasetStore.dataset.value?.finalizedAt && imported < datasetStore.dataset.value?.finalizedAt"
                  class="mx-4 mb-4 pt-1"
                >
                  <dataset-table
                    :height="Math.max(500, height - 360)"
                  />
                </v-card>
              </template>
              <workflow-attachments class="mx-4" />
            </v-stepper-window-item>
          </template>

          <!-- REST steps -->
          <template v-if="datasetStore.dataset.value?.isRest">
            <v-stepper-window-item
              :value="2"
              class="pt-4 bg-surface"
            >
              <dataset-table
                :edit="true"
                :own-lines="ownLinesMode"
                :height="height - 140"
              />
            </v-stepper-window-item>
          </template>
        </template>
      </dataset-store-provider>
    </v-stepper-window>
  </v-stepper>
</template>

<i18n lang="yaml">
en:
  updateDataset: Update a dataset
  choseType: What update action do you wish to perform ?
  home: Home
  type_file: Replace a file
  type_desc_file: Load a file among the many supported formats and replace an existing file.
  type_rest: Contribute to an editable file
  type_desc_rest: Create, update and delete lines. You can also load a file to update multiple lines.
  selectDataset: Select a dataset
  stepFile: File
  stepDataset: Dataset
  stepAction: Confirmation
  stepReview: Review
  continue: Continue
  cancel: Cancel
  loadMainFile: Load the main data file
  formats: Supported formats
  attachmentsMsg2: The main data file must have a column that contains paths of the attachments in the archive.
  updateMsg: After submitting you will be be able to review the changes and you will be warned if there is an incompatibility.
  update: Update
  editTable: Edit lines
  missingPermissions: "You seem to be able to load data on this dataset, but you lack some of the permissions necessary for this page. Missing permissions:"
  permissions:
    readJournal: List the events of the dataset's log
    readLines: Query the dataset's lines
    readOwnLines: Read your own lines of the dataset
  draftCancelled: Your file was rejected. You can fix a structure problem in the file before loading it again, or contact an administrator.
  changeFile: Change file
  apiDocBtn: Access the dataset API documentation - New window
fr:
  updateDataset: Mettre à jour un jeu de données
  choseType: Quelle action de mise à jour souhaitez vous effectuer ?
  home: Accueil
  type_file: Remplacer un fichier
  type_desc_file: Chargez un fichier parmi les nombreux formats supportés et remplacez le fichier d'un jeu de données existant.
  type_rest: Contribuer à un jeu de données éditable
  type_desc_rest: Créez, supprimez et éditez des lignes. Vous pouvez également charger un fichier pour mettre à jour plusieurs lignes à la fois.
  selectDataset: Choisissez un jeu de données
  stepFile: Fichier
  stepDataset: Jeu de données
  stepAction: Confirmation
  stepReview: Résultat
  continue: Continuer
  cancel: Annuler
  loadMainFile: Chargez un fichier de données principal.
  formats: Formats supportés
  attachmentsMsg2: Le fichier principal doit avoir une colonne qui contient les chemins des pièces jointes dans l'archive.
  updateMsg: Après la soumission vous pourrez observer les changements et vous serez averti si il y a un risque d'incompatibilité.
  update: Mettre à jour
  editTable: Édition des lignes
  missingPermissions: "Vous semblez pouvoir charger des données sur ce jeu de données, mais il vous manque une partie des permissions nécessaires au fonctionnement complet de cette page. Permissions manquantes :"
  permissions:
    readJournal: Lister les événements du journal du jeu de données.
    readLines: Requêter les lignes du jeu de données.
    readOwnLines: Lire ses propres lignes du jeu de données.
  draftCancelled: Votre fichier a été rejeté automatiquement. Vous pouvez corriger un problème de structure dans le fichier avant de le charger de nouveau, ou contacter un administrateur.
  changeFile: Changer de fichier
  apiDocBtn: Accéder à la documentation d'API du jeu de données - Nouvelle fenêtre
</i18n>

<script setup lang="ts">
import type { ListedDataset } from '../dataset/select/utils'
import type { DatasetStore } from '~/composables/dataset/dataset-store'
import type DatasetStoreProvider from '~/components/provide/dataset-store-provider.vue'
import truncateMiddle from 'truncate-middle'
import { useFileUpload } from '~/composables/dataset/file-upload'
import { appendDatasetFileParams, newDatasetFileParams } from '~/utils/dataset-params'
import Debug from 'debug'
import { mdiCancel, mdiCheckAll, mdiCog, mdiDatabase, mdiPaperclip, mdiTable } from '@mdi/js'
import { useWindowSize } from '@vueuse/core'

const debug = Debug('workflow-update-dataset')

const props = defineProps({
  datasetParams: { type: Object as () => Record<string, string | undefined>, default: () => {} }
})
const { sendUiNotif } = useUiNotif()
const { t, locale } = useI18n()
const { height } = useWindowSize()

const updated = defineModel<string>('updated')
const currentStep = ref(1)

const fileParams = ref(newDatasetFileParams())

const datasetsFilter = computed(() => ({
  ...props.datasetParams,
  type: 'file,rest',
  can: 'writeData,createLine,postLine,updateLine,createOwnLine,postOwnLine,updateOwnLine'
}))

const selectedDataset = ref<ListedDataset>()
const currentDatasetId = ref<string>()
// back on the page after an upload (?updated=id), reopen the review step of that dataset
let restoredId = updated.value
if (restoredId) currentDatasetId.value = restoredId
watch(selectedDataset, () => {
  debug('selectedDataset', selectedDataset.value)
  if (selectedDataset.value) {
    currentDatasetId.value = selectedDataset.value.id
  }
})
watch(currentStep, () => {
  debug('step change', currentStep.value)
  if (!initialized.value) return
  if (currentStep.value === 1) {
    selectedDataset.value = undefined
    currentDatasetId.value = undefined
    updated.value = undefined
    restoredId = undefined
    imported.value = undefined
  }
})

// the parent window dropped ?updated (e.g. the portal menu opened the page again): start over
watch(updated, (value) => {
  if (!value && currentDatasetId.value) currentStep.value = 1
})

const providerRef = useTemplateRef<typeof DatasetStoreProvider>('dataset-store-provider')
const currentDatasetStore = computed(() => {
  return providerRef.value?.datasetStore as DatasetStore | null
})
const currentDataset = computed(() => currentDatasetStore.value?.dataset?.value)
const initialized = computed((oldValue) => {
  if (oldValue) return true
  return !!currentDataset?.value
})
const initialFetch = false
// a crowd-sourcing contributor holding only manageOwnLines edits their own lines through own/{owner}/*
const ownLinesMode = computed(() => {
  const dataset = currentDataset.value
  if (!dataset?.isRest || !dataset.rest?.lineOwnership) return false
  return !['createLine', 'postLine', 'updateLine'].some(op => dataset.userPermissions.includes(op))
})
const missingPermissions = computed(() => {
  const required = ownLinesMode.value ? ['readOwnLines'] : ['readJournal', 'readLines']
  return required.filter(p => !currentDataset.value?.userPermissions.includes(p))
})
const draftCancelledEvent = computed(() => {
  const importedAt = imported.value
  if (!importedAt) return undefined
  return currentDatasetStore.value?.journal.value?.find(e => e.type === 'draft-cancelled' && imported && e.date > importedAt)
})

watch(currentDataset, (newValue, oldValue) => {
  if (newValue && !oldValue) {
    currentStep.value = newValue.file && newValue.id === restoredId ? 4 : 2
  }
})
// without an upload in this session, the review step shows the last upload found in the journal
watch(() => currentDatasetStore.value?.journal.value, (journal) => {
  if (!journal || imported.value) return
  imported.value = journal.find(e => e.type === 'data-updated')?.date
  if (!imported.value && currentStep.value === 4) currentStep.value = 2
})
const digitalDocumentField = computed(() => currentDatasetStore.value?.digitalDocumentField.value)

const apiDocHref = computed(() => {
  if (!currentDataset.value) return undefined
  const urlType = currentDatasetStore.value?.can('readPrivateApiDoc').value ? 'privateDataset' : 'dataset'
  return `${$sitePath}/openapi-viewer/?drawerLocation=right&urlType=${urlType}&id=${currentDataset.value.id}`
})

const upload = useFileUpload(locale)
const imported = ref<string>()

const updateDataset = useAsyncAction(async () => {
  if (!fileParams.value.file) return
  if (!currentDataset.value) return
  const formData = new FormData()
  appendDatasetFileParams(formData, fileParams.value)
  try {
    const res = await upload.post(`${$apiPath}/datasets/` + currentDataset.value.id, formData, { draft: 'compatibleOrCancel' })
    if (!res) return
    imported.value = res.updatedAt
    updated.value = currentDataset.value.id
    currentStep.value += 1
  } catch (error: any) {
    sendUiNotif({ type: 'error', msg: error.response ? t('importError') : error.message })
  }
})

/*
export default {
  data: () => ({
    ready: false,
    currentStep: 1,
    file: null,
    similarDatasets: null,
    attachment: null,
    uploadProgress: { rate: 0 },
    importing: false,
    imported: false,
    datasetTypes: ['file', 'rest'],
    datasetTypeIcons: {
      file: 'mdi-file-upload',
      rest: 'mdi-all-inclusive'
    },
    datasetType: null,
    datasetsCount: {
      file: null,
      rest: null
    }
  }),
  computed: {
    ...mapState(['accepted']),
    ...mapState('session', ['user']),
    ...mapGetters('session', ['activeAccount']),
    ...mapState('dataset', ['dataset']),
    ...mapGetters('dataset', ['digitalDocumentField']),
  },
  watch: {
    '$route.query.updated' () {
      // updated from parent window
      if (this.dataset && !this.$route.query.updated) window.location.reload()
    }
  },
  async created () {
    this.$store.dispatch('dataset/clear')
    this.$store.dispatch('breadcrumbs', [{ text: this.t('home'), to: '/' }, { text: this.t('updateDataset') }])

    this.datasetsCount.file = (await this.$axios.$get('api/v1/datasets', { params: { size: 0, ...file.valueDatasetsFilter } })).count
    this.datasetsCount.rest = (await this.$axios.$get('api/v1/datasets', { params: { size: 0, ...this.restDatasetsFilter } })).count
    if (this.$route.query.updated) {
      await this.$store.dispatch('dataset/setId', { datasetId: this.$route.query.updated, draftMode: true })
      this.$store.dispatch('dataset/subscribe')
      this.imported = true
      if (this.dataset.isRest) {
        this.datasetType = 'rest'
        this.currentStep = 3
      } else {
        this.datasetType = 'file'
        this.currentStep = (this.dataset && this.digitalDocumentField) ? 6 : 5
      }
    }
    this.ready = true
  },
  methods: {
    async toggleDataset (dataset, nextStep) {
      if (dataset) {
        await this.$store.dispatch('dataset/setId', { datasetId: dataset.id, draftMode: true })
        this.$store.dispatch('dataset/subscribe')
        this.currentStep = nextStep
        if (this.datasetType === 'rest') {
          this.$router.push({ query: { ...this.$route.query, updated: this.dataset.id } })
        }
      } else {
        this.$store.dispatch('dataset/clear')
        if (this.$route.query.updated) {
          const query = { ...this.$route.query }
          delete query.updated
          this.$router.push({ query })
        }
      }
      this.importing = false
      this.imported = false
    },
    async updateDataset () {
      this.cancelSource = this.$axios.CancelToken.source()
      const options = {
        onUploadProgress: (e) => {
          if (e.lengthComputable) {
            this.uploadProgress = {
              loaded: e.loaded,
              total: e.total,
              percent: (e.loaded / e.total) * 100
            }
          }
        },
        cancelToken: this.cancelSource.token,
        params: { draft: true }
      }
      const formData = new FormData()
      formData.append('dataset', file.value)
      if (this.attachment) {
        formData.append('attachments', this.attachment)
      }
      this.importing = true
      try {
        if (file.value.size > 100000) options.params.draft = 'true'
        await this.$axios.$post('api/v1/datasets/' + this.dataset.id, formData, options)
        this.imported = true
        this.currentStep += 1
        this.$router.push({ query: { ...this.$route.query, updated: this.dataset.id } })
      } catch (error) {
        const status = error.response && error.response.status
        if (status === 413) {
          eventBus.$emit('notification', { type: 'error', msg: this.t('fileTooLarge') })
        } else {
          eventBus.$emit('notification', { error, msg: this.t('importError') })
        }
        this.importing = false
      }
    },
    cancel () {
      if (this.cancelSource) this.cancelSource.cancel(this.t('cancelled'))
    }
  }
} */
</script>

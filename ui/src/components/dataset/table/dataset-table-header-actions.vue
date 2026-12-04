<template>
  <v-btn-group
    :elevation="selectedResults.length >= 2 ? 4 : 0"
    density="compact"
  >
    <template v-if="canBulkLines && results.length >= 2">
      <v-btn
        v-if="selectedResults.length"
        :title="t('unselectAllLines')"
        :size="dense ? 'md' : 'large'"
        :icon="selectedResults.length === results.length ? mdiCheckboxMarked : mdiMinusBox"
        :disabled="saving"
        tabindex="-1"
        color="primary"
        variant="text"
        @click="selectedResults = []"
      />
      <v-btn
        v-else
        :key="'header-actions-check2-' + h"
        :size="dense ? 'md' : 'large'"
        :title="t('selectAllLines', {nbLines: results.length})"
        :icon="mdiCheckboxBlankOutline"
        :disabled="saving"
        tabindex="-1"
        variant="text"
        @click="selectedResults = [...results]"
      />
    </template>
    <template v-if="selectedResults.length >=2">
      <v-btn
        v-if="canBulkLines"
        :size="dense ? 'md' : 'large'"
        :title="t('deleteAllLines', {nbLines: selectedResults.length})"
        :icon="mdiTrashCanOutline"
        :disabled="saving"
        tabindex="-1"
        color="warning"
        variant="text"
        @click="deletingResults = [...selectedResults]; deleteSelectedResultsDialog = true;"
      />
      <v-btn
        v-if="canBulkLines"
        :icon="mdiPencil"
        :size="dense ? 'md' : 'large'"
        :title="t('editAllLines', {nbLines: selectedResults.length})"
        :disabled="saving"
        tabindex="-1"
        variant="text"
        @click="showEditSelectedResultsDialog.execute()"
      />
    </template>
    <template v-else>
      <v-btn
        v-if="canCreateLine"
        :icon="mdiPlusCircle"
        :size="dense ? 'md' : 'large'"
        :title="t('addLine')"
        :disabled="saving"
        tabindex="-1"
        variant="text"
        color="primary"
        @click="addLineDialog = true"
      />
      <dataset-rest-upload-actions
        v-if="canBulkLines"
      >
        <template #activator="{props: activatorProps, title}">
          <v-btn
            :size="dense ? 'md' : 'large'"
            :title="title"
            v-bind="activatorProps"
            :icon="mdiUpload"
            tabindex="-1"
            variant="text"
            color="primary"
          />
        </template>
      </dataset-rest-upload-actions>
    </template>
  </v-btn-group>

  <v-dialog
    v-model="editSelectedResultsDialog"
    max-width="500"
    persistent
  >
    <v-card :title="t('editAllLines', {nbLines: editingLines?.length})">
      <template v-if="bulkActionResult">
        <v-card-text>
          <dataset-rest-actions-summary :summary="bulkActionResult" />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            color="primary"
            variant="flat"
            @click="editSelectedResultsDialog = false"
          >
            {{ t('ok') }}
          </v-btn>
        </v-card-actions>
      </template>
      <v-form
        v-else
        ref="editSelectedLinesForm"
        v-model="editSelectedLinesValid"
        @keydown.enter="onEnterSubmit($event, saveLinesPatch.execute)"
      >
        <v-card-text>
          <dataset-edit-multiple-lines
            v-if="editSelectedResultsDialog && editingLines?.length"
            v-model="editingLinesPatch"
            :lines="editingLines"
            :selected-cols="selectedCols"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            @click="editSelectedResultsDialog = false"
          >
            {{ t('cancel') }}
          </v-btn>
          <v-btn
            :loading="saveLinesPatch.loading.value"
            :disabled="!editSelectedLinesValid"
            color="primary"
            variant="flat"
            @click="saveLinesPatch.execute()"
          >
            {{ t('save') }}
          </v-btn>
        </v-card-actions>
      </v-form>
    </v-card>
  </v-dialog>

  <v-dialog
    v-model="deleteSelectedResultsDialog"
    max-width="500"
    persistent
  >
    <v-card :title="t('deleteAllLines', {nbLines: deletingResults?.length})">
      <template v-if="bulkActionResult">
        <v-card-text>
          <dataset-rest-actions-summary :summary="bulkActionResult" />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            color="primary"
            variant="flat"
            @click="deleteSelectedResultsDialog = false"
          >
            {{ t('ok') }}
          </v-btn>
        </v-card-actions>
      </template>
      <template v-else>
        <v-card-text>
          <v-alert
            :value="true"
            type="warning"
          >
            {{ t('deleteAllLinesWarning') }}
          </v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            @click="deleteSelectedResultsDialog = false"
          >
            {{ t('cancel') }}
          </v-btn>
          <v-btn
            :loading="deleteLines.loading.value"
            color="warning"
            variant="flat"
            @click="deleteLines.execute()"
          >
            {{ t('delete') }}
          </v-btn>
        </v-card-actions>
      </template>
    </v-card>
  </v-dialog>

  <v-dialog
    v-model="addLineDialog"
    max-width="800"
    persistent
  >
    <v-card :title="t('addLine')">
      <v-form
        ref="addLineForm"
        v-model="addLineValid"
        @keydown.enter="onEnterSubmit($event, addLine.execute)"
      >
        <v-card-text>
          <dataset-edit-line-form
            v-model="newLine"
            :loading="addLine.loading.value"
            :extension="true"
            :owner="!ownLines"
            :data-title="t('addLine')"
            prefix-name="editLine_"
            @on-file-upload="(f: File) => {file = f}"
          />
        </v-card-text>
      </v-form>
      <v-card-actions>
        <v-spacer />
        <v-btn
          @click="addLineDialog = false"
        >
          {{ t('cancel') }}
        </v-btn>
        <v-btn
          :disabled="!addLineValid"
          :loading="addLine.loading.value"
          color="primary"
          variant="flat"
          @click="addLine.execute()"
        >
          {{ t('save') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<i18n lang="yaml">
  en:
    cancel: Cancel
    delete: Delete
    save: Save
    ok: Ok
    addLine: Add a line
    selectAllLines: Select the {nbLines} lines
    unselectAllLines: Deselect all lines
    deleteAllLines: Delete the {nbLines} selected lines
    deleteAllLinesWarning: Warning, the data from these lines will be lost permanently
    editAllLines: Edit the {nbLines} selected lines
  fr:
    cancel: Annuler
    delete: Supprimer
    save: Enregistrer
    ok: Ok
    addLine: Ajouter une ligne
    selectAllLines: Sélectionner les {nbLines} lignes
    unselectAllLines: Désélectionner toutes les lignes
    deleteAllLines: Supprimer les {nbLines} lignes sélectionnées
    deleteAllLinesWarning: Attention, la donnée de ces lignes sera perdue définitivement.
    editAllLines: Éditer les {nbLines} lignes sélectionnées
</i18n>

<script setup lang="ts">
import type { VForm } from 'vuetify/components'
import type { RestActionsSummary } from '#api/types'
import type { ExtendedResult } from '~/composables/dataset/lines'
import { mdiCheckboxBlankOutline, mdiCheckboxMarked, mdiMinusBox, mdiPencil, mdiTrashCanOutline, mdiPlusCircle, mdiUpload } from '@mdi/js'
import useDatasetEdition from './use-dataset-edition'

defineProps({
  results: { type: Object as () => ExtendedResult[], required: true },
  dense: { type: Boolean, default: false },
  selectedCols: { type: Array as () => string[], required: true }
})

// canCreate/canBulk are resolved by the edition store to the own-lines classes in own-lines mode;
// routeBase carries the own/{owner} prefix so bulk reads hit the same owner-scoped route as the writes
const { selectedResults, bulkLines, saveLine, saving, addLineTrigger, lineDialog, canCreate: canCreateLine, canBulk: canBulkLines, routeBase, ownLines } = useDatasetEdition()

watch(addLineTrigger, (v) => {
  if (v) {
    addLineDialog.value = true
    addLineTrigger.value = false
  }
})

const { jsonSchemaFetch, restDataset } = useDatasetStore()
const session = useSession()
const { t } = useI18n()

if (!jsonSchemaFetch.initialized.value) jsonSchemaFetch.refresh()

const deleteSelectedResultsDialog = ref(false)

// when a bulk operation reports per-line errors we keep its summary to display in place of
// the dialog form, instead of closing the dialog as if everything went fine
const bulkActionResult = ref<RestActionsSummary>()

const deletingResults = ref<ExtendedResult[]>()
const deleteLines = useAsyncAction(async () => {
  if (!deletingResults.value?.length) return
  const summary = await bulkLines(deletingResults.value.map(line => ({ _id: line._id, _action: 'delete' })))
  if (summary.nbErrors) bulkActionResult.value = summary
  else deleteSelectedResultsDialog.value = false
})

const showEditSelectedResultsDialog = useAsyncAction(async () => {
  editingLines.value = await $fetch<{ results: Record<string, any>[] }>(`${routeBase.value}/lines`, {
    params: {
      arrays: true,
      _id_in: selectedResults.value.map(r => r._id).join(','),
      size: 10000
    }
  }).then(r => r.results)
  editSelectedResultsDialog.value = true
})

const editingLines = ref<Record<string, any>[]>()
const editSelectedResultsDialog = ref(false)
// reset the kept bulk-operation summary whenever either bulk dialog is opened or closed
watch([editSelectedResultsDialog, deleteSelectedResultsDialog], () => { bulkActionResult.value = undefined })
const editSelectedLinesForm = ref<VForm>()
const editSelectedLinesValid = ref(false)
const editingLinesPatch = ref({})
const saveLinesPatch = useAsyncAction(async () => {
  await editSelectedLinesForm.value?.validate()
  if (!editSelectedLinesValid.value) return
  if (!editingLines.value?.length) return
  const summary = await bulkLines(editingLines.value.map(result => ({ ...editingLinesPatch.value, _id: result._id, _action: 'patch' })))
  if (summary.nbErrors) bulkActionResult.value = summary
  else editSelectedResultsDialog.value = false
})

const addLineDialog = ref(false)
const addLineValid = ref(false)
// The add dialog's half of the shared state the table publishes to the assistant.
watch([addLineDialog, addLineValid], () => {
  if (!addLineDialog.value) {
    if (lineDialog.value?.mode === 'add') lineDialog.value = null
    return
  }
  lineDialog.value = { mode: 'add', valid: addLineValid.value }
}, { immediate: true })
const addLineForm = ref<VForm>()
const newLine = ref({})
const file = ref<File>()
watch(addLineDialog, () => {
  if (!addLineDialog.value) return
  // a new line belongs by default to the active account, the same owner its own-lines view filters on
  const account = session.account.value
  newLine.value = !ownLines.value && restDataset.value?.rest?.lineOwnership && account
    ? { _owner: `${account.type}:${account.id}` + (account.department ? `:${account.department}` : '') }
    : {}
  file.value = undefined
})
const addLine = useAsyncAction(async () => {
  await addLineForm.value?.validate()
  if (!addLineValid.value) return
  await saveLine(newLine.value, file.value)
  addLineDialog.value = false
})

const onEnterSubmit = (e: KeyboardEvent, action: () => void) => {
  const target = e.target as HTMLElement | null
  if (target?.tagName !== 'INPUT' || e.isComposing) return
  e.preventDefault()
  action()
}
</script>

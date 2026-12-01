<template>
  <v-btn-group density="compact">
    <template v-if="canBulkLines">
      <v-btn
        v-if="selectedResults.some(r => r._id === result._id)"
        :title="t('unselectLine')"
        :size="dense ? 'md' : 'large'"
        :icon="mdiCheckboxMarked"
        :disabled="saving"
        tabindex="-1"
        color="primary"
        variant="text"
        @click="selectedResults = selectedResults.filter(r => r !== result)"
      />
      <v-btn
        v-else
        :size="dense ? 'md' : 'large'"
        :title="t('selectLine')"
        :icon="mdiCheckboxBlankOutline"
        :disabled="saving"
        tabindex="-1"
        variant="text"
        @click="selectedResults.push(result)"
      />
    </template>
    <v-btn
      v-if="canDeleteLine"
      :size="dense ? 'md' : 'large'"
      :title="t('deleteLine')"
      :icon="mdiTrashCanOutline"
      :disabled="saving"
      tabindex="-1"
      color="warning"
      variant="text"
      @click="emit('delete')"
    />
    <v-btn
      v-if="canUpdateLine"
      :icon="mdiPencil"
      :size="dense ? 'md' : 'large'"
      :title="t('editLine')"
      :disabled="saving"
      tabindex="-1"
      variant="text"
      @click="emit('edit')"
    />
  </v-btn-group>
</template>

<i18n lang="yaml">
  fr:
    editLine: Éditer une ligne
    deleteLine: Supprimer une ligne
    selectLine: Sélectionner la ligne
    unselectLine: Désélectionner la ligne
  en:
    editLine: Edit a line
    deleteLine: Delete a line
    selectLine: Select the line
    unselectLine: Deselect the line
</i18n>

<script setup lang="ts">
import { mdiCheckboxBlankOutline, mdiCheckboxMarked, mdiPencil, mdiTrashCanOutline } from '@mdi/js'
import { type ExtendedResult } from '~/composables/dataset/lines'
import useDatasetEdition from './use-dataset-edition'

defineProps({
  result: { type: Object as () => ExtendedResult, required: true },
  dense: { type: Boolean, default: false }
})

const emit = defineEmits(['edit', 'delete'])

const selectedResults = defineModel<ExtendedResult[]>('selected-results', { default: () => [] })

const { t } = useI18n()
// canDelete/canUpdate/canBulk are resolved by the edition store to the own-lines classes when the
// table runs in own-lines mode, so the row buttons appear for a plain manageOwnLines holder too
const { saving, canUpdate: canUpdateLine, canDelete: canDeleteLine, canBulk: canBulkLines } = useDatasetEdition()
</script>

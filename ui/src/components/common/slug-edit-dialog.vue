<template>
  <div>
    <v-btn
      v-if="canEdit"
      :prepend-icon="mdiPencil"
      color="primary"
      variant="flat"
      class="mb-4"
      @click="open"
    >
      {{ t('editSlug') }}
    </v-btn>

    <v-dialog
      v-model="showDialog"
      max-width="500"
    >
      <v-card :title="t('editSlug')">
        <v-card-text>
          <v-alert
            type="warning"
            variant="outlined"
            class="mb-4"
          >
            {{ t('slugWarning') }}
          </v-alert>
          <v-text-field
            v-model="newSlug"
            :label="t('newSlug')"
            :rules="[val => !!val || t('required'), val => !!val?.match(slugRegex) || t('invalidSlug')]"
            variant="outlined"
            density="compact"
            autofocus
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            @click="showDialog = false"
          >
            {{ t('cancel') }}
          </v-btn>
          <v-btn
            :disabled="newSlug === slug || !newSlug || !newSlug.match(slugRegex)"
            color="warning"
            variant="flat"
            @click="confirmSlug"
          >
            {{ t('validate') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<i18n lang="yaml">
en:
  editSlug: Edit publication identifier
  slugWarning: "This unique and readable id is used in portal pages URLs, data APIs, etc. Warning: if you modify it you can break existing links and applications. You can only use lowercase unaccented letters, digits and hyphens."
  newSlug: New publication identifier
  required: Required field
  invalidSlug: Lowercase unaccented letters, digits and hyphens only, without a hyphen at the start or the end
  cancel: Cancel
  validate: Validate
fr:
  editSlug: Modifier l'identifiant de publication
  slugWarning: Cet identifiant unique et lisible est utilisé dans les URLs de pages de portails, d'APIs de données, etc. Attention, si vous le modifiez vous pouvez casser des liens et des applications existantes. Vous ne pouvez utiliser que des lettres minuscules non accentuées, des chiffres et des tirets.
  newSlug: Nouvel identifiant de publication
  required: Champ requis
  invalidSlug: Lettres minuscules non accentuées, chiffres et tirets uniquement, sans tiret au début ni à la fin
  cancel: Annuler
  validate: Valider
</i18n>

<script setup lang="ts">
import { mdiPencil } from '@mdi/js'

const props = defineProps<{
  slug: string
  canEdit: boolean
}>()

const emit = defineEmits<{
  (e: 'update:slug', value: string): void
}>()

const { t } = useI18n()

const slugRegex = /^[a-z0-9]{1}[a-z0-9_-]*[a-z0-9]{1}$/
const showDialog = ref(false)
const newSlug = ref('')

const open = () => {
  newSlug.value = props.slug
  showDialog.value = true
}

const confirmSlug = () => {
  showDialog.value = false
  emit('update:slug', newSlug.value)
}
</script>

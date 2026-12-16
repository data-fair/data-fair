<template>
  <v-btn-toggle
    v-model="viewMode"
    class="flex-shrink-0"
    variant="outlined"
    color="primary"
    density="compact"
    divided
    mandatory
  >
    <v-btn
      :prepend-icon="mdiViewGrid"
      value="grid"
      class="text-none"
    >
      {{ t('grid') }}
    </v-btn>
    <v-btn
      :prepend-icon="mdiViewList"
      value="list"
      class="text-none"
    >
      {{ t('list') }}
    </v-btn>
  </v-btn-toggle>
</template>

<i18n lang="yaml">
en:
  grid: Cards
  list: List
fr:
  grid: Vignettes
  list: Liste
</i18n>

<script setup lang="ts">
import { mdiViewGrid, mdiViewList } from '@mdi/js'
import type { ViewMode } from '~/composables/use-view-mode'

const viewMode = defineModel<ViewMode>({ required: true })
const { t } = useI18n()
</script>

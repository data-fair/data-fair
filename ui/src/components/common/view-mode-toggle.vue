<template>
  <v-btn-toggle
    v-model="viewMode"
    class="flex-shrink-0"
    density="compact"
    mandatory
  >
    <v-btn
      :icon="mdiViewGrid"
      :title="t('grid')"
      value="grid"
    />
    <v-btn
      :icon="mdiViewList"
      :title="t('list')"
      value="list"
    />
  </v-btn-toggle>
</template>

<i18n lang="yaml">
en:
  grid: Cards view
  list: List view
fr:
  grid: Vue en cartes
  list: Vue en liste
</i18n>

<script setup lang="ts">
import { mdiViewGrid, mdiViewList } from '@mdi/js'
import type { ViewMode } from '~/composables/use-view-mode'

const viewMode = defineModel<ViewMode>({ required: true })
const { t } = useI18n()
</script>

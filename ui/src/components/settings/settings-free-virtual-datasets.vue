<template>
  <div>
    <settings-free-virtual-datasets-grant
      v-for="(grant, i) in grants ?? []"
      :key="i"
      :model-value="grant"
      :owner="owner"
      @update:model-value="(value: Grant) => grants = (grants ?? []).map((g, j) => j === i ? value : g)"
      @remove="grants = (grants ?? []).filter((_, j) => j !== i)"
    />
    <v-btn
      :prepend-icon="mdiPlus"
      variant="text"
      color="admin"
      class="mt-2"
      @click="grants = [...(grants ?? []), { id: '', all: true }]"
    >
      {{ t('addGrant') }}
    </v-btn>
  </div>
</template>

<i18n lang="yaml">
en:
  addGrant: Add an organization
fr:
  addGrant: Ajouter une organisation
</i18n>

<script setup lang="ts">
import type { Settings } from '#api/types'
import type { AccountKeys } from '@data-fair/lib-vue/session.js'
import { mdiPlus } from '@mdi/js'

type Grant = NonNullable<Settings['freeVirtualDatasets']>[number]

const grants = defineModel<Settings['freeVirtualDatasets']>()
defineProps<{ owner: AccountKeys }>()

const { t } = useI18n()
</script>

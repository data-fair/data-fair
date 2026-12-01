<template>
  <df-layout-fetch-error
    v-if="store.applicationFetch.error.value"
    :error="store.applicationFetch.error.value"
    :back-label="t('backToApplications')"
    back-to="/applications"
  />
  <router-view v-else />
</template>

<i18n lang="yaml">
fr:
  backToApplications: Retour aux applications
en:
  backToApplications: Back to applications
</i18n>

<script setup lang="ts">
import { provideApplicationStore } from '~/composables/application/application-store'

const { t } = useI18n()
const props = defineProps<{ id: string }>()
const store = provideApplicationStore(props.id)
</script>

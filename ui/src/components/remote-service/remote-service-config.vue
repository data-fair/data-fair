<template>
  <v-container
    v-if="remoteService"
  >
    <v-select
      v-model="remoteService.server"
      :items="remoteService.apiDoc?.servers"
      :label="t('server')"
      item-value="url"
      item-title="description"
      class="mb-4"
    />

    <v-text-field
      v-if="remoteService.apiKey"
      v-model="remoteService.apiKey.value"
      :label="t('apiKey')"
      class="mb-4"
    />

    <!-- Read only, updating can cause problems and confusion.
    For example the POST _default_services will crash because it will create duplicates -->
    <v-text-field
      v-model="remoteService.url"
      :disabled="true"
      :label="t('url')"
    />
  </v-container>
</template>

<i18n lang="yaml">
en:
  server: Server
  apiKey: API key
  url: Update URL
fr:
  server: Serveur
  apiKey: Clé d'API
  url: URL de mise à jour
</i18n>

<script setup lang="ts">
import type { RemoteService } from '#api/types'

const remoteService = defineModel<RemoteService>()

const { t } = useI18n()
</script>

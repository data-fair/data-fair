<template>
  <template v-if="extra">
    <d-frame
      v-if="iframeUrl"
      :id="`admin-extra-${route.params.id}`"
      :src="iframeUrl"
      :adapter.prop="stateChangeAdapter"
      class="fill-height"
      resize="no"
      sync-params
      sync-path
      emit-iframe-messages
      @message="onMessage"
      @iframe-message="onMessage"
      @notif="(e: any) => sendUiNotif(frameNotifArg(e.detail))"
    />
  </template>
  <v-container v-else>
    <v-alert type="error">
      {{ t('unknownPage', { id: route.params.id }) }}
    </v-alert>
  </v-container>
</template>

<i18n lang="yaml">
en:
  unknownPage: Unknown page {id}
fr:
  unknownPage: Page inconnue {id}
</i18n>

<script setup lang="ts">
import { useDFramePage } from '~/composables/layout/use-d-frame-page'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'

const { t } = useI18n()
const route = useRoute<'/admin-extra/[id]'>()
const { sendUiNotif } = useUiNotif()
const { stateChangeAdapter, onMessage } = useDFramePage()
const breadcrumbs = useBreadcrumbs()

const extra = computed(() => {
  return $uiConfig.extraAdminNavigationItems.find((e: any) => e.id === route.params.id)
})

const iframeUrl = computed(() => {
  if (!extra.value?.iframe) return null
  return new URL(extra.value.iframe, window.location.href).href
})

onMounted(() => {
  if (extra.value) {
    breadcrumbs.receive({ breadcrumbs: [{ text: extra.value.title || route.params.id as string }] })
  }
})
</script>

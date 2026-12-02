<template>
  <d-frame
    id="api-doc"
    :src="`${$sitePath}/openapi-viewer/?drawerLocation=right&urlType=general`"
    :adapter.prop="stateChangeAdapter"
    class="fill-height"
    resize="no"
    sync-params
    emit-iframe-messages
    @message="onMessage"
    @iframe-message="onMessage"
    @notif="(e: any) => sendUiNotif(frameNotifArg(e.detail))"
  />
</template>

<i18n lang="yaml">
en:
  apiDoc: API Documentation
fr:
  apiDoc: Documentation d'API
</i18n>

<script setup lang="ts">
import { useDFramePage } from '~/composables/layout/use-d-frame-page'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'

const { t } = useI18n()
const { sendUiNotif } = useUiNotif()
const { stateChangeAdapter, onMessage } = useDFramePage()

const breadcrumbs = useBreadcrumbs()
breadcrumbs.receive({ breadcrumbs: [{ text: t('apiDoc') }] })
</script>

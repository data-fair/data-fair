<template>
  <!-- synced on the root of events: its notifications and subscriptions pages link to each other -->
  <d-frame
    id="events-notifications"
    :adapter.prop="stateChangeAdapter"
    src="/events/"
    sync-path="/data-fair/"
    class="fill-height"
    resize="no"
    @notif="(e: any) => sendUiNotif(frameNotifArg(e.detail))"
  />
</template>

<i18n lang="yaml">
en:
  notifications: Notifications
fr:
  notifications: Notifications
</i18n>

<script setup lang="ts">
import { useDFramePage } from '~/composables/layout/use-d-frame-page'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'

const { t } = useI18n()
const { sendUiNotif } = useUiNotif()
const { stateChangeAdapter } = useDFramePage()

const breadcrumbs = useBreadcrumbs()
breadcrumbs.receive({ breadcrumbs: [{ text: t('notifications') }] })
</script>

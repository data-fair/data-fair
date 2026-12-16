<template>
  <!-- synced on the root of events: its notifications and subscriptions pages link to each other -->
  <d-frame
    id="events-subscriptions"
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
  subscriptions: My notification subscriptions
fr:
  notifications: Notifications
  subscriptions: Mes abonnements aux notifications
</i18n>

<script setup lang="ts">
import { useDFramePage } from '~/composables/layout/use-d-frame-page'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'

const { t } = useI18n()
const { sendUiNotif } = useUiNotif()
const { stateChangeAdapter } = useDFramePage()

const breadcrumbs = useBreadcrumbs()
breadcrumbs.receive({ breadcrumbs: [{ text: t('notifications'), to: '/notifications' }, { text: t('subscriptions') }] })
</script>

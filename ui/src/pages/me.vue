<template>
  <d-frame
    id="me"
    :src="$sdUrl + '/me?embed=true'"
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
  myAccount: Personal info
fr:
  myAccount: Informations personnelles
</i18n>

<script setup lang="ts">
import { useDFramePage } from '~/composables/layout/use-d-frame-page'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'
import { usePermissions } from '~/composables/use-permissions'

const { t } = useI18n()
const router = useRouter()
const session = useSession()
const { sendUiNotif } = useUiNotif()
const { stateChangeAdapter, onMessage } = useDFramePage()

const { missingSubscription } = usePermissions()

const breadcrumbs = useBreadcrumbs()
breadcrumbs.receive({ breadcrumbs: [{ text: t('myAccount') }] })

onMounted(() => {
  if (missingSubscription.value && session.state.account?.type === 'organization') {
    router.replace('/subscription')
  }
})
</script>

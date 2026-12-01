<template>
  <d-frame
    id="processings"
    :src="$sitePath + '/processings/admin/plugins/'"
    :adapter.prop="stateChangeAdapter"
    class="fill-height"
    resize="no"
    sync-params
    @message="onMessage"
    @iframe-message="onMessage"
    @notif="(e: any) => sendUiNotif(frameNotifArg(e.detail))"
  />
</template>

<script setup lang="ts">
import { useDFramePage } from '~/composables/layout/use-d-frame-page'

const { sendUiNotif } = useUiNotif()
const { stateChangeAdapter, onMessage } = useDFramePage()
</script>

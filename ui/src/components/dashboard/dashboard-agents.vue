<template>
  <!-- hidden once the embed reports that it has nothing to show; until its message arrives the frame loads in place -->
  <v-card
    v-if="!empty"
    data-testid="dashboard-agents"
  >
    <v-card-item>
      <v-card-title
        tag="h2"
        class="d-flex align-center ga-2"
      >
        <v-icon
          :icon="mdiRobotOutline"
          color="primary"
        />
        {{ t('title') }}
      </v-card-title>
    </v-card-item>
    <v-card-text class="py-0">
      <d-frame
        :src="`${$sitePath}/agents/embed/agents-compact`"
        :iframe-title="t('title')"
        resize="yes"
        emit-iframe-messages
        @message="onMessage"
        @iframe-message="onMessage"
        @notif="(e: any) => sendUiNotif(frameNotifArg(e.detail))"
      />
    </v-card-text>
    <!-- the agents page is for organization admins: the other members only get the embed's links to the agents they talk to -->
    <v-card-actions v-if="canAdmin">
      <v-btn
        to="/agents-activity"
        variant="text"
        color="primary"
        block
      >
        {{ t('seeAll') }}
      </v-btn>
    </v-card-actions>
  </v-card>
</template>

<i18n lang="yaml">
fr:
  title: Agents
  seeAll: Voir les agents
en:
  title: Agents
  seeAll: See the agents
</i18n>

<script setup lang="ts">
import { mdiRobotOutline } from '@mdi/js'
import { frameNotifArg } from '~/utils/frame-notif'
import { usePermissions } from '~/composables/use-permissions'

const { t } = useI18n()
const { sendUiNotif } = useUiNotif()
const { canAdmin } = usePermissions()

const empty = ref(false)

// the embed tells whether it lists anything: { type: 'agents-compact', empty }
function onMessage (message: { detail?: any } & Record<string, any>) {
  const detail = message?.detail ?? message
  if (detail?.type === 'agents-compact') empty.value = !!detail.empty
}
</script>

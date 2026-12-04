<template>
  <v-app-bar
    density="compact"
    scroll-behavior="elevate"
    border="b"
    flat
  >
    <!-- Drawer activator on mobile -->
    <v-app-bar-nav-icon
      v-if="user && !lgAndUp"
      :aria-label="t('menu')"
      @click="drawer = !drawer"
    />

    <!-- Logo and title -->
    <div
      :style="lgAndUp ? 'min-width: 256px' : undefined"
      class="d-flex align-center"
    >
      <img
        :src="$uiConfig.brand.logo || defaultLogo"
        alt="Logo"
        class="mx-2"
        style="height: 28px; width: 28px;"
      >
      <span class="text-title-large text-primary font-weight-bold text-no-wrap">
        {{ $uiConfig.brand.title || 'Data Fair' }}
      </span>
    </div>

    <v-divider
      v-if="showBreadcrumbs"
      :inset="!lgAndUp"
      :class="!lgAndUp ? 'ml-2' : undefined"
      vertical
    />

    <v-breadcrumbs
      v-if="showBreadcrumbs"
      :items="breadcrumbItems"
      density="compact"
    >
      <template #item="{ item }">
        <v-breadcrumbs-item
          :to="item.to"
          :href="item.href"
          :disabled="!item.to && !item.href"
          :class="(item.to || item.href) ? 'text-primary' : undefined"
          style="opacity: 0.9;"
        >
          {{ item.title }}
        </v-breadcrumbs-item>
      </template>
    </v-breadcrumbs>

    <v-spacer />

    <v-toolbar-items v-if="$uiConfig.eventsIntegration && user">
      <df-notification-queue
        :events-url="$sitePath + '/events'"
      />
    </v-toolbar-items>
    <df-theme-switcher />
    <df-personal-menu>
      <template #actions-before>
        <v-list-item
          :prepend-icon="mdiInformationOutline"
          to="/me"
        >
          {{ t('myAccount') }}
        </v-list-item>
        <v-list-item
          v-if="$uiConfig.eventsIntegration && !missingSubscription"
          :prepend-icon="mdiBellPlus"
          to="/notifications"
        >
          {{ t('notifications') }}
        </v-list-item>
        <v-divider />
      </template>
    </df-personal-menu>
    <df-agent-chat-toggle
      v-if="showAgentChat"
      size="small"
    />
  </v-app-bar>
</template>

<i18n lang="yaml">
en:
  title: Data Fair
  myAccount: Personal info
  menu: Open the menu
  notifications: Notifications
fr:
  title: Data Fair
  myAccount: Informations personnelles
  menu: Ouvrir le menu
  notifications: Notifications
</i18n>

<script lang="ts" setup>
import type { createBreadcrumbs, BreadcrumbItem } from '~/composables/layout/use-breadcrumbs'
import DfNotificationQueue from '@data-fair/lib-vuetify-events/DfNotificationQueue.vue'
import DfPersonalMenu from '@data-fair/lib-vuetify/personal-menu.vue'
import DfThemeSwitcher from '@data-fair/lib-vuetify/theme-switcher.vue'
import DfAgentChatToggle from '@data-fair/lib-vuetify-agents/DfAgentChatToggle.vue'
import { useDisplay } from 'vuetify'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { computed } from 'vue'
import { mdiInformationOutline, mdiBellPlus } from '@mdi/js'
import { $uiConfig } from '~/context'
import { usePermissions } from '~/composables/use-permissions'
import defaultLogo from '~/assets/logo.svg'

const props = defineProps<{
  breadcrumbs?: ReturnType<typeof createBreadcrumbs>
  showAgentChat?: boolean
}>()

const drawer = defineModel<boolean>('drawer', { required: true })
const { t } = useI18n()
const { user, fullSite } = useSession()
const { missingSubscription } = usePermissions()
const { mdAndUp, lgAndUp } = useDisplay()
const route = useRoute()

// FullSiteInfo type in @data-fair/lib-vue/session.d.ts is incomplete — it omits
// fields like `title` that are present at runtime on window.__PUBLIC_SITE_INFO.
const siteTitle = computed(() => (fullSite.value as { title?: string } | null)?.title)

const showBreadcrumbs = computed(() => {
  if (!user.value) return false
  if (!mdAndUp.value) return false
  if (!props.breadcrumbs) return false
  if (props.breadcrumbs.items.value.length === 0) return false
  if (props.breadcrumbs.routeName.value !== (route.name as string)) return false
  return true
})

function truncate (str: string, maxLen: number): string {
  return str.length > maxLen ? str.slice(0, maxLen) + '…' : str
}

type BreadcrumbRenderItem = {
  title: string
  to?: BreadcrumbItem['to']
  href?: string
}

const breadcrumbItems = computed<BreadcrumbRenderItem[]>(() => {
  if (!props.breadcrumbs) return []
  const items: BreadcrumbRenderItem[] = props.breadcrumbs.items.value.map(item => ({
    title: truncate(item.text, 50),
    to: item.to
  }))
  if (siteTitle.value) {
    items.unshift({ title: 'Data Fair', to: '/' })
    items.unshift({ title: truncate(siteTitle.value, 50), href: '/' })
  }
  return items
})
</script>

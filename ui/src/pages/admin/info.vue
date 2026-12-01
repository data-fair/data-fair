<template>
  <v-container v-if="services">
    <df-agent-chat-action
      v-if="showAgentChat"
      action-id="summarize-releases"
      :visible-prompt="t('summarizeReleasesPrompt')"
      :hidden-context="releasesContext"
      :btn-props="{ text: t('summarizeReleasesBtn'), class: 'mb-4' }"
      :title="t('summarizeReleasesPrompt')"
    />
    <v-btn
      :text="t('refreshStatuses')"
      :loading="statusesLoading"
      color="primary"
      variant="text"
      class="mb-2"
      @click="fetchStatuses"
    />

    <div
      v-for="service of services"
      :key="service.name"
    >
      <h2 class="text-title-large mt-4">
        {{ t('services.' + service.name) }}
      </h2>
      <div class="d-flex flex-wrap align-center ga-2 my-2">
        <v-chip
          :color="statusColor(service)"
          variant="flat"
          size="small"
        >
          {{ t('status.' + statusKey(service)) }}
        </v-chip>
        <v-chip
          v-for="check of statuses[service.name]?.status?.details ?? []"
          :key="check.name"
          :color="checkColors[check.status]"
          variant="outlined"
          size="small"
        >
          {{ check.name }} · {{ check.timeInMs }} ms
        </v-chip>
      </div>
      <v-alert
        v-for="check of (statuses[service.name]?.status?.details ?? []).filter(c => c.status !== 'ok')"
        :key="check.name"
        :type="check.status === 'error' ? 'error' : 'warning'"
        density="compact"
        variant="outlined"
        class="mb-2"
      >
        {{ check.name }} : {{ check.message }}
      </v-alert>
      <v-alert
        v-if="service.error"
        type="error"
      >
        {{ service.error }}
      </v-alert>
      <v-progress-circular
        v-else-if="!service.loaded"
        indeterminate
        size="16"
      />
      <p v-else>
        <img
          v-if="service.version"
          :alt="`Version installée : ${service.version}`"
          :src="`https://img.shields.io/badge/${encodeURIComponent(t('installed') + '-' + service.version.replace(/-/g, '--') + '-green')}`"
          :href="`https://github.com/${service.name}/releases`"
          :title="serviceTitle(service)"
          class="mr-2"
          target="_blank"
        >
        <a
          :href="`https://github.com/${service.name}/releases`"
          target="_blank"
        >
          <img
            alt="Dernière version disponible"
            :src="`https://img.shields.io/github/v/tag/${service.name}?sort=semver&label=${encodeURIComponent(t('available'))}`"
          >
        </a>
      </p>
      <div
        v-if="service.loaded && service.pullRequests"
        class="text-body-medium mt-2"
      >
        <p>
          {{ t('stagingBase') }}
          <a
            :href="`https://github.com/${service.name}/commit/${service.baseCommit}`"
            target="_blank"
          ><code>{{ service.baseCommit?.slice(0, 7) }}</code></a>
        </p>
        <p v-if="!service.pullRequests.length && !service.excludedPullRequests?.length">
          {{ t('stagingDefaultOnly') }}
        </p>
        <ul
          v-if="service.pullRequests.length"
          class="ml-6"
        >
          <li
            v-for="pr of service.pullRequests"
            :key="pr.number"
          >
            <a
              :href="pr.url"
              target="_blank"
            >#{{ pr.number }}</a> {{ pr.title }}
          </li>
        </ul>
        <v-alert
          v-for="pr of service.excludedPullRequests ?? []"
          :key="pr.number"
          type="warning"
          density="compact"
          variant="tonal"
          class="mt-2"
        >
          {{ t(pr.reason === 'workflow-files' ? 'stagingLeftOutWorkflow' : 'stagingLeftOut') }}
          <a
            :href="pr.url"
            target="_blank"
          >#{{ pr.number }}</a> {{ pr.title }}
        </v-alert>
      </div>
    </div>
  </v-container>
</template>

<i18n lang="yaml">
  fr:
    info: Informations sur les services
    installed: installé
    available: disponible
    stagingBase: "Branche par défaut au commit :"
    stagingDefaultOnly: Branche par défaut seule, aucune pull request en recette.
    stagingLeftOut: "Exclue de la recette (conflit, à rebaser) :"
    stagingLeftOutWorkflow: "Exclue de la recette (modifie les workflows GitHub, à valider une fois fusionnée) :"
    summarizeReleasesBtn: Résumer les mises à jour
    refreshStatuses: Rafraîchir les statuts
    status:
      loading: Statut en cours de lecture
      ok: Opérationnel
      warning: Dégradé
      error: En erreur
      unreachable: Statut injoignable
    summarizeReleasesPrompt: Fais un résumé des dernières mises à jour des services avec un focus sur les versions disponibles et non encore déployées.
    services:
      data-fair/data-fair: Data Fair - Back Office
      data-fair/simple-directory: Gestion des comptes
      data-fair/events: Gestion des événements & notifications
      data-fair/catalogs: Gestion des catalogues
      data-fair/processings: Gestion des traitements
      data-fair/portals: Gestion des portails
      data-fair/agents: Gestion des agents IA
      data-fair/metrics: Suivi d'audience
      data-fair/openapi-viewer: Visualisateur de documentation d'API
      data-fair/registry: Registre d'applications et services
  en:
    info: Services information
    installed: installed
    available: available
    stagingBase: "Default branch at commit:"
    stagingDefaultOnly: Default branch only, no pull request on staging.
    stagingLeftOut: "Left out of staging (conflict, needs a rebase):"
    stagingLeftOutWorkflow: "Left out of staging (changes GitHub workflows, to validate once merged):"
    summarizeReleasesBtn: Summarize updates
    refreshStatuses: Refresh statuses
    status:
      loading: Reading status
      ok: Operational
      warning: Degraded
      error: Error
      unreachable: Status unreachable
    summarizeReleasesPrompt: Summarize the latest service updates with a focus on versions that are available but not yet deployed.
    services:
      data-fair/data-fair: Data Fair - Back Office
      data-fair/simple-directory: Accounts management
      data-fair/events: Events & notifications management
      data-fair/catalogs: Catalogs management
      data-fair/processings: Processings management
      data-fair/portals: Portals management
      data-fair/agents: AI agents management
      data-fair/metrics: Audience tracking
      data-fair/openapi-viewer: API documentation viewer
      data-fair/registry: Applications and services registry
  </i18n>

<script setup lang="ts">
import { DfAgentChatAction } from '@data-fair/lib-vuetify-agents'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'
import { useShowAgentChat } from '~/composables/agent/use-show-chat'
import { useAgentServicesInfoTool, useAgentGithubTool } from '~/composables/agent/releases-tools'
import type { ServiceInfo } from '~/composables/agent/releases-tools-logic'

const { t, locale } = useI18n()
const breadcrumbs = useBreadcrumbs()
breadcrumbs.receive({ breadcrumbs: [{ text: t('info') }] })

// TODO: make this list dynamic when we contractualize the secondary services
// replace extra_nav_items and other parameters by simple activation params
type Service = ServiceInfo & { infoUrl: string }
const services = ref<Service[]>([
  { name: 'data-fair/data-fair', infoUrl: '/data-fair/api/v1/admin/info' },
  { name: 'data-fair/simple-directory', infoUrl: '/simple-directory/api/admin/info' }
])

if ($uiConfig.eventsIntegration) {
  services.value.push({ name: 'data-fair/events', infoUrl: '/events/api/admin/info' })
}
if ($uiConfig.catalogsIntegration) {
  services.value.push({ name: 'data-fair/catalogs', infoUrl: '/catalogs/api/admin/info' })
}
if ($uiConfig.processingsIntegration) {
  services.value.push({ name: 'data-fair/processings', infoUrl: '/processings/api/v1/admin/info' })
}
if ($uiConfig.portalsIntegration) {
  services.value.push({ name: 'data-fair/portals', infoUrl: '/portals-manager/api/admin/info' })
}
if ($uiConfig.agentsIntegration) {
  services.value.push({ name: 'data-fair/agents', infoUrl: '/agents/api/admin/info' })
}
if ($uiConfig.metricsIntegration) {
  services.value.push({ name: 'data-fair/metrics', infoUrl: '/metrics/api/admin/info' })
}
if ($uiConfig.openapiViewerIntegration) {
  services.value.push({ name: 'data-fair/openapi-viewer', infoUrl: '/openapi-viewer/api/admin/info' })
}
if ($uiConfig.registryIntegration) {
  services.value.push({ name: 'data-fair/registry', infoUrl: '/registry/api/admin/info' })
}

const showAgentChat = useShowAgentChat()

const releasesContext = `To answer questions about service releases:
1. Call list_services_versions to get each service and its currently installed version. The service name is the GitHub repo slug (owner/repo).
2. For each relevant service, call explore_github with "/repos/{name}/releases?per_page=10" to get recent releases. If a repo has no releases, fall back to "/repos/{name}/tags?per_page=10".
3. Compare the latest available version/tag with the installed version to identify versions that are available but not yet deployed.
4. Summarize the recent updates, focusing on those available-but-not-deployed versions. Respond in the user's language.`

useAgentServicesInfoTool(locale, services)
useAgentGithubTool(locale)

onMounted(async () => {
  for (const service of services.value) {
    try {
      Object.assign(service, await $fetch(window.location.origin + service.infoUrl))
      service.loaded = true
    } catch (err: any) {
      service.error = err.message ?? err.response?.data ?? err
    }
  }
})

// the admin status of each service (its own dependencies), next to its admin info route
type HealthCheckStatus = 'ok' | 'warning' | 'error'
type HealthStatus = { status: HealthCheckStatus, message: string, details: { name: string, status: HealthCheckStatus, timeInMs: number, message?: string }[] }
const checkColors: Record<HealthCheckStatus, string> = { ok: 'success', warning: 'warning', error: 'error' }
const statuses = ref<Record<string, { status?: HealthStatus, unreachable?: boolean }>>({})
const statusesLoading = ref(false)
const fetchStatuses = async () => {
  statusesLoading.value = true
  await Promise.all(services.value.map(async (service) => {
    try {
      const status = await $fetch<HealthStatus>(window.location.origin + service.infoUrl.replace(/\/info$/, '/status'))
      statuses.value[service.name] = { status }
    } catch {
      statuses.value[service.name] = { unreachable: true }
    }
  }))
  statusesLoading.value = false
}
onMounted(fetchStatuses)

const statusKey = (service: Service) => {
  const s = statuses.value[service.name]
  if (!s) return 'loading'
  if (s.unreachable) return 'unreachable'
  return s.status?.status ?? 'error'
}
const statusColor = (service: Service) => ({ loading: 'default', unreachable: 'error', ok: 'success', warning: 'warning', error: 'error' })[statusKey(service)]

const serviceTitle = (service: Service) => {
  const parts = []
  if (service.commit) parts.push('commit: ' + service.commit)
  if (service.date) parts.push('date: ' + service.date)
  return parts.join('\n')
}
</script>

<style lang="css">
</style>

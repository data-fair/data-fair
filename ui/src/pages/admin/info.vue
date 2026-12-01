<template>
  <v-container v-if="services">
    <div class="d-flex flex-wrap align-center ga-2">
      <df-agent-chat-action
        v-if="showAgentChat"
        action-id="summarize-releases"
        :visible-prompt="t('summarizeReleasesPrompt')"
        :hidden-context="releasesContext"
        :btn-props="{ text: t('summarizeReleasesBtn') }"
        :title="t('summarizeReleasesPrompt')"
      />
      <v-btn
        :text="t('refreshStatuses')"
        :loading="statusesLoading"
        color="primary"
        variant="text"
        @click="fetchStatuses"
      />
    </div>

    <v-table
      density="compact"
      class="mt-4"
    >
      <thead>
        <tr>
          <th>{{ t('service') }}</th>
          <th>{{ t('status') }}</th>
          <th>{{ t('installedVersion') }}</th>
          <th>{{ t('availableVersion') }}</th>
          <th v-if="hasStaging">
            {{ t('staging') }}
          </th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="service of services"
          :key="service.name"
          class="align-top"
        >
          <td class="py-2">
            <a
              :href="`https://github.com/${service.name}`"
              target="_blank"
            >{{ service.name.split('/')[1] }}</a> - {{ t('services.' + service.name) }}
          </td>
          <td class="py-2">
            <v-progress-circular
              v-if="statusKey(service) === 'loading'"
              indeterminate
              size="16"
            />
            <v-chip
              v-else
              :color="statusColors[statusKey(service)]"
              :title="checksSummary(service)"
              size="small"
              variant="flat"
            >
              {{ t('statuses.' + statusKey(service)) }}
            </v-chip>
            <div
              v-for="check of problems(service)"
              :key="check.name"
              :class="check.status === 'error' ? 'text-error' : 'text-warning'"
              class="text-body-small mt-1"
            >
              <v-icon
                :icon="mdiAlert"
                size="small"
              />
              {{ check.name }} : {{ check.message }}
            </div>
          </td>
          <td
            v-if="service.error"
            class="py-2 text-error"
            :colspan="hasStaging ? 3 : 2"
          >
            {{ service.error }}
          </td>
          <template v-else>
            <td class="py-2 text-no-wrap">
              <v-progress-circular
                v-if="!service.loaded"
                indeterminate
                size="16"
              />
              <span
                v-else
                :title="service.date"
              >
                {{ service.version }}
                <template v-if="service.commit">
                  ·
                  <a
                    :href="`https://github.com/${service.name}/commit/${service.commit}`"
                    target="_blank"
                  ><code>{{ service.commit.slice(0, 7) }}</code></a>
                </template>
              </span>
            </td>
            <td class="py-2">
              <a
                :href="`https://github.com/${service.name}/releases`"
                target="_blank"
              >
                <img
                  :alt="t('availableVersion')"
                  :src="`https://img.shields.io/github/v/tag/${service.name}?sort=semver&label=${encodeURIComponent(t('available'))}`"
                  class="d-block"
                >
              </a>
            </td>
            <td
              v-if="hasStaging"
              class="py-2"
            >
              <template v-if="service.loaded && service.pullRequests">
                <div>
                  {{ t('stagingBase') }}
                  <a
                    :href="`https://github.com/${service.name}/commit/${service.baseCommit}`"
                    target="_blank"
                  ><code>{{ service.baseCommit?.slice(0, 7) }}</code></a>
                  <span
                    v-if="!service.pullRequests.length && !service.excludedPullRequests?.length"
                    class="text-medium-emphasis"
                  > · {{ t('stagingDefaultOnly') }}</span>
                </div>
                <div
                  v-for="pr of service.pullRequests"
                  :key="pr.number"
                >
                  <a
                    :href="pr.url"
                    target="_blank"
                  >#{{ pr.number }}</a> {{ pr.title }}
                </div>
                <div
                  v-for="pr of service.excludedPullRequests ?? []"
                  :key="pr.number"
                  class="text-warning"
                  :title="t(pr.reason === 'workflow-files' ? 'stagingLeftOutWorkflow' : 'stagingLeftOut')"
                >
                  <v-icon
                    :icon="mdiAlert"
                    size="small"
                  />
                  <a
                    :href="pr.url"
                    target="_blank"
                  >#{{ pr.number }}</a> {{ pr.title }} ({{ t(pr.reason === 'workflow-files' ? 'stagingLeftOutWorkflowShort' : 'stagingLeftOutShort') }})
                </div>
              </template>
            </td>
          </template>
        </tr>
      </tbody>
    </v-table>
  </v-container>
</template>

<i18n lang="yaml">
  fr:
    info: Informations sur les services
    service: Service
    status: Statut
    refreshStatuses: Rafraîchir les statuts
    statuses:
      loading: Statut en cours de lecture
      ok: Opérationnel
      warning: Dégradé
      error: En erreur
      unreachable: Statut injoignable
    installedVersion: Version installée
    availableVersion: Dernière version
    staging: Recette
    available: disponible
    stagingBase: "Base :"
    stagingDefaultOnly: branche par défaut seule
    stagingLeftOutShort: exclue, conflit à rebaser
    stagingLeftOutWorkflowShort: exclue, modifie les workflows
    stagingLeftOut: "Exclue de la recette (conflit, à rebaser) :"
    stagingLeftOutWorkflow: "Exclue de la recette (modifie les workflows GitHub, à valider une fois fusionnée) :"
    summarizeReleasesBtn: Résumer les mises à jour
    summarizeReleasesPrompt: Fais un résumé des dernières mises à jour des services avec un focus sur les versions disponibles et non encore déployées.
    services:
      data-fair/data-fair: Back Office
      data-fair/simple-directory: Gestion des comptes
      data-fair/events: Gestion des événements & notifications
      data-fair/catalogs: Gestion des catalogues
      data-fair/processings: Gestion des traitements
      data-fair/portals: Gestion des portails
      data-fair/agents: Gestion des agents IA
      data-fair/metrics: Suivi d'audience
      data-fair/openapi-viewer: Visualisateur de documentation d'API
      data-fair/registry: Registre d'applications et services
      data-fair/mcp: Serveur MCP
  en:
    info: Services information
    service: Service
    status: Status
    refreshStatuses: Refresh statuses
    statuses:
      loading: Reading status
      ok: Operational
      warning: Degraded
      error: Error
      unreachable: Status unreachable
    installedVersion: Installed version
    availableVersion: Latest version
    staging: Staging
    available: available
    stagingBase: "Base:"
    stagingDefaultOnly: default branch only
    stagingLeftOutShort: left out, conflict to rebase
    stagingLeftOutWorkflowShort: left out, changes workflows
    stagingLeftOut: "Left out of staging (conflict, needs a rebase):"
    stagingLeftOutWorkflow: "Left out of staging (changes GitHub workflows, to validate once merged):"
    summarizeReleasesBtn: Summarize updates
    summarizeReleasesPrompt: Summarize the latest service updates with a focus on versions that are available but not yet deployed.
    services:
      data-fair/data-fair: Back Office
      data-fair/simple-directory: Accounts management
      data-fair/events: Events & notifications management
      data-fair/catalogs: Catalogs management
      data-fair/processings: Processings management
      data-fair/portals: Portals management
      data-fair/agents: AI agents management
      data-fair/metrics: Audience tracking
      data-fair/openapi-viewer: API documentation viewer
      data-fair/registry: Applications and services registry
      data-fair/mcp: MCP server
  </i18n>

<script setup lang="ts">
import { DfAgentChatAction } from '@data-fair/lib-vuetify-agents'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'
import { useShowAgentChat } from '~/composables/agent/use-show-chat'
import { useAgentServicesInfoTool, useAgentGithubTool } from '~/composables/agent/releases-tools'
import { mdiAlert } from '@mdi/js'
import { isAbsentService, type ServiceInfo } from '~/composables/agent/releases-tools-logic'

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
// no deployment setting: left out when its info route is missing
services.value.push({ name: 'data-fair/mcp', infoUrl: '/mcp-server/api/admin/info', optional: true })

const showAgentChat = useShowAgentChat()

const releasesContext = `To answer questions about service releases:
1. Call list_services_versions to get each service and its currently installed version. The service name is the GitHub repo slug (owner/repo).
2. For each relevant service, call explore_github with "/repos/{name}/releases?per_page=10" to get recent releases. If a repo has no releases, fall back to "/repos/{name}/tags?per_page=10".
3. Compare the latest available version/tag with the installed version to identify versions that are available but not yet deployed.
4. Summarize the recent updates, focusing on those available-but-not-deployed versions. Respond in the user's language.`

useAgentServicesInfoTool(locale, services)
useAgentGithubTool(locale)

onMounted(async () => {
  for (const service of [...services.value]) {
    try {
      Object.assign(service, await $fetch(window.location.origin + service.infoUrl))
      service.loaded = true
    } catch (err: any) {
      if (isAbsentService(service, err)) services.value = services.value.filter(s => s.name !== service.name)
      else service.error = err.message ?? err.response?.data ?? err
    }
  }
})

const hasStaging = computed(() => services.value.some(s => s.pullRequests))

// the admin status of each service (its own dependencies), next to its admin info route
type HealthCheckStatus = 'ok' | 'warning' | 'error'
type HealthCheckResult = { name: string, status: HealthCheckStatus, timeInMs: number, message?: string }
type HealthStatus = { status: HealthCheckStatus, message: string, details: HealthCheckResult[] }
type StatusKey = HealthCheckStatus | 'loading' | 'unreachable'
const statusColors: Record<StatusKey, string> = { loading: 'default', ok: 'success', warning: 'warning', error: 'error', unreachable: 'error' }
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

const statusKey = (service: Service): StatusKey => {
  const s = statuses.value[service.name]
  if (!s) return 'loading'
  if (s.unreachable) return 'unreachable'
  return s.status?.status ?? 'error'
}
// every check with its duration, on hover of the status
const checksSummary = (service: Service) => (statuses.value[service.name]?.status?.details ?? [])
  .map(c => `${c.name}: ${c.status} (${c.timeInMs} ms)`).join('\n')
// the checks in warning or error, under the status
const problems = (service: Service) => (statuses.value[service.name]?.status?.details ?? []).filter(c => c.status !== 'ok')
</script>

<style lang="css">
</style>

<template>
  <v-container>
    <h2 class="text-title-large mb-4">
      {{ t('pageHeader', { type: t(settingsAccount.type === 'organization' ? 'organization' : 'user'), name: settingsAccount.name }) }}{{ settingsAccount.department ? (' / ' + (settingsAccount.departmentName ?? settingsAccount.department)) : '' }}
    </h2>
    <i18n-t
      v-if="settingsAccount.type ==='organization'"
      keypath="accountRole"
      tag="p"
    >
      <template #role>
        <strong>{{ session.accountRole.value }}</strong>
      </template>
    </i18n-t>
    <p v-if="settingsAccount.type ==='organization' && departments.length > 1">
      <v-select
        v-model="selectedDepartment"
        :items="departments"
        :label="t('department')"
        item-title="name"
        item-value="id"
        variant="outlined"
        density="comfortable"
        max-width="500"
        class="mt-4"
      />
    </p>

    <v-progress-linear
      v-if="!settings || settingsEditFetch.fetch.loading.value"
      color="primary"
      indeterminate
      rounded
    />

    <template v-else>
      <!-- Contact section (save/cancel + leave guard) -->
      <df-section-tabs
        v-if="sections.info"
        id="info"
        :inert="infoEdit.save.loading.value"
        :svg="infoSvg"
        :title="sections.info.title"
        :subtitle="t('sections.info.subtitle')"
      >
        <template #actions>
          <confirm-menu
            v-if="infoEdit.hasDiff.value"
            :btn-props="{ color: 'warning', variant: 'tonal' }"
            :label="t('cancel')"
            :text="t('confirmCancelText')"
            :icon="mdiCancel"
            yes-color="warning"
            @confirm="infoEdit.cancel()"
          />
          <v-btn
            v-if="infoEdit.hasDiff.value"
            :disabled="!infoValid"
            :loading="infoEdit.save.loading.value"
            class="ml-2"
            color="accent"
            variant="flat"
            @click="infoEdit.save.execute()"
          >
            {{ t('save') }}
          </v-btn>
        </template>
        <template #content>
          <div class="pa-4 narrow-section">
            <settings-info
              v-model="settings.info"
              v-model:valid="infoValid"
            />
          </div>
        </template>
      </df-section-tabs>

      <!-- Catalog section (4 tabs, save/cancel + leave guard) -->
      <df-section-tabs
        v-if="sections.catalog"
        id="catalog"
        v-model="catalogTab"
        :inert="catalogEdit.save.loading.value || saveConfirm?.loading"
        :svg="qualitySvg"
        :title="sections.catalog.title"
        :subtitle="$uiConfig.disableApplications ? t('sections.catalog.subtitleNoApps') : t('sections.catalog.subtitle')"
        :tabs="sections.catalog.tabs"
      >
        <template #actions>
          <confirm-menu
            v-if="catalogEdit.hasDiff.value"
            :btn-props="{ color: 'warning', variant: 'tonal' }"
            :label="t('cancel')"
            :text="t('confirmCancelText')"
            :icon="mdiCancel"
            yes-color="warning"
            @confirm="catalogEdit.cancel()"
          />
          <v-btn
            v-if="catalogEdit.hasDiff.value"
            :disabled="!catalogValid"
            :loading="catalogEdit.save.loading.value || saveConfirm?.loading"
            class="ml-2"
            color="accent"
            variant="flat"
            @click="saveConfirm?.save(catalogEdit)"
          >
            {{ t('save') }}
          </v-btn>
        </template>
        <template #windows>
          <v-tabs-window-item value="topics">
            <settings-topics
              v-model="settings.topics"
              v-model:valid="topicsValid"
            />
          </v-tabs-window-item>

          <v-tabs-window-item value="datasetsMetadata">
            <settings-datasets-metadata
              v-model="settings.datasetsMetadata"
              v-model:valid="datasetsMetadataValid"
            />
          </v-tabs-window-item>

          <v-tabs-window-item value="licenses">
            <div class="pa-4 narrow-section">
              <settings-licenses
                v-model="settings.licenses"
                v-model:valid="licensesValid"
              />
            </div>
          </v-tabs-window-item>

          <v-tabs-window-item value="projections">
            <div class="pa-4 narrow-section">
              <settings-projections
                v-model="settings.projections"
                v-model:valid="projectionsValid"
              />
            </div>
          </v-tabs-window-item>

          <v-tabs-window-item value="privateVocabulary">
            <div class="pa-4 narrow-section">
              <v-alert
                type="warning"
                variant="outlined"
                density="compact"
                class="mb-2"
              >
                {{ t('privateVocabWarning') }}
              </v-alert>
              <settings-private-vocabulary
                v-model="settings.privateVocabulary"
                v-model:valid="privateVocabularyValid"
              />
            </div>
          </v-tabs-window-item>
        </template>
      </df-section-tabs>

      <!-- Access & integrations section (2 tabs, API keys auto-save, webhooks save/cancel + leave guard) -->
      <df-section-tabs
        v-if="sections.integrations"
        id="integrations"
        v-model="integrationsTab"
        :inert="webhooksEdit.save.loading.value"
        :svg="securitySvg"
        :title="sections.integrations.title"
        :subtitle="t('sections.integrations.subtitle')"
        :tabs="sections.integrations.tabs"
        svg-no-margin
      >
        <template #actions>
          <confirm-menu
            v-if="webhooksEdit.hasDiff.value"
            :btn-props="{ color: 'warning', variant: 'tonal' }"
            :label="t('cancel')"
            :text="t('confirmCancelText')"
            :icon="mdiCancel"
            yes-color="warning"
            @confirm="webhooksEdit.cancel()"
          />
          <v-btn
            v-if="webhooksEdit.hasDiff.value"
            :disabled="!webhooksValid"
            :loading="webhooksEdit.save.loading.value"
            class="ml-2"
            color="accent"
            variant="flat"
            @click="webhooksEdit.save.execute()"
          >
            {{ t('save') }}
          </v-btn>
        </template>
        <template #windows>
          <v-tabs-window-item value="apiKeys">
            <settings-api-keys
              v-model="settings.apiKeys"
              v-model:clear-keys="apiKeysSecrets"
              :edit="apiKeysEdit"
            />
          </v-tabs-window-item>

          <v-tabs-window-item value="webhooks">
            <div class="pa-4 narrow-section">
              <settings-webhooks
                v-model="settings.webhooks"
                v-model:valid="webhooksValid"
              />
            </div>
          </v-tabs-window-item>
        </template>
      </df-section-tabs>

      <!-- Publication sites section (save/cancel + leave guard) -->
      <df-section-tabs
        v-if="sections.publicationSites"
        id="publicationSites"
        :inert="portalsEdit.save.loading.value"
        :svg="uiSvg"
        :title="sections.publicationSites.title"
        :subtitle="t('sections.publicationSites.subtitle')"
        svg-no-margin
      >
        <template #actions>
          <confirm-menu
            v-if="portalsEdit.hasDiff.value"
            :btn-props="{ color: 'warning', variant: 'tonal' }"
            :label="t('cancel')"
            :text="t('confirmCancelText')"
            :icon="mdiCancel"
            yes-color="warning"
            @confirm="portalsEdit.cancel()"
          />
          <v-btn
            v-if="portalsEdit.hasDiff.value"
            :disabled="!portalsValid"
            :loading="portalsEdit.save.loading.value"
            class="ml-2"
            color="accent"
            variant="flat"
            @click="portalsEdit.save.execute()"
          >
            {{ t('save') }}
          </v-btn>
        </template>
        <template #content>
          <div class="pa-4 narrow-section">
            <settings-publication-sites
              v-model="settings.publicationSites"
              v-model:valid="portalsValid"
              :datasets-metadata="settingsEditFetch.serverData.value?.datasetsMetadata"
            />
          </div>
        </template>
      </df-section-tabs>

      <!-- Features section: AI assistant and API compatibility (save/cancel + leave guard) -->
      <df-section-tabs
        v-if="sections.features"
        id="features"
        :inert="featuresEdit.save.loading.value || binDisableConfirm?.loading"
        :svg="compatSvg"
        :title="sections.features.title"
        :subtitle="t('sections.features.subtitle')"
        svg-no-margin
      >
        <template #actions>
          <confirm-menu
            v-if="featuresEdit.hasDiff.value"
            :btn-props="{ color: 'warning', variant: 'tonal' }"
            :label="t('cancel')"
            :text="t('confirmCancelText')"
            :icon="mdiCancel"
            yes-color="warning"
            @confirm="featuresEdit.cancel()"
          />
          <v-btn
            v-if="featuresEdit.hasDiff.value"
            :loading="featuresEdit.save.loading.value || binDisableConfirm?.loading"
            class="ml-2"
            color="accent"
            variant="flat"
            @click="binDisableConfirm?.save(featuresEdit)"
          >
            {{ t('save') }}
          </v-btn>
        </template>
        <template #content>
          <v-container class="d-flex flex-column ga-6">
            <div v-if="showAgentChat">
              <h3 class="text-title-medium">
                {{ t('agentChatTitle') }}
              </h3>
              <v-checkbox
                v-model="settings.agentChat"
                :label="t('agentChatToggle')"
              />
              <settings-agent-chat-audience
                v-if="settings.agentChat && settingsAccount.type === 'organization'"
                v-model="settings.agentChatAudience"
                :departments="departments.filter(d => d.id !== '__root')"
                :roles="accountDetailsFetch.data.value?.roles ?? []"
              />
            </div>
            <div v-if="showBin">
              <h3 class="text-title-medium">
                {{ t('binTitle') }}
              </h3>
              <p class="text-body-medium">
                {{ t('binSubtitle') }}
              </p>
              <v-checkbox
                :model-value="!!settings.bin?.active"
                :label="t('binToggle')"
                @update:model-value="value => setBin({ active: !!value })"
              />
              <v-number-input
                v-if="settings.bin?.active"
                :model-value="settings.bin?.retentionDays ?? 30"
                :label="t('binRetentionDays')"
                :min="1"
                control-variant="stacked"
                variant="outlined"
                density="compact"
                class="mt-2"
                max-width="300"
                @update:model-value="value => { if (value && value >= 1) setBin({ retentionDays: Math.round(value) }) }"
              />
            </div>
            <div v-if="showCompat">
              <h3 class="text-title-medium text-admin">
                {{ t('compatTitle') }}
              </h3>
              <p class="text-body-medium">
                {{ t('compatSubtitle') }}
              </p>
              <v-checkbox
                v-model="settings.compatODS"
                :label="t('compatODS')"
                color="admin"
              />
            </div>
            <div v-if="showFreeVirtualDatasets">
              <h3 class="text-title-medium text-admin">
                {{ t('freeVirtualDatasetsTitle') }}
              </h3>
              <p class="text-body-medium">
                {{ t('freeVirtualDatasetsSubtitle') }}
              </p>
              <settings-free-virtual-datasets
                v-model="settings.freeVirtualDatasets"
                :owner="settingsAccount"
              />
            </div>
          </v-container>
        </template>
      </df-section-tabs>
    </template>

    <df-navigation-right>
      <!-- Documentation link -->
      <v-list-item
        href="https://docs.koumoul.com/pages-administration/metadonnees"
        target="_blank"
        link
      >
        <template #prepend>
          <v-icon
            :icon="mdiBookOpenVariant"
            color="primary"
          />
        </template>
        {{ t('docLink') }}
      </v-list-item>

      <!-- Table of contents -->
      <df-toc :sections="tocSections" />
    </df-navigation-right>

    <!-- a save that removes values from datasets or applications asks for confirmation first -->
    <settings-save-confirm
      ref="save-confirm"
      :account="settingsAccount"
      :previous="settingsEditFetch.serverData.value"
      :current="settings"
    />
    <!-- disabling the bin purges it at once, the save asks for confirmation first -->
    <settings-bin-disable-confirm
      ref="bin-disable-confirm"
      :previous="settingsEditFetch.serverData.value"
      :current="settings"
    />
  </v-container>
</template>

<i18n lang="yaml">
en:
  pageTitle: Parameters - Data Fair
  settings: Settings
  pageHeader: "{type} {name} settings"
  organization: Organization
  user: User
  accountRole: "You are {role} in this organization."
  department: Department
  rootDepartment: Organization root
  save: Save
  cancel: Cancel
  saved: Settings have been updated
  confirmCancelText: Do you want to discard the current changes?
  docLink: Documentation
  privateVocabWarning: Warning, if you delete a concept referenced in datasets you may cause malfunctions.
  agentChatTitle: AI Assistant
  agentChatToggle: Enable AI assistant
  compatTitle: Compatibility management
  freeVirtualDatasetsTitle: Free virtual datasets
  freeVirtualDatasetsSubtitle: The virtual datasets of these organizations built on the data of this account do not count in their indexed data volume.
  compatSubtitle: API compatibility with other services. Can be useful during transition periods.
  compatODS: Enable ODS compatibility
  binTitle: Bin
  binSubtitle: Deleted datasets and applications are kept in the bin for the chosen duration, an admin can restore them.
  binToggle: Enable the bin
  binRetentionDays: Retention (days)
  sections:
    info:
      title: Contact information
      subtitle: Contact information for users of your APIs and applications.
    catalog:
      title: Catalog
      subtitle: Topics, metadata, licenses and vocabulary used to describe your datasets and applications.
      subtitleNoApps: Topics, metadata, licenses and vocabulary used to describe your datasets.
      tabs:
        topics: Topics
        datasetsMetadata: Metadata
        licenses: Licenses
        projections: Map projections
        privateVocabulary: Private vocabulary
    integrations:
      title: Access & integrations
      subtitle: API keys to access the Data Fair API, webhooks to notify external services. Technical configuration intended for advanced users.
      tabs:
        apiKeys: API keys
        webhooks: Webhooks
    publicationSites:
      title: Portals
      subtitle: Settings for your resource publication portals.
    features:
      title: Features
      subtitle: Optional features enabled for your account.
fr:
  pageTitle: Paramètres - Data Fair
  settings: Paramètres
  pageHeader: "Paramètres de l'{type} {name}"
  organization: organisation
  user: utilisateur
  accountRole: "Vous êtes {role} dans cette organisation."
  department: Département
  rootDepartment: "Racine de l'organisation"
  save: Enregistrer
  cancel: Annuler
  saved: Les paramètres ont été mis à jour
  confirmCancelText: Voulez-vous annuler les modifications en cours ?
  docLink: Documentation
  privateVocabWarning: Attention, si vous supprimez un concept référencé dans des jeux de données vous pouvez causer des dysfonctionnements.
  agentChatTitle: Assistant IA
  agentChatToggle: Activer l'assistant IA
  compatTitle: Gestion des compatibilités
  freeVirtualDatasetsTitle: Jeux virtuels gratuits
  freeVirtualDatasetsSubtitle: Les jeux virtuels de ces organisations construits sur les données de ce compte ne comptent pas dans leur volume de données indexées.
  compatSubtitle: Compatibilité des APIs avec d'autres services. Peut être utile en période de transition.
  compatODS: Activer la compatibilité ODS
  binTitle: Corbeille
  binSubtitle: Les jeux de données et applications supprimés sont conservés dans la corbeille pendant la durée choisie, un administrateur peut les restaurer.
  binToggle: Activer la corbeille
  binRetentionDays: Durée de conservation (jours)
  sections:
    info:
      title: Informations de contact
      subtitle: Informations de contact pour les utilisateurs de vos APIs et applications.
    catalog:
      title: Catalogue
      subtitle: Thématiques, métadonnées, licences et vocabulaire utilisés pour décrire vos jeux de données et applications.
      subtitleNoApps: Thématiques, métadonnées, licences et vocabulaire utilisés pour décrire vos jeux de données.
      tabs:
        topics: Thématiques
        datasetsMetadata: Métadonnées
        licenses: Licences
        projections: Projections cartographiques
        privateVocabulary: Vocabulaire privé
    integrations:
      title: Accès & intégrations
      subtitle: "Clés d'API pour accéder à l'API Data Fair, webhooks pour notifier des services externes. Configuration technique destinée aux utilisateurs avancés."
      tabs:
        apiKeys: "Clés d'API"
        webhooks: Webhooks
    publicationSites:
      title: Portails
      subtitle: Paramètres de vos portails de publication de ressources.
    features:
      title: Fonctionnalités
      subtitle: Fonctionnalités optionnelles activées pour votre compte.
</i18n>

<script setup lang="ts">
import type { Settings } from '#api/types'
import { mdiBookOpenVariant, mdiCancel, mdiCertificate, mdiEarth, mdiFileDocumentEdit, mdiBookAlphabet, mdiTagMultiple, mdiKey, mdiWebhook } from '@mdi/js'
import { useLeaveGuard } from '@data-fair/lib-vue/leave-guard'
import ConfirmMenu from '~/components/confirm-menu.vue'
import equal from 'fast-deep-equal'
import { useBinSettings } from '~/composables/use-bin-settings'
import qualitySvg from '~/assets/svg/data-arranging-two-color.svg?raw'
import securitySvg from '~/assets/svg/security-two-color.svg?raw'
import uiSvg from '~/assets/svg/user-interface-two-color.svg?raw'
import infoSvg from '~/assets/svg/creative-process-two-color.svg?raw'
import compatSvg from '~/assets/svg/settings-two-color.svg?raw'

const { t, locale } = useI18n()
const session = useSessionAuthenticated()
const breadcrumbs = useBreadcrumbs()
breadcrumbs.receive({ breadcrumbs: [{ text: t('settings') }] })

// TODO: manage authorization
// session.accountRole === 'admin'

const settingsAccount = ref({ ...session.account.value })

const selectedDepartment = ref('__root')
watch(selectedDepartment, (newVal, oldVal) => {
  // restoring the department after a refused confirm
  if (newVal === (settingsAccount.value.department ?? '__root')) return
  // Guard: prevent department switch if there are unsaved changes
  if (anyDirty.value && !window.confirm(t('confirmCancelText'))) {
    nextTick(() => { selectedDepartment.value = oldVal })
    return
  }
  if (newVal === '__root') {
    delete settingsAccount.value.department
  } else {
    settingsAccount.value.department = newVal
  }
})
const settingsAccountId = computed(() => {
  let settingsAccountId = settingsAccount.value.id
  if (settingsAccount.value.type === 'organization' && settingsAccount.value.department) {
    settingsAccountId += encodeURIComponent(':') + settingsAccount.value.department
  }
  return settingsAccountId
})

// a form turns an absent array into an empty one on mount, not a change
const isEmpty = (v: unknown) => v === undefined || (Array.isArray(v) && v.length === 0)
const settingsEditFetch = useEditFetch<Settings>(
  () => `${$apiPath}/settings/${settingsAccount.value.type}/${settingsAccountId.value}`,
  { patch: true, isEqual: (a, b) => (isEmpty(a) && isEmpty(b)) || equal(a, b) }
)
const settings = settingsEditFetch.data

// the settings forms never write the schema defaults (vjsf useDefault: false), only the info section starts empty
function normalizeSettings (s: any) {
  if (!s) return
  s.info = s.info || {}
}
watch(settingsEditFetch.serverData, (s) => {
  if (s) {
    normalizeSettings(s)
    normalizeSettings(settingsEditFetch.data.value)
  }
})

// Sub-edits, each section has its own save/cancel
const infoEdit = settingsEditFetch.createSubEdit(['info'], { success: t('saved') })
const catalogEdit = settingsEditFetch.createSubEdit(
  ['topics', 'licenses', 'projections', 'datasetsMetadata', 'privateVocabulary'],
  { success: t('saved') }
)
const portalsEdit = settingsEditFetch.createSubEdit(['publicationSites'], { success: t('saved') })
const featuresEdit = settingsEditFetch.createSubEdit(['agentChat', 'agentChatAudience', 'compatODS', 'bin', 'freeVirtualDatasets'], { success: t('saved') })

const webhooksEdit = settingsEditFetch.createSubEdit(['webhooks'], { success: t('saved') })

const apiKeysEdit = settingsEditFetch.createSubEdit(['apiKeys'], { success: t('saved') })
// here and not in the component: the secrets of new keys survive a department switch
const apiKeysSecrets = ref<Record<string, string>>({})

const edits = [infoEdit, catalogEdit, webhooksEdit, portalsEdit, featuresEdit]
const anyDirty = computed(() => edits.some(edit => edit.hasDiff.value))
useLeaveGuard(anyDirty, { locale })

const catalogTab = ref('topics')
const integrationsTab = ref('apiKeys')
const saveConfirm = useTemplateRef('save-confirm')
const binDisableConfirm = useTemplateRef('bin-disable-confirm')

// Validation state from child components
const infoValid = ref(true)
const webhooksValid = ref(true)
const topicsValid = ref(true)
const licensesValid = ref(true)
const projectionsValid = ref(true)
const datasetsMetadataValid = ref(true)
const privateVocabularyValid = ref(true)
const portalsValid = ref(true)
// only a modified tab counts: an unmounted form keeps reporting its last state
const catalogTabs = { topics: topicsValid, datasetsMetadata: datasetsMetadataValid, licenses: licensesValid, projections: projectionsValid, privateVocabulary: privateVocabularyValid }
const catalogValid = computed(() => Object.entries(catalogTabs).every(([key, valid]) => valid.value || !catalogEdit.keyHasDiff(key as keyof typeof catalogTabs)))

// Tab color helper: for a modified tab, red if invalid and accent otherwise
function tabColor (hasDiff: boolean, valid: boolean): string | undefined {
  if (!hasDiff) return undefined
  return valid ? 'accent' : 'error'
}

// agentChat and compatODS are activated at the organization level only, departments inherit them
const showAgentChat = computed(() => !settingsAccount.value.department && !!$uiConfig.agentsIntegration)
// the bin too, and only for organizations
const showBin = computed(() => !settingsAccount.value.department && settingsAccount.value.type === 'organization')
function setBin (patch: { active?: boolean, retentionDays?: number }) {
  const bin = { ...settings.value!.bin, ...patch }
  // back to the server state when nothing was ever set, the switch left untouched
  if (!settingsEditFetch.serverData.value?.bin && !bin.active && bin.retentionDays === undefined) delete settings.value!.bin
  else settings.value!.bin = bin
}
// the navigation and the delete dialogs read the bin setting, refreshed once saved
const binSettings = useBinSettings()
watch(() => settingsEditFetch.serverData.value?.bin, (bin, oldBin) => {
  if (!settingsAccount.value.department && !equal(bin, oldBin)) binSettings.refresh()
})
const showCompat = computed(() => !settingsAccount.value.department && !!$uiConfig.compatODS && !!session.user.value.adminMode)
const showFreeVirtualDatasets = computed(() => !settingsAccount.value.department && !!session.user.value.adminMode)

const sections = computed(() => {
  const result: Record<string, { title: string, tabs?: { key: string, title: string, icon: string, color?: string }[] }> = {}
  if (!settingsAccount.value.department) {
    result.info = { title: t('sections.info.title') }
    result.catalog = {
      title: t('sections.catalog.title'),
      tabs: [
        { key: 'topics', title: t('sections.catalog.tabs.topics'), icon: mdiTagMultiple, color: tabColor(catalogEdit.keyHasDiff('topics'), topicsValid.value) },
        { key: 'datasetsMetadata', title: t('sections.catalog.tabs.datasetsMetadata'), icon: mdiFileDocumentEdit, color: tabColor(catalogEdit.keyHasDiff('datasetsMetadata'), datasetsMetadataValid.value) },
        { key: 'licenses', title: t('sections.catalog.tabs.licenses'), icon: mdiCertificate, color: tabColor(catalogEdit.keyHasDiff('licenses'), licensesValid.value) },
        { key: 'projections', title: t('sections.catalog.tabs.projections'), icon: mdiEarth, color: tabColor(catalogEdit.keyHasDiff('projections'), projectionsValid.value) },
        { key: 'privateVocabulary', title: t('sections.catalog.tabs.privateVocabulary'), icon: mdiBookAlphabet, color: tabColor(catalogEdit.keyHasDiff('privateVocabulary'), privateVocabularyValid.value) }
      ]
    }
  }
  result.integrations = {
    title: t('sections.integrations.title'),
    tabs: [
      { key: 'apiKeys', title: t('sections.integrations.tabs.apiKeys'), icon: mdiKey },
      { key: 'webhooks', title: t('sections.integrations.tabs.webhooks'), icon: mdiWebhook, color: tabColor(webhooksEdit.hasDiff.value, webhooksValid.value) }
    ]
  }
  if (!$uiConfig.disablePublicationSites) {
    result.publicationSites = { title: t('sections.publicationSites.title') }
  }
  if (showAgentChat.value || showCompat.value || showBin.value || showFreeVirtualDatasets.value) {
    result.features = { title: t('sections.features.title') }
  }
  return result
})

const tocSections = computed(() => Object.entries(sections.value).map(([id, s]) => ({ id, title: s.title })))

const accountDetailsFetch = useFetch<any>(`${$sitePath}/simple-directory/api/${session.account.value.type}s/${session.account.value.id}`)
const departments = computed(() => {
  if (session.account.value.type !== 'organization' || session.account.value.department) {
    return []
  }
  const items = [{ id: '__root', name: t('rootDepartment') }]
  if (accountDetailsFetch.data.value?.departments) {
    items.push(...[...accountDetailsFetch.data.value?.departments].sort((d1, d2) => d1.name.localeCompare(d2.name)))
  }
  return items
})

</script>

<style scoped>
.narrow-section { max-width: max(50%, 500px); }
</style>

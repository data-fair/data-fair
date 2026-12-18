<template>
  <v-container
    v-if="application"
    class="pa-0"
    fluid
  >
    <v-row>
      <v-col
        cols="6"
        md="7"
        lg="8"
      >
        <v-alert
          v-if="!!application.errorMessageDraft"
          ref="draftErrorAlert"
          :text="typeof application.errorMessageDraft === 'string' ? application.errorMessageDraft : application.errorMessageDraft.message"
          type="error"
          border="start"
          variant="outlined"
          class="ma-4"
        />
        <d-frame
          ref="frame"
          :height="`${windowHeight - 48 - topOffset - (draftErrorAlertHeight ? draftErrorAlertHeight + 32 : 0)}px`"
          :src="`${applicationLink}?d-frame=true&draft=true&primary=${encodeURIComponent(theme.current.value.colors.primary as string)}`"
          :reload="draftPreviewInc"
          resize="no"
        />
      </v-col>

      <v-col
        cols="6"
        md="5"
        lg="4"
      >
        <v-form
          v-if="draftSchema"
          v-model="formValid"
        >
          <template v-if="configDraftFetch.error.value">
            <v-alert
              :text="configDraftFetch.error.value"
              type="error"
              class="ma-2"
              variant="outlined"
            />
          </template>
          <v-sheet
            v-else-if="editConfig"
            :max-height="windowHeight - 110 - topOffset"
            class="pa-4"
            color="rgb(0,0,0,0)"
            style="overflow-y: auto; overflow-x: hidden; scrollbar-gutter: stable;"
          >
            <v-select
              v-if="availableVersions"
              :model-value="editUrl"
              :disabled="!canWriteConfig"
              :loading="!availableVersions"
              :label="t('changeVersion')"
              :items="availableVersions"
              :item-title="(baseApp => `${baseApp.title} (${baseApp.version})`)"
              item-value="url"
              class="mb-2"
              @update:model-value="changeVersion"
            />

            <v-alert
              v-if="canWriteConfig && baseAppFetch.data.value?.deprecated"
              type="warning"
              variant="tonal"
              density="compact"
              class="mb-2"
            >
              <p>{{ t('deprecatedModel') }}</p>
              <p
                v-if="baseAppFetch.data.value.description"
                class="mb-0"
              >
                {{ baseAppFetch.data.value.description }}
              </p>
              <df-agent-chat-action
                :visible-prompt="t('migratePrompt')"
                :hidden-context="deprecatedContext(maintenanceApp)"
                :title="t('migrateWithAssistant')"
                action-id="migrate-application"
                class="mt-2"
              />
            </v-alert>

            <!-- kept while the draft moves to the new version: removing the robot button would end its session -->
            <v-alert
              v-if="canWriteConfig && upgradeAvailable"
              type="info"
              variant="tonal"
              density="compact"
              class="mb-2"
            >
              <template v-if="editUrl === upgradeAvailable.url">
                {{ t('draftOnUpgrade', { version: upgradeAvailable.version }) }}
              </template>
              <template v-else>
                {{ t('upgradeAvailable', { version: upgradeAvailable.version }) }}
                <v-btn
                  color="accent"
                  variant="text"
                  size="small"
                  class="ml-1"
                  @click="changeVersion(upgradeAvailable.url)"
                >
                  {{ t('switchVersion', { version: upgradeAvailable.version }) }}
                </v-btn>
              </template>
              <!-- a deprecated model: its migration is the assistant's action, not a version of it -->
              <!-- the click also moves the draft, so the select shows the version before the assistant starts -->
              <df-agent-chat-action
                v-if="!baseAppFetch.data.value?.deprecated"
                :visible-prompt="t('upgradePrompt', { version: upgradeAvailable.version })"
                :hidden-context="upgradeContext(maintenanceApp)"
                :title="t('upgradeWithAssistant')"
                action-id="upgrade-application"
                class="ml-1"
                @click="editUrl !== upgradeAvailable.url && changeVersion(upgradeAvailable.url)"
              />
            </v-alert>

            <v-checkbox
              v-if="application.owner?.department"
              v-model="showFullOrg"
              :label="`Voir les sources de données de l'organisation ${application.owner.name} entière`"
            />
            <div
              v-if="canWriteConfig"
              class="d-flex justify-end mb-1"
            >
              <df-agent-chat-action
                :visible-prompt="t('configurePrompt')"
                :hidden-context="configureContext"
                :title="t('configurePrompt')"
                action-id="configure-application"
              />
            </div>
            <vjsf
              v-if="vjsfOptions"
              v-model="editConfig"
              :schema="draftSchema"
              :options="vjsfOptions"
              :data-title="t('appConfig')"
              prefix-name="appConfig_"
              @update:model-value="saveDraft()"
            />
          </v-sheet>

          <p
            v-if="modelChange"
            class="text-body-small text-center mt-3 mb-0"
          >
            {{ t('validateAppliesModel', { to: modelLabel(modelChange.to), from: modelLabel(modelChange.from) }) }}
          </p>
          <div class="d-flex justify-center mt-3 ga-2">
            <confirm-menu
              :label="t('cancel')"
              :title="t('removeDraft')"
              :text="t('removeDraftWarning')"
              :btn-props="{ color: 'warning', variant: 'flat', disabled: !hasDraft }"
              alert="warning"
              yes-color="warning"
              @confirm="cancelDraft.execute()"
            />
            <v-btn
              v-if="editConfig"
              :disabled="hasModification || !(hasDraft || application?.status === 'error') || !!application?.errorMessageDraft"
              color="accent"
              @click="validateDraft.execute()"
            >
              {{ t('validate') }}
            </v-btn>
          </div>
        </v-form>
      </v-col>
    </v-row>
  </v-container>
</template>

<i18n lang="yaml">
en:
  changeVersion: Change version
  validate: Validate
  cancel: Cancel
  removeDraft: Remove draft
  removeDraftWarning: Warning ! The draft will be lost and the application will get back to its previously validated state.
  appConfig: Application configuration
  configurePrompt: Help me configure this application
  upgradeAvailable: "Version {version} available."
  switchVersion: "Switch to {version}"
  draftOnUpgrade: "The draft is on version {version}: check the preview, then validate."
  upgradeWithAssistant: Upgrade with the assistant
  upgradePrompt: "Upgrade this application to version {version} without losing what it shows."
  deprecatedModel: This application model is deprecated.
  migrateWithAssistant: Migrate with the assistant
  migratePrompt: Move this application to the model that replaces its deprecated one, without losing what it shows.
  validateAppliesModel: "Validate applies {to} (live: {from})."
fr:
  changeVersion: Changer de version
  validate: Valider
  cancel: Annuler
  removeDraft: Effacer le brouillon
  removeDraftWarning: Attention ! Le brouillon sera perdu et l'application reviendra à son état validé précédent.
  appConfig: Configuration d'application
  configurePrompt: Aide-moi à configurer cette application
  upgradeAvailable: "Version {version} disponible."
  switchVersion: "Passer en {version}"
  draftOnUpgrade: "Le brouillon est en version {version} : vérifiez l'aperçu, puis validez."
  upgradeWithAssistant: Mettre à jour avec l'assistant
  upgradePrompt: "Mets à jour cette application vers la version {version} sans perdre ce qu'elle montre."
  deprecatedModel: Ce modèle d'application est déprécié.
  migrateWithAssistant: Migrer avec l'assistant
  migratePrompt: Passe cette application sur le modèle qui remplace son modèle déprécié, sans perdre ce qu'elle montre.
  validateAppliesModel: "Valider appliquera {to} (en ligne : {from})."
</i18n>

<script setup lang="ts">
import type { Options as VjsfOptions } from '@koumoul/vjsf'
import type { AppConfig } from '#api/types'
import { useElementSize, useWindowSize, whenever } from '@vueuse/core'
import { useTheme } from 'vuetify'
import '@data-fair/frame/lib/d-frame.js'
import { DfAgentChatAction } from '@data-fair/lib-vuetify-agents'
import { useAgentState } from '@data-fair/lib-vue-agents'
import Vjsf from '@koumoul/vjsf/webmcp'
import { v2compat } from '@koumoul/vjsf/compat/v2'
import { clone } from '@json-layout/core'
import { setProperty } from 'dot-prop'
import equal from 'fast-deep-equal'
import Debug from 'debug'
import { completeConfigSchema, applicationConfigContext } from '@data-fair/data-fair-shared/application-config-schema.ts'
import { useAgentApplicationBaseAppTool } from '~/composables/application/agent-base-app-tools'
import { configGuidance, upgradeContext, deprecatedContext, type MaintenanceApp } from '~/composables/application/agent-maintenance-actions-logic'
import { pendingModelChange } from '~/composables/application/model-change-logic'

const debug = Debug('application-config')

const theme = useTheme()
const { sendUiNotif } = useUiNotif()
const { t, locale } = useI18n()
const { height: windowHeight } = useWindowSize()
const draftErrorAlert = useTemplateRef('draftErrorAlert')
const { height: draftErrorAlertHeight } = useElementSize(() => draftErrorAlert.value?.$el, undefined, { box: 'border-box' })

const { roDataset, topOffset } = defineProps({
  roDataset: { type: Boolean, default: false },
  // the height of what a page shows above the form, the form fills the rest of the window
  topOffset: { type: Number, default: 0 }
})

const { application, applicationLink, patch, canWriteConfig, config, configFetch, configDraftFetch, configDraft, writeConfig, writeConfigDraft, isSavingConfigDraft, cancelConfigDraft, baseAppDraft, schemaFetch, baseAppFetch } = useApplicationStore()
const { availableVersions, upgradeAvailable } = useApplicationVersions()
useApplicationWatch('draft-error')
// it may be fixed since (a repaired dataset), the preview about to load reports it again otherwise
whenever(application, (app) => { delete app.errorMessageDraft }, { immediate: true, once: true })

if (!configFetch.initialized.value) configFetch.refresh()
if (!configDraftFetch.initialized.value) configDraftFetch.refresh()

const configureContext = computed(() => {
  const baseApp = baseAppDraft.value
  const lines = [
    'Help the user configure the current application with the appConfig_ form tools, following the app-config-form skill.',
    'Start the session by asking the user what they want to achieve.',
  ]
  if (baseApp?.title) lines.push(`The application model is "${baseApp.title}".`)
  if (baseApp?.description) lines.push(`Application model description: ${baseApp.description}`)
  if (baseApp?.category) lines.push(`Category: ${baseApp.category}`)
  if (application.value?.title) lines.push(`The application title is "${application.value.title}".`)
  return lines.join(' ')
})

const editUrl = computed(() => application.value?.urlDraft || application.value?.url)

// what the maintenance actions tell the assistant: the live base application, as the page reads it
const maintenanceApp = computed<MaintenanceApp>(() => {
  const baseApp = baseAppFetch.data.value
  const upgrade = upgradeAvailable.value
  return {
    id: application.value?.id ?? '',
    title: application.value?.title,
    baseApp: {
      title: baseApp?.title,
      version: baseApp?.version,
      url: baseApp?.url,
      description: baseApp?.description,
      deprecated: baseApp?.deprecated,
      upgrade: upgrade ? { url: upgrade.url, version: upgrade.version, title: upgrade.title } : undefined
    }
  }
})

// a validation also applies the draft's model: say which, the person cannot see it elsewhere
const modelChange = computed(() => application.value && pendingModelChange(application.value))
const modelLabel = (m: { title?: string, version?: string }) => m.version ? `${m.title} ${m.version}` : (m.title ?? '')
const editConfig = ref<AppConfig | null>(null)
// the last state sent by this form: its stored copy must not replace what was edited since
let savedConfig: AppConfig | null = null
watch(configDraft, (config) => {
  debug('update editConfig from stored draft', toRaw(editConfig.value) === toRaw(config))
  if (toRaw(config) === savedConfig) return
  editConfig.value = config
}, { immediate: true })
// return true if some local changes were not yet synced with the server
const hasModification = computed(() => {
  if (!equal(toRaw(configDraft.value), toRaw(editConfig.value))) return true
  if (application.value?.urlDraft && editUrl.value !== application.value.urlDraft) return true
  return false
})
// a version change alone is a draft too: it does not touch the status
// and the status "error" of the published version hides the one of the draft
const hasDraft = computed(() => application.value?.status === 'configured-draft' ||
  (application.value?.status === 'error' && !!config.value && !!configDraft.value && !equal(toRaw(config.value), toRaw(configDraft.value))) ||
  (!!application.value?.urlDraft && application.value.urlDraft !== application.value.url))

// Whenever this page is open, not only after its assistant button: a configuration the assistant was
// asked for elsewhere in the conversation is written here too.
useAgentState('configure-guidance', () => configGuidance({ canWrite: !!canWriteConfig.value, hasDraft: hasDraft.value }))

const showForm = ref(false)
const draftSchema = ref<any>()

const completeSchema = (schema: any) => {
  debug('complete schema for vjsf')
  completeConfigSchema(schema, { roDataset })
  if (baseAppDraft.value?.meta?.['df:vjsf'] === '3') {
    return schema
  } else {
    return v2compat(schema)
  }
}

if (!schemaFetch.initialized.value) schemaFetch.refresh()
watch(schemaFetch.data, (schema) => {
  if (schema) {
    if (typeof schema !== 'object') {
      sendUiNotif({ type: 'error', msg: 'Schema fetched is not a valid JSON' })
    } else {
      draftSchema.value = completeSchema(clone(schema))
      showForm.value = true
    }
  }
}, { immediate: true })

const draftPreviewInc = ref(0)
const formValid = ref(false)
const showFullOrg = ref(false)
const frame = useTemplateRef('frame')

const vjsfOptions = computed<VjsfOptions | null>(() => {
  if (!application.value) return null
  // fragments are hidden from listings: the pickers must still offer the ones of this application's family
  const { ownerFilter, datasetFilter, remoteServiceFilter } = applicationConfigContext(application.value, { fullOrg: showFullOrg.value })
  debug('compute vjsf options')
  return {
    titleDepth: 4,
    density: 'comfortable',
    // the config schemas of the applications may carry x-i18n-* translations, resolved for the user's language
    locale: locale.value,
    xI18n: true,
    fetchBaseURL: $sitePath + '/data-fair/',
    context: { owner: application.value?.owner, ownerFilter, datasetFilter, remoteServiceFilter, attachments: application.value?.attachments },
    readOnly: !canWriteConfig.value,
    updateOn: 'blur',
    initialValidation: 'always',
  }
})

// TODO: editUrl is not saved yet as urlDraft ?
const saveDraft = async () => {
  if (!canWriteConfig.value || !formValid.value || !editConfig.value) return
  // a save in flight compares to a state about to be replaced: going back to the stored one is an edit
  if (!isSavingConfigDraft() && equal(toRaw(configDraft.value), toRaw(editConfig.value))) return
  const wasInError = !!application.value?.errorMessageDraft
  savedConfig = toRaw(editConfig.value)
  await writeConfigDraft(savedConfig)
  // saving clears the draft error: only a reloaded application reports it again
  if (baseAppDraft.value?.meta?.['df:sync-config'] === 'true' && !wasInError) {
    debug('send set-config message to app', editConfig.value)
    // @ts-ignore
    frame.value?.postMessageToChild({ type: 'set-config', content: toRaw(editConfig.value) })
  } else {
    debug('force draft preview refresh')
    draftPreviewInc.value++
  }
}

const onMessage = async (msg: any) => {
  // @ts-ignore
  if (frame.value?.iframeElement?.contentWindow === msg.source && msg.data.type === 'set-config') {
    debug('received set-config message from app', msg.data)
    editConfig.value = setProperty(JSON.parse(JSON.stringify(toRaw(editConfig.value))), msg.data.content.field, msg.data.content.value)
    saveDraft()
  }
}
window.addEventListener('message', onMessage)
onUnmounted(() => window.removeEventListener('message', onMessage))

// the preview runs the code of the previous version until it reloads
const changeVersion = async (urlDraft: string) => {
  await patch({ urlDraft })
  draftPreviewInc.value++
}

useAgentApplicationBaseAppTool(locale, {
  canWrite: () => !!canWriteConfig.value,
  currentUrl: () => editUrl.value,
  change: changeVersion,
  baseAppDraft: () => application.value?.urlDraft ? { ...baseAppDraft.value, url: application.value.urlDraft } : undefined
})

const cancelDraft = useAsyncAction(async () => {
  if (!canWriteConfig.value) return
  if (!application.value?.url) {
    throw new Error('échec de l\'annulation du brouillon')
  }
  await patch({ urlDraft: application.value?.url })
  await cancelConfigDraft()
  draftPreviewInc.value++
})

const validateDraft = useAsyncAction(async () => {
  if (!canWriteConfig.value || !configDraft.value) return
  if (application.value?.urlDraft) {
    await patch({ url: application.value?.urlDraft, urlDraft: '' })
  }
  await writeConfig(configDraft.value)
  draftPreviewInc.value++
})

</script>

<style lang="css">
</style>

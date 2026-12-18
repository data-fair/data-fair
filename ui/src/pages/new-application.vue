<template>
  <!-- the parent of a new fragment can be unreadable from the current active account -->
  <df-layout-fetch-error
    v-if="partOfParentFetch.error.value"
    :error="partOfParentFetch.error.value"
    back-to="/applications"
  />
  <v-container
    v-else
    class="pa-0"
    fluid
  >
    <v-stepper
      v-model="step"
      class="bg-background"
      flat
    >
      <v-stepper-header class="bg-surface">
        <v-stepper-item
          v-if="!datasetId"
          :complete="!!creationType"
          :editable="!!creationType"
          :color="step === 'type' ? 'primary' : ''"
          :icon="mdiShape"
          :title="t('selectCreationType')"
          :subtitle="creationType ? t('type_' + creationType) : undefined"
          value="type"
        />
        <v-divider v-if="!datasetId" />
        <v-stepper-item
          :complete="!!(creationType === 'copy' ? copyApp : selectedBaseApp)"
          :editable="!!(creationType === 'copy' ? copyApp : selectedBaseApp)"
          :color="step === 'selection' ? 'primary' : ''"
          :icon="mdiApps"
          :title="creationType === 'copy' ? t('selectApp') : t('selectBaseApp')"
          value="selection"
        />
        <v-divider />
        <v-stepper-item
          :complete="!!appTitle"
          :editable="!!(creationType === 'copy' ? copyApp : selectedBaseApp)"
          :color="step === 'info' ? 'primary' : ''"
          :icon="mdiTextBox"
          :title="t('info')"
          value="info"
        />

        <df-agent-chat-action
          v-if="showAgentChat && !site"
          :visible-prompt="t('helpCreatePrompt')"
          :hidden-context="createApplicationContext"
          :btn-props="{ text: t('helpCreatePrompt'), class: 'mr-4' }"
          :title="t('helpCreatePrompt')"
          action-id="help-create-application"
        />
      </v-stepper-header>

      <v-stepper-window>
        <!-- Step: Type selection -->
        <v-stepper-window-item value="type">
          <p class="text-body-large mb-4">
            {{ t('choseType') }}
          </p>
          <v-row density="comfortable">
            <v-col
              v-for="type of creationTypes"
              :key="type"
              cols="12"
              sm="6"
            >
              <v-card
                :color="creationType === type ? 'primary' : ''"
                class="h-100"
                @click="selectCreationType(type)"
              >
                <v-card-title>
                  <span :class="creationType !== type ? 'text-primary' : ''">
                    <v-icon
                      :icon="creationTypeIcons[type]"
                      class="mr-2"
                    />
                    {{ t('type_' + type) }}
                  </span>
                </v-card-title>
                <v-card-text>
                  {{ t('type_desc_' + type) }}
                </v-card-text>
              </v-card>
            </v-col>
          </v-row>
        </v-stepper-window-item>

        <!-- Step: Selection -->
        <v-stepper-window-item value="selection">
          <!-- Copy mode -->
          <template v-if="creationType === 'copy'">
            <v-autocomplete
              v-model="copyApp"
              v-model:search="copySearch"
              :loading="searchApps.loading.value"
              :label="t('searchApp')"
              :placeholder="t('search')"
              :items="appSearchResults"
              item-title="title"
              item-value="id"
              class="mt-2"
              variant="outlined"
              density="compact"
              max-width="600"
              return-object
              no-filter
              clearable
              @update:model-value="onCopyAppSelected"
            >
              <template #item="{ props: itemProps, item }">
                <application-list-item
                  v-bind="{ ...itemProps, title: undefined, disabled: !!(item as any).baseApp?.deprecated }"
                  :application="(item as any)"
                  :show-topics="true"
                  :no-link="true"
                  :notice="(item as any).baseApp?.deprecated ? t('deprecatedNoCopy') : undefined"
                />
              </template>
            </v-autocomplete>
          </template>

          <!-- Base app mode -->
          <template v-if="creationType === 'baseApp'">
            <i18n-t
              v-if="!site"
              keypath="customApp"
              tag="p"
              class="mb-4"
            >
              <template #highlight>
                <span class="text-accent">{{ t('customAppHighlight') }}</span>
              </template>
              <template #link>
                <a href="https://koumoul.com/contact">{{ t('customAppContact') }}</a>
              </template>
            </i18n-t>

            <v-progress-linear
              v-if="baseAppsFetch.loading.value && !baseAppsFetch.data.value"
              color="primary"
              height="2"
              indeterminate
            />

            <v-alert
              v-if="baseAppsFetch.error.value"
              type="error"
              variant="outlined"
              class="mb-4"
            >
              {{ baseAppsFetch.error.value }}
            </v-alert>

            <template v-if="baseAppsFetch.data.value">
              <div
                v-for="category in categories"
                :key="category"
                class="mb-4"
              >
                <template v-if="baseAppsByCategory(category).length">
                  <h2>{{ t('appType', { category }) }}</h2>
                  <v-row class="d-flex align-stretch mt-2">
                    <v-col
                      v-for="baseApp in baseAppsByCategory(category)"
                      :key="baseApp.id"
                      md="3"
                      sm="4"
                      cols="12"
                    >
                      <v-tooltip
                        :disabled="!baseApp.description"
                        max-width="600"
                        open-delay="300"
                        location="bottom"
                        offset="-50"
                      >
                        <template #activator="{ props: tooltipProps }">
                          <v-card
                            :color="selectedBaseApp && selectedBaseApp.id === baseApp.id ? 'primary' : ''"
                            :style="baseApp.disabled?.length ? 'cursor:default' : 'cursor:pointer'"
                            class="h-100"
                            v-bind="tooltipProps"
                            @click="!baseApp.disabled?.length && selectBaseApp(baseApp)"
                          >
                            <v-card-title :class="baseApp.disabled?.length ? 'text-error' : (selectedBaseApp?.id !== baseApp.id ? 'text-primary' : '')">
                              <v-icon
                                v-if="!baseApp.public"
                                :icon="mdiSecurity"
                                :title="t('restrictedAccess')"
                                class="mr-1"
                                size="small"
                              />
                              <span :title="baseApp.title">{{ baseApp.title }}</span>
                            </v-card-title>
                            <v-img
                              v-if="baseApp.image"
                              :src="baseApp.image"
                              :alt="baseApp.title"
                              height="150"
                            />
                            <v-card-text v-if="baseApp.disabled?.length">
                              <v-alert
                                v-for="(disabled, i) in baseApp.disabled"
                                :key="'disabled-' + i"
                                density="compact"
                                type="error"
                                variant="outlined"
                              >
                                {{ disabled }}
                              </v-alert>
                            </v-card-text>
                          </v-card>
                        </template>
                        {{ baseApp.description }}
                      </v-tooltip>
                    </v-col>
                  </v-row>
                </template>
              </div>
            </template>
          </template>
        </v-stepper-window-item>

        <!-- Step: Info -->
        <v-stepper-window-item value="info">
          <fragment-info
            v-if="partOf"
            :part-of="partOf"
          />
          <df-owner-pick
            v-else-if="!site"
            v-model="owner"
          />
          <v-text-field
            v-model="appTitle"
            :label="t('title')"
            max-width="500"
            name="title"
            class="mt-2"
            variant="outlined"
            density="compact"
          />

          <df-ui-notif-alert
            :notif="createAction.notif.value"
            :alert-props="{ maxWidth: 500, variant: 'outlined' }"
            class="mt-4"
          />
        </v-stepper-window-item>
      </v-stepper-window>

      <v-stepper-actions
        v-if="step !== 'type'"
        :prev-text="t('back')"
        class="justify-start ga-2"
        @click:prev="goToPrev"
      >
        <template #next>
          <v-btn
            :disabled="(step === 'selection' && !(creationType === 'copy' ? copyApp : selectedBaseApp)) || (step === 'info' && !appTitle)"
            :loading="createAction.loading.value"
            color="primary"
            variant="flat"
            @click="goToNext"
          >
            {{ step === 'info' ? t('save') : t('continue') }}
          </v-btn>
        </template>
      </v-stepper-actions>
    </v-stepper>
  </v-container>
</template>

<i18n lang="yaml">
en:
  newFragment: New fragment
  apps: Applications
  breadcrumb: Create an application
  helpCreatePrompt: Help me create an application
  selectCreationType: Initialization type
  choseType: Choose how you would like to initialize a new application.
  selectBaseApp: Application model selection
  selectApp: Application to copy
  deprecatedNoCopy: Its model is deprecated, it cannot be copied.
  info: Information
  customApp: "Koumoul also creates {highlight} on demand. Do not hesitate {link}!"
  customAppHighlight: custom applications
  customAppContact: contacting us
  title: Title of the new application
  save: Save
  back: Back
  continue: Continue
  creationError: Error while creating the application
  copy: copy
  type_copy: Application copy
  type_desc_copy: Copy a complete configuration from an existing application.
  type_baseApp: New configuration
  type_desc_baseApp: Create a blank configuration from an application model.
  appType: "Application of type {category}"
  searchApp: Choose an application
  search: Search
  restrictedAccess: Application with restricted access
fr:
  newFragment: Nouveau fragment
  apps: Applications
  breadcrumb: Créer une application
  helpCreatePrompt: Aidez-moi à créer une application
  selectCreationType: Type d'initialisation
  choseType: Choisissez la manière dont vous souhaitez initialiser une nouvelle application.
  selectBaseApp: Sélection du modèle d'application
  selectApp: Sélection de l'application à copier
  info: Informations
  customApp: "Koumoul réalise aussi des {highlight} sur demande. N'hésitez pas à {link} !"
  customAppHighlight: applications personnalisées
  customAppContact: nous contacter
  title: Titre de la nouvelle application
  save: Enregistrer
  back: Retour
  continue: Continuer
  creationError: Erreur pendant la création de l'application
  copy: copie
  type_copy: Copie d'application
  deprecatedNoCopy: Son modèle est déprécié, elle ne peut pas être copiée.
  type_desc_copy: Copiez une configuration complète depuis une application existante.
  type_baseApp: Nouvelle configuration
  type_desc_baseApp: Créez une configuration vierge à partir d'un modèle d'application.
  appType: "Application de type {category}"
  searchApp: Choisissez une application
  search: Rechercher
  restrictedAccess: Application à accès restreint
</i18n>

<script setup lang="ts">
import type { BaseApp } from '#api/types'
import { mdiApps, mdiContentCopy, mdiSecurity, mdiShape, mdiTextBox } from '@mdi/js'
import { withQuery } from 'ufo'
import { watchDebounced } from '@vueuse/core'
import { $apiPath, $uiConfig } from '~/context'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'
import { DfAgentChatAction } from '@data-fair/lib-vuetify-agents'
import { useAgentApplicationCreationTools } from '~/composables/application/agent-creation-tools'
import { useAgentState, emitAgentEvent } from '@data-fair/lib-vue-agents'
import { APPLICATION_WIZARD_GUIDANCE, APPLICATION_WIZARD_GUIDANCE_KEY } from '~/composables/application/agent-application-wizard-logic'
import { buildApplicationWizardState } from '~/composables/agent/host-state'
import { useShowAgentChat } from '~/composables/agent/use-show-chat'

const { t, locale } = useI18n()
const router = useRouter()
const route = useRoute<'/new-application'>()
const { account, user } = useSessionAuthenticated()
const breadcrumbs = useBreadcrumbs()

// a visualisation of a portal user (embedded in the personal space of the portal): the models the portal offers,
// the user's own visualisations of this portal to copy, always owned by the user's personal account
const site = computed(() => route.query.site as string | undefined)

if (!site.value) breadcrumbs.receive({
  breadcrumbs: [{ text: t('apps'), to: '/applications' }, { text: t('breadcrumb') }]
})

const showAgentChat = useShowAgentChat()

// ---- Types ----
type CreationType = 'copy' | 'baseApp'

interface BaseAppWithContext extends BaseApp {
  disabled?: string[]
  public?: boolean
  image?: string
  category?: string
}

// ---- Step management ----
type StepName = 'type' | 'selection' | 'info'
const step = ref<StepName>('type')
const creationType = ref<CreationType | null>(null)
const creationTypes: CreationType[] = ['copy', 'baseApp']
const creationTypeIcons: Record<CreationType, string> = {
  copy: mdiContentCopy,
  baseApp: mdiApps
}

function selectCreationType (type: CreationType) {
  creationType.value = type
  step.value = 'selection'
}

function goToPrev () {
  if (step.value === 'selection') step.value = 'type'
  else if (step.value === 'info') step.value = 'selection'
}

function goToNext () {
  if (step.value === 'selection') step.value = 'info'
  else if (step.value === 'info') createAction.execute()
}

// ---- Owner ----
const owner = ref<Record<string, any> | null>(null)

const ownerFilter = computed(() => {
  const a = account.value
  if (!a) return ''
  let f = `${a.type}:${a.id}`
  if (a.department) f += `:${a.department}`
  return f
})

// ---- Dataset context (?dataset=ID) ----
const datasetId = computed(() => route.query.dataset as string | undefined)
const dataset = ref<any>(null)

const partOf = computed(() => {
  const raw = route.query.partOf as string | undefined
  if (!raw) return undefined
  const i = raw.indexOf(':')
  if (i === -1) return undefined
  const type = raw.slice(0, i)
  if (type !== 'dataset' && type !== 'application') return undefined
  return { type: type as 'dataset' | 'application', id: raw.slice(i + 1) }
})

// a fragment has exactly its parent's owner: take it from the parent instead of letting the user pick another one
const partOfParentFetch = useFetch<{ title: string, owner: any }>(() => partOf.value ? `${$apiPath}/${partOf.value.type}s/${partOf.value.id}` : null, { query: { select: 'id,title,owner' }, notifError: false })
watch(() => partOfParentFetch.data.value, (parent) => { if (parent) owner.value = parent.owner }, { immediate: true })
watch(() => [partOf.value, partOfParentFetch.data.value?.title], () => {
  if (!partOf.value) return
  breadcrumbs.receive({
    breadcrumbs: [
      { text: partOfParentFetch.data.value?.title ?? partOf.value.id, to: `/${partOf.value.type}/${partOf.value.id}` },
      { text: t('newFragment') }
    ]
  })
}, { immediate: true })

onMounted(async () => {
  if (datasetId.value) {
    creationType.value = 'baseApp'
    dataset.value = await $fetch(`${$apiPath}/datasets/${datasetId.value}`)
    step.value = 'selection'
  }
})

// ---- Copy mode ----
const copyApp = ref<any>(null)
const copySearch = ref('')
const appSearchResults = ref<any[]>([])

const copyAppsUrl = computed(() => {
  if (creationType.value !== 'copy') return null
  const query: Record<string, any> = {
    size: 50,
    select: 'id,title,url,status,updatedAt,topics,baseApp,-userPermissions,-links',
    ...(site.value ? { originSite: site.value, mine: true } : { owner: ownerFilter.value })
  }
  if (copySearch.value) query.q = copySearch.value
  return withQuery(`${$apiPath}/applications`, query)
})

const searchApps = useAsyncAction(async () => {
  if (!copyAppsUrl.value) {
    appSearchResults.value = []
    return
  }
  const items: any[] = []
  if (copyApp.value) items.push(copyApp.value)
  const data = await $fetch<{ results: any[] }>(copyAppsUrl.value)
  for (const r of data.results) {
    if (!items.find(i => i.id === r.id)) items.push(r)
  }
  appSearchResults.value = items
})

watchDebounced(copyAppsUrl, () => searchApps.execute(), { immediate: true, debounce: 250 })

function onCopyAppSelected (app: any) {
  if (!app) return
  appTitle.value = `${app.title} (${t('copy')})`
  step.value = 'info'
}

// ---- Base app mode ----
const selectedBaseApp = ref<BaseAppWithContext | null>(null)

const baseAppsQuery = computed(() => site.value
  ? { size: 1000, userVisualisations: true }
  : {
      size: 1000,
      privateAccess: ownerFilter.value,
      dataset: datasetId.value || 'any'
    })

const baseAppsFetch = useFetch<{ results: BaseAppWithContext[], count: number }>(
  () => creationType.value === 'baseApp' ? `${$apiPath}/base-applications` : null,
  { query: baseAppsQuery }
)

const categories = computed(() => {
  const apps = baseAppsFetch.data.value?.results
  if (!apps) return []
  const configCategories = ($uiConfig as any).baseAppsCategories || []
  return [...configCategories, 'autre']
    .filter((c: string) => apps.some(a => (a.category || 'autre') === c))
})

function baseAppsByCategory (category: string) {
  return baseAppsFetch.data.value?.results?.filter(a => (a.category || 'autre') === category) || []
}

function selectBaseApp (baseApp: BaseAppWithContext) {
  selectedBaseApp.value = baseApp
  if (dataset.value) {
    appTitle.value = `${dataset.value.title} - ${baseApp.title}`
  } else {
    appTitle.value = baseApp.title || ''
  }
  step.value = 'info'
}

// ---- Info ----
const appTitle = ref('')

// ---- Agent tools ----
// What the wizard currently shows, so the assistant reads it from its context
// instead of asking, and its own tool calls come back with the resulting screen.
// Told once on arrival (or on activation if the chat opens later). It used to
// travel only as the action button's hidden context, a channel no judged run has
// ever used — they all navigate here themselves.
useAgentState(APPLICATION_WIZARD_GUIDANCE_KEY, APPLICATION_WIZARD_GUIDANCE)

useAgentState('wizard', () => buildApplicationWizardState({
  step: step.value,
  creationType: creationType.value,
  selected: creationType.value === 'copy' ? copyApp.value?.title : selectedBaseApp.value?.title,
  title: appTitle.value,
  ready: !!appTitle.value && !!(creationType.value === 'copy' ? copyApp.value : selectedBaseApp.value)
}))

useAgentApplicationCreationTools(locale, {
  step,
  creationType,
  selectedBaseApp,
  copyApp,
  appTitle,
  baseAppsFetch,
  datasetId,
  dataset
})

// One source with the keyed guidance above, so the button and the arrival say the
// same thing; the button can add what only it knows.
const createApplicationContext = computed(() => {
  const lines = [APPLICATION_WIZARD_GUIDANCE]
  if (datasetId.value && dataset.value) {
    lines.push('', `The application is being created in the context of dataset "${dataset.value.title}" (id: ${datasetId.value}).`)
  }
  return lines.join('\n')
})

// ---- Create ----
const createAction = useAsyncAction(async () => {
  const body: Record<string, any> = {
    title: appTitle.value
  }
  if (owner.value) body.owner = owner.value
  if (site.value) body.owner = { type: 'user', id: user.value.id, name: user.value.name }
  if (partOf.value) body.partOf = partOf.value

  if (creationType.value === 'copy' && copyApp.value) {
    body.url = copyApp.value.url
    body.initFrom = { application: copyApp.value.id }
  } else if (selectedBaseApp.value) {
    body.url = selectedBaseApp.value.url
    body.configurationDraft = {}
    if (dataset.value) {
      body.configurationDraft.datasets = [{
        href: dataset.value.href,
        title: dataset.value.title,
        id: dataset.value.id,
        schema: dataset.value.schema
      }]
    }
  }

  const application = await $fetch<{ id: string }>(`${$apiPath}/applications`, { method: 'POST', body })
  emitAgentEvent('application-created', { id: application.id, title: appTitle.value })
  // awaited so the button stays loading until we leave, no double submit
  await router.push(site.value ? `/embed/user-visualisations/${application.id}` : `/application/${application.id}`)
}, { catch: 'all', error: t('creationError') })
</script>

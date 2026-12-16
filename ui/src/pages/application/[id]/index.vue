<template>
  <v-container v-if="application">
    <v-alert
      v-if="baseAppFetch.data.value?.deprecated && can('writeConfig')"
      type="warning"
      variant="tonal"
      class="mb-4"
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

    <v-alert
      v-if="upgradeAvailable && can('writeConfig')"
      type="info"
      variant="tonal"
      class="mb-4"
      closable
    >
      {{ t('upgradeAvailable', { version: upgradeAvailable.version }) }}
      <v-btn
        color="accent"
        variant="text"
        size="small"
        class="ml-2"
        @click="showUpgradeDialog = true"
      >
        {{ t('upgradeAction') }}
      </v-btn>
      <!-- a deprecated model: its migration is the assistant's action, not a version of it -->
      <df-agent-chat-action
        v-if="!baseAppFetch.data.value?.deprecated"
        :visible-prompt="t('upgradePrompt', { version: upgradeAvailable.version })"
        :hidden-context="upgradeContext(maintenanceApp)"
        :title="t('upgradeWithAssistant')"
        action-id="upgrade-application"
        class="ml-2"
      />
    </v-alert>

    <v-dialog
      v-model="showUpgradeDialog"
      max-width="500"
    >
      <v-card :title="t('upgradeTitle')">
        <v-card-text>
          {{ t('upgradeConfirm', { version: upgradeAvailable?.version }) }}
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            @click="showUpgradeDialog = false"
          >
            {{ t('cancel') }}
          </v-btn>
          <v-btn
            :loading="upgrading"
            color="primary"
            variant="flat"
            @click="confirmUpgrade"
          >
            {{ t('upgrade') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Informations section -->
    <df-section-tabs
      v-if="sections.informations"
      id="informations"
      :title="sections.informations.title"
      :subtitle="sections.informations.subtitle"
      :svg="informationsSvg"
    >
      <template #windows>
        <application-metadata-details class="mb-4" />
      </template>
    </df-section-tabs>

    <!-- Metadata section -->
    <df-section-tabs
      v-if="sections.metadata"
      id="metadata"
      v-model="metadataTab"
      :title="sections.metadata.title"
      :tabs="sections.metadata.tabs"
      :svg="checklistSvg"
    >
      <template #actions>
        <confirm-menu
          v-if="metadataEditFetch.hasDiff.value"
          :btn-props="{ color: 'warning', variant: 'tonal' }"
          :label="t('cancel')"
          :text="t('confirmCancelText')"
          :icon="mdiCancel"
          yes-color="warning"
          @confirm="metadataEditFetch.cancel()"
        />
        <v-btn
          v-if="metadataEditFetch.hasDiff.value"
          :loading="metadataEditFetch.save.loading.value"
          class="ml-2"
          color="accent"
          variant="flat"
          @click="metadataEditFetch.save.execute()"
        >
          {{ t('save') }}
        </v-btn>
      </template>

      <template #windows>
        <v-tabs-window-item value="info">
          <application-metadata-form
            v-if="metadataEditFetch.data.value"
            v-model="metadataEditFetch.data.value"
            :server-data="metadataEditFetch.serverData.value"
          />
        </v-tabs-window-item>

        <v-tabs-window-item value="attachments">
          <application-metadata-attachments />
        </v-tabs-window-item>

        <v-tabs-window-item
          v-if="datasets.length"
          value="datasets"
        >
          <div class="d-flex justify-end mb-4">
            <view-mode-toggle v-model="datasetsViewMode" />
          </div>
          <v-row v-if="datasetsViewMode === 'grid'">
            <v-col
              v-for="dataset in datasets"
              :key="dataset.id"
              cols="12"
              md="6"
              lg="4"
            >
              <dataset-card
                :dataset="dataset"
                :used-by="{ type: 'application', id: application.id, partOf: application.partOf }"
              />
            </v-col>
          </v-row>
          <v-list
            v-else
            lines="two"
          >
            <dataset-list-item
              v-for="dataset in datasets"
              :key="dataset.id"
              :dataset="dataset"
              :used-by="{ type: 'application', id: application.id, partOf: application.partOf }"
            />
          </v-list>
        </v-tabs-window-item>

        <v-tabs-window-item
          v-if="childrenApps.length"
          value="children-apps"
        >
          <div class="d-flex justify-end mb-4">
            <view-mode-toggle v-model="childrenAppsViewMode" />
          </div>
          <v-row v-if="childrenAppsViewMode === 'grid'">
            <v-col
              v-for="app in childrenApps"
              :key="app.id"
              cols="12"
              md="6"
              lg="4"
            >
              <application-card
                :application="app"
                :used-by="{ type: 'application', id: application.id, partOf: application.partOf }"
              />
            </v-col>
          </v-row>
          <v-list
            v-else
            lines="two"
          >
            <application-list-item
              v-for="app in childrenApps"
              :key="app.id"
              :application="app"
              :used-by="{ type: 'application', id: application.id, partOf: application.partOf }"
            />
          </v-list>
        </v-tabs-window-item>
      </template>
    </df-section-tabs>

    <!-- Render section (new) -->
    <df-section-tabs
      v-if="sections.render"
      id="render"
      v-model="renderTab"
      :min-height="400"
      :title="sections.render.title"
      :tabs="sections.render.tabs"
      :svg="creativeSvg"
    >
      <template #content="{ tab }">
        <v-tabs-window
          :model-value="tab"
          class="pa-4"
        >
          <v-tabs-window-item value="config">
            <v-alert
              v-if="application.errorMessage"
              type="error"
              variant="tonal"
              class="mb-4"
            >
              <i18n-t
                keypath="validatedError"
                tag="p"
              >
                <template #bold>
                  <b>{{ t('validatedErrorBold') }}</b>
                </template>
              </i18n-t>
              <p
                class="mb-0"
                v-html="/*eslint-disable-line vue/no-v-html*/application.errorMessage"
              />
              <df-agent-chat-action
                v-if="can('writeConfig')"
                :visible-prompt="t('fixErrorPrompt')"
                :hidden-context="errorContext(maintenanceApp)"
                :title="t('fixWithAssistant')"
                action-id="fix-application-error"
                class="mt-2"
              />
            </v-alert>
            <v-btn
              v-if="can('writeConfig')"
              :to="`/application/${application.id}/config`"
              :prepend-icon="mdiSquareEditOutline"
              color="primary"
              variant="flat"
              class="mb-4"
            >
              {{ t('editConfig') }}
            </v-btn>
            <v-card
              variant="outlined"
              class="pa-0"
            >
              <d-frame
                :src="`${applicationLink}?d-frame=true&primary=${encodeURIComponent(theme.current.value.colors.primary as string)}`"
                resize="no"
                aspect-ratio
                sync-params
              />
            </v-card>
          </v-tabs-window-item>

          <!-- fragments are hidden from every listing, this is where they are found -->
          <v-tabs-window-item value="fragments">
            <df-tutorial-alert
              id="application-fragments"
              persistent
            >
              <p class="mb-2">
                {{ t('fragmentsTutorial1') }}
              </p>
              <p>
                {{ t('fragmentsTutorial2') }}
              </p>
            </df-tutorial-alert>
            <fragments-list
              :part-of="{ type: 'application', id: application.id }"
              :fragments="fragments"
              :can-write-parent-config="can('writeConfig')"
              :uses-apps="application.baseApp?.meta?.['df:use-apps'] === 'true'"
              :has-more="hasMoreFragments"
              @load-more="loadMoreFragments"
            />
          </v-tabs-window-item>
        </v-tabs-window>
      </template>
    </df-section-tabs>

    <!-- Share section -->
    <df-section-tabs
      v-if="sections.share"
      id="share"
      :min-height="250"
      :title="sections.share.title"
      :tabs="sections.share.tabs"
      :svg="shareSvg"
      svg-no-margin
    >
      <template #content="{ tab }">
        <v-tabs-window
          :model-value="tab"
          class="pa-4"
        >
          <v-tabs-window-item value="permissions">
            <permissions-editor
              v-if="application"
              :model-value="permissions"
              :resource="application"
              :disabled="!can('setPermissions')"
              :has-private-parents="hasPrivateParents"
              resource-type="applications"
              @save="onSavePermissions"
            />
          </v-tabs-window-item>

          <v-tabs-window-item value="protected-links">
            <application-protected-links />
          </v-tabs-window-item>

          <v-tabs-window-item value="publication-sites">
            <application-publication-sites />
          </v-tabs-window-item>

          <v-tabs-window-item value="integration">
            <embed-integration
              :resource="application"
              resource-type="applications"
            />
          </v-tabs-window-item>
        </v-tabs-window>
      </template>
    </df-section-tabs>

    <!-- Activity section -->
    <df-section-tabs
      v-if="sections.activity"
      id="activity"
      v-model="activityTab"
      :min-height="550"
      :title="sections.activity.title"
      :tabs="sections.activity.tabs"
      :svg="activitySvg"
    >
      <template #content="{ tab }">
        <v-tabs-window
          :model-value="tab"
          class="pa-4"
        >
          <v-tabs-window-item
            v-if="$uiConfig.eventsIntegration"
            value="traceability"
          >
            <event-traceability
              :resource-id="application.id"
              resource-type="application"
            />
          </v-tabs-window-item>
          <v-tabs-window-item
            v-if="$uiConfig.metricsIntegration"
            value="audience"
          >
            <metrics-audience
              :resource-id="application.id"
              resource-type="application"
            />
          </v-tabs-window-item>
          <v-tabs-window-item
            v-if="$uiConfig.eventsIntegration"
            value="notifications"
          >
            <event-notifications
              :resource="application"
              resource-type="application"
            />
          </v-tabs-window-item>
          <v-tabs-window-item
            v-if="$uiConfig.eventsIntegration && can('setPermissions')"
            value="webhooks"
          >
            <event-webhooks
              :resource="application"
              resource-type="application"
            />
          </v-tabs-window-item>
        </v-tabs-window>
      </template>
    </df-section-tabs>

    <!-- Danger zone section -->
    <df-section-tabs
      v-if="sections.dangerZone"
      id="danger-zone"
      :svg="securitySvg"
      :title="sections.dangerZone.title"
      color="admin"
      svg-no-margin
    >
      <template #content>
        <v-list class="py-0">
          <v-list-item
            v-if="can('delete') && !application.partOf"
            :prepend-icon="mdiAccountSwitch"
            class="py-4"
          >
            <div class="text-body-large font-weight-bold">
              {{ t('changeOwner') }}
            </div>
            <div class="text-body-medium text-medium-emphasis">
              {{ t('changeOwnerDesc') }}
            </div>
            <template #append>
              <v-btn
                variant="outlined"
                color="error"
                class="ml-4 align-self-center"
                @click="showOwnerDialog = true"
              >
                {{ t('changeOwner') }}
              </v-btn>
            </template>
          </v-list-item>

          <v-list-item
            v-if="application.partOf && can('delete') && can('setPermissions')"
            :prepend-icon="mdiPuzzle"
            class="py-4"
          >
            <div class="text-body-large font-weight-bold">
              {{ t('detach') }}
            </div>
            <div class="text-body-medium text-medium-emphasis">
              {{ t('detachDesc') }}
            </div>
            <template #append>
              <v-btn
                :loading="confirmDetach.loading.value"
                variant="outlined"
                color="error"
                class="ml-4 align-self-center"
                @click="confirmDetach.execute()"
              >
                {{ t('detach') }}
              </v-btn>
            </template>
          </v-list-item>

          <v-list-item
            v-if="attachParent && can('delete') && can('setPermissions')"
            :prepend-icon="mdiPuzzle"
            class="py-4"
          >
            <div class="text-body-large font-weight-bold">
              {{ t('attach') }}
            </div>
            <div class="text-body-medium text-medium-emphasis">
              {{ t('attachDesc', { parent: attachParent.title }) }}
            </div>
            <template #append>
              <v-btn
                variant="outlined"
                color="error"
                class="ml-4 align-self-center"
                @click="showAttachDialog = true"
              >
                {{ t('attach') }}
              </v-btn>
            </template>
          </v-list-item>

          <v-divider v-if="can('delete')" />

          <v-list-item
            v-if="can('delete')"
            :prepend-icon="mdiDelete"
            class="py-4"
          >
            <div class="text-body-large font-weight-bold">
              {{ t('deleteApp') }}
            </div>
            <div class="text-body-medium text-medium-emphasis">
              {{ binShelves ? t('deleteAppBinDesc', { n: binSettings.retentionDays.value }) : t('deleteAppDesc') }}
            </div>
            <template #append>
              <v-btn
                variant="outlined"
                color="error"
                class="ml-4 align-self-center"
                @click="showDeleteDialog = true"
              >
                {{ t('deleteApp') }}
              </v-btn>
            </template>
          </v-list-item>
        </v-list>
      </template>
    </df-section-tabs>

    <owner-change-dialog
      v-if="can('delete') && !application.partOf"
      v-model="showOwnerDialog"
      :resource="application"
      :nb-fragments="nbFragments"
      resource-type="applications"
      @changed="store.applicationFetch.refresh()"
    />

    <fragment-attach-dialog
      v-if="attachParent && can('delete') && can('setPermissions')"
      v-model="showAttachDialog"
      :resource="application"
      :parent="attachParent"
      resource-type="applications"
      @changed="store.applicationFetch.refresh()"
    />

    <v-dialog
      v-model="showDeleteDialog"
      max-width="500"
    >
      <v-card
        :title="t('deleteApp')"
        :loading="confirmRemove.loading.value ? 'warning' : undefined"
      >
        <v-card-text>
          <template v-if="binShelves">
            <p>{{ t('deleteBinMsg', { title: application?.title }) }}</p>
            <p class="mt-2">
              {{ t('deleteBinInaccessible') }}
            </p>
            <p class="mt-2">
              {{ t('deleteBinRestore', { n: binSettings.retentionDays.value }) }}
            </p>
          </template>
          <template v-else>
            {{ t('deleteMsg', { title: application?.title }) }}
          </template>
          <v-alert
            v-if="nbFragments"
            type="warning"
            variant="tonal"
            class="mt-4"
          >
            {{ t('deleteFragmentsWarning', { count: nbFragments }) }}
          </v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            :disabled="confirmRemove.loading.value"
            @click="showDeleteDialog = false"
          >
            {{ t('no') }}
          </v-btn>
          <v-btn
            v-if="nbFragments"
            :loading="confirmDetachAllAndRemove.loading.value"
            color="warning"
            variant="outlined"
            @click="confirmDetachAllAndRemove.execute()"
          >
            {{ t('detachFirst') }}
          </v-btn>
          <v-btn
            :loading="confirmRemove.loading.value"
            color="warning"
            variant="flat"
            @click="confirmRemove.execute()"
          >
            {{ t('yes') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <df-navigation-right>
      <application-actions />
      <df-toc :sections="tocSections" />
    </df-navigation-right>
  </v-container>
</template>

<i18n lang="yaml">
en:
  applications: Applications
  informationsSubtitle: Find the general and technical information for this application.
  metadata: Metadata
  info: Information
  attachments: Attachments
  fragments: Fragments
  fragmentsTutorial1: "A fragment is a resource that only exists to serve this application. For example a utility dataset it displays, or a sub-application embedded in a dashboard."
  fragmentsTutorial2: "Fragments appear in no listing, this is where they are found. They have the same owner as this application and their access derives from its own, they are neither shared nor published on their own, and they are deleted with it."
  datasets: Used datasets
  childrenApps: Used applications
  render: Render
  config: Configuration
  editConfig: Edit configuration
  validatedError: "Error in the {bold}"
  validatedErrorBold: validated version
  share: Share
  permissions: Permissions
  protectedLink: Protected link
  publicationSites: Portals
  integration: Embed in a website
  tracking: Tracking
  traceability: Traceability
  audience: Audience
  notifications: Notifications
  webhooks: Webhooks
  upgradeAvailable: "Version {version} available"
  upgradeAction: Upgrade
  upgradeWithAssistant: Upgrade with the assistant
  upgradePrompt: "Upgrade this application to version {version} without losing what it shows."
  deprecatedModel: This application model is deprecated.
  migrateWithAssistant: Migrate with the assistant
  migratePrompt: Move this application to the model that replaces its deprecated one, without losing what it shows.
  fixWithAssistant: Fix with the assistant
  fixErrorPrompt: This application reports an error. Help me fix it.
  upgradeTitle: Version upgrade
  upgradeConfirm: "Do you want to upgrade the application to version {version}? The application will be reconfigured with the new version."
  details: Details
  save: Save
  saved: Changes were saved
  permissionsUpdated: Permissions were updated
  confirmCancelText: Do you want to discard your changes?
  cancel: Cancel
  upgrade: Upgrade
  dangerZone: Danger Zone
  changeOwner: Change owner
  changeOwnerDesc: Transfer this application to another owner.
  detach: Detach from parent
  detachDesc: This resource becomes an independent application again, with the permissions it currently carries.
  detachSuccess: The application was detached.
  attach: Attach to the parent application
  attachDesc: "This application is only embedded in “{parent}”: make it a fragment of this application, hidden from listings and deleted with it."
  deleteFragmentsWarning: "This application has {count} fragment(s) that will be deleted with it."
  detachFirst: Detach first
  deleteApp: Delete application
  deleteAppSuccess: Application was deleted successfully.
  deleteAppDesc: Deletion is permanent and configuration cannot be recovered.
  deleteAppBinDesc: The application will be moved to the bin, an admin will be able to restore it for {n} days.
  deleteBinMsg: Do you really want to delete the application "{title}"?
  deleteBinInaccessible: The application will be moved to the bin and will immediately become inaccessible (portals, embeds, visualization pages).
  deleteBinRestore: An admin will be able to restore it for {n} days, after which it will be permanently deleted.
  deleteMsg: Do you really want to delete the application "{title}"? Deletion is permanent and the application configuration cannot be recovered.
  yes: Yes
  no: No
fr:
  applications: Applications
  informationsSubtitle: Retrouvez les informations générales et techniques de l'application.
  metadata: Métadonnées
  info: Informations
  attachments: Pièces jointes
  fragments: Fragments
  fragmentsTutorial1: "Un fragment est une ressource qui n'existe que pour servir cette application. Par exemple un jeu de données utilitaire qu'elle affiche, ou une sous-application intégrée dans un tableau de bord."
  fragmentsTutorial2: "Les fragments n'apparaissent dans aucune liste, c'est ici qu'on les retrouve. Ils ont le même propriétaire que cette application et leurs accès découlent des siens, ils ne sont ni partagés ni publiés en propre et ils sont supprimés avec elle."
  datasets: Jeux de données utilisés
  childrenApps: Applications utilisées
  render: Rendu
  config: Configuration
  editConfig: Éditer la configuration
  validatedError: "Erreur dans la {bold}"
  validatedErrorBold: version validée
  share: Permissions & partage
  permissions: Permissions
  protectedLink: Lien protégé
  publicationSites: Portails
  integration: Intégrer dans un site
  tracking: Suivi
  traceability: Traçabilité
  audience: Audience
  notifications: Notifications
  webhooks: Webhooks
  upgradeAvailable: "Version {version} disponible"
  upgradeAction: Mettre à jour
  upgradeWithAssistant: Mettre à jour avec l'assistant
  upgradePrompt: "Mets à jour cette application vers la version {version} sans perdre ce qu'elle montre."
  deprecatedModel: Ce modèle d'application est déprécié.
  migrateWithAssistant: Migrer avec l'assistant
  migratePrompt: Passe cette application sur le modèle qui remplace son modèle déprécié, sans perdre ce qu'elle montre.
  fixWithAssistant: Résoudre avec l'assistant
  fixErrorPrompt: Cette application signale une erreur. Aide-moi à la résoudre.
  upgradeTitle: Mise à jour de version
  upgradeConfirm: "Voulez-vous mettre à jour l'application vers la version {version} ? L'application sera reconfigurée avec la nouvelle version."
  details: Détails
  save: Enregistrer
  saved: Les modifications ont été enregistrées
  permissionsUpdated: Les permissions ont été mises à jour
  confirmCancelText: Souhaitez-vous annuler vos modifications ?
  cancel: Annuler
  upgrade: Mettre à jour
  dangerZone: Zone de danger
  changeOwner: Changer le propriétaire
  changeOwnerDesc: Transférer cette application à un autre propriétaire.
  detach: Détacher du parent
  detachDesc: Cette ressource redevient une application indépendante, avec les permissions qu'elle porte actuellement.
  detachSuccess: L'application a été détachée.
  attach: Rattacher à l'application parente
  attachDesc: "Cette application n'est intégrée que dans « {parent} » : en faire un fragment de cette application, masqué des listes et supprimé avec elle."
  deleteFragmentsWarning: "Cette application a {count} fragment(s) qui seront supprimés avec elle."
  detachFirst: Détacher d'abord
  deleteApp: Supprimer l'application
  deleteAppSuccess: L'application a bien été supprimée.
  deleteAppDesc: La suppression est définitive et la configuration ne pourra pas être récupérée.
  deleteAppBinDesc: L'application sera placée dans la corbeille, un administrateur pourra la restaurer pendant {n} jours.
  deleteBinMsg: Voulez-vous vraiment supprimer l'application "{title}" ?
  deleteBinInaccessible: L'application sera placée dans la corbeille et deviendra immédiatement inaccessible (portails, intégrations, pages de visualisation).
  deleteBinRestore: Un administrateur pourra la restaurer pendant {n} jours, après quoi elle sera définitivement supprimée.
  deleteMsg: Voulez-vous vraiment supprimer l'application "{title}" ? La suppression est définitive et la configuration de l'application ne pourra pas être récupérée.
  yes: Oui
  no: Non
</i18n>

<script setup lang="ts">
import type { Permission } from '#api/types'
import type { ViewMode } from '~/composables/use-view-mode'
import ConfirmMenu from '~/components/confirm-menu.vue'
import { useAgentLeaveGuard } from '~/composables/use-agent-leave-guard'
import { useTheme } from 'vuetify'
import { mdiAccountSwitch, mdiBell, mdiCancel, mdiChartBar, mdiClipboardTextClock, mdiCloudKey, mdiCodeTags, mdiDatabase, mdiDelete, mdiImageMultiple, mdiInformation, mdiPaperclip, mdiPresentation, mdiPuzzle, mdiSecurity, mdiSquareEditOutline, mdiWebhook } from '@mdi/js'
import informationsSvg from '~/assets/svg/data-process-two-color.svg?raw'
import checklistSvg from '~/assets/svg/checklist-two-color.svg?raw'
import creativeSvg from '~/assets/svg/creative-process-two-color.svg?raw'
import shareSvg from '~/assets/svg/share-two-color.svg?raw'
import activitySvg from '~/assets/svg/progress-two-color.svg?raw'
import securitySvg from '~/assets/svg/security-two-color.svg?raw'
import { useApplicationVersions } from '~/composables/application/versions'
import { useApplicationWatch } from '~/composables/application/watch'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'
import { useBinSettings } from '~/composables/use-bin-settings'
import { useAgentApplicationMetadataTools } from '~/composables/application/agent-metadata-tools'
import { useAgentApplicationPageGuidance } from '~/composables/application/agent-page-guidance-tools'
import { $uiConfig, $apiPath } from '~/context'
import { usePermissions } from '~/composables/use-permissions'
import { DfAgentChatAction } from '@data-fair/lib-vuetify-agents'
import { upgradeContext, deprecatedContext, errorContext, type MaintenanceApp } from '~/composables/application/agent-maintenance-actions-logic'

// the audience is reserved to the admins and contributors of the active account (metrics checks it too)
const { canContribDep } = usePermissions()

const { t, locale } = useI18n()
const route = useRoute<'/application/[id]/'>()
const router = useRouter()
const theme = useTheme()

const breadcrumbs = useBreadcrumbs()
const metadataTab = ref('info')
const renderTab = ref('config')
const activityTab = ref('traceability')

const store = useApplicationStore()
const { application, applicationLink, can, patch, remove, configFetch, datasetsFetch, childrenAppsFetch, baseAppFetch, permissions, permissionsFetch, savePermissions, fragments, nbFragments, hasMoreFragments, loadMoreFragments, detach } = store
const datasetsViewMode = ref<ViewMode>('grid')
const childrenAppsViewMode = ref<ViewMode>('grid')

const { sendUiNotif } = useUiNotif()

const onSavePermissions = async (newPermissions: Permission[]) => {
  await savePermissions(newPermissions)
  sendUiNotif({ type: 'success', msg: t('permissionsUpdated') })
}
const { availableVersions } = useApplicationVersions(store)

useApplicationWatch(['draft-error', 'error'], store)

const metadataEditFetch = useEditFetch<any>(`${$apiPath}/applications/${route.params.id}`, {
  patch: true,
  fetchAfterSave: true,
  saveOptions: {
    success: t('saved')
  }
})

watch(metadataEditFetch.serverData, (d) => {
  if (d) application.value = d as any
})

// Sync store.application.image back to metadataEditFetch when changed externally (e.g. thumbnail set from attachments tab)
watch(() => application.value?.image, (newImage) => {
  if (metadataEditFetch.serverData.value && metadataEditFetch.serverData.value.image !== newImage) {
    const wasUnchanged = metadataEditFetch.data.value?.image === metadataEditFetch.serverData.value.image
    metadataEditFetch.serverData.value.image = newImage
    if (wasUnchanged && metadataEditFetch.data.value) {
      metadataEditFetch.data.value.image = newImage
    }
  }
})

useAgentLeaveGuard(metadataEditFetch.hasDiff, { locale, label: 'metadata card' })

// Agent tools for metadata editing
useAgentApplicationMetadataTools(
  locale,
  (s) => { if (metadataEditFetch.data.value) metadataEditFetch.data.value.summary = s },
  (d) => { if (metadataEditFetch.data.value) metadataEditFetch.data.value.description = d }
)

const showUpgradeDialog = ref(false)
const showOwnerDialog = ref(false)
const showDeleteDialog = ref(false)

// with the bin of the owner organization active, a deletion shelves the application
const session = useSession()
const binSettings = useBinSettings()
const binShelves = computed(() => binSettings.active.value && application.value?.owner.type === 'organization' && application.value.owner.id === session.account.value?.id)
const upgrading = ref(false)

// Fetch additional data once application is loaded
watch(application, (app) => {
  if (!app) return
  breadcrumbs.receive({
    breadcrumbs: [
      { text: t('applications'), to: '/applications' },
      { text: app.title || app.id }
    ]
  })
  if (!configFetch.initialized.value) configFetch.refresh()
  if (!baseAppFetch.initialized.value) baseAppFetch.refresh()
  if (can('getPermissions') && !permissionsFetch.initialized.value) permissionsFetch.refresh()
}, { immediate: true })

// Refetch on every config change: the store outlives this page, so an edit made on the config page must show up here
watch(() => store.config.value, (conf) => {
  if (!conf) return
  datasetsFetch.refresh()
  childrenAppsFetch.refresh()
}, { immediate: true })

// a null url means the config no longer references any: ignore the stale previous response
const datasets = computed(() => (datasetsFetch.fullUrl.value && datasetsFetch.data.value?.results) || [])
const childrenApps = computed(() => (childrenAppsFetch.fullUrl.value && childrenAppsFetch.data.value?.results) || [])

const hasPrivateParents = computed(() =>
  datasets.value.some(d => d.visibility === 'private' || d.visibility === 'protected')
)

const upgradeAvailable = computed(() => {
  if (!availableVersions.value?.length) return null
  const currentVersion = baseAppFetch.data.value?.version
  if (!currentVersion) return null
  const latest = availableVersions.value[0]
  if (latest.version === currentVersion) return null
  return latest
})

// what the maintenance actions tell the assistant: the base application as this page reads it
const maintenanceApp = computed<MaintenanceApp>(() => {
  const baseApp = baseAppFetch.data.value
  return {
    id: application.value?.id ?? '',
    title: application.value?.title,
    // stored as an app sent it: a string, or an object with a message
    errorMessage: typeof application.value?.errorMessage === 'object' ? application.value.errorMessage.message : application.value?.errorMessage,
    baseApp: {
      title: baseApp?.title,
      version: baseApp?.version,
      url: baseApp?.url,
      description: baseApp?.description,
      deprecated: baseApp?.deprecated,
      upgrade: upgradeAvailable.value ? { url: upgradeAvailable.value.url, version: upgradeAvailable.value.version, title: upgradeAvailable.value.title } : undefined
    }
  }
})

const confirmUpgrade = async () => {
  if (!upgradeAvailable.value) return
  upgrading.value = true
  try {
    await patch({ urlDraft: upgradeAvailable.value.url })
    showUpgradeDialog.value = false
    await router.push(`/application/${route.params.id}/config`)
  } finally {
    upgrading.value = false
  }
}

const confirmRemove = useAsyncAction(async () => {
  await remove()
  await router.push('/applications')
}, { success: t('deleteAppSuccess') })

const showAttachDialog = ref(false)
// attaching is only proposed towards a parent already known to use this application: the single
// application (typically a dashboard) having it in its configuration, with the same owner (a fragment
// has exactly its parent's owner), not itself a fragment (one level only) and whose configuration
// the user can write (required by the API: a sub-application's config can grant operations on the
// parent's dataset fragments). Embedded in several applications, it is shared: nothing is proposed.
const attachParent = computed(() => {
  const a = application.value
  if (!a || a.partOf || nbFragments.value || store.nbParentApps.value !== 1) return null
  const parent = store.parentApps.value[0]
  if (!parent || parent.partOf || !parent.userPermissions?.includes('writeConfig')) return null
  const sameOwner = parent.owner?.type === a.owner.type && parent.owner?.id === a.owner.id && (parent.owner?.department ?? null) === (a.owner.department ?? null)
  return sameOwner ? parent : null
})
const confirmDetach = useAsyncAction(async () => {
  await detach()
  await store.applicationFetch.refresh()
}, { success: t('detachSuccess') })

const confirmDetachAllAndRemove = useAsyncAction(async () => {
  for (const fragment of fragments.value.datasets) {
    await $fetch(`datasets/${fragment.id}`, { method: 'PATCH', body: { partOf: null } })
  }
  for (const fragment of fragments.value.applications) {
    await $fetch(`applications/${fragment.id}`, { method: 'PATCH', body: { partOf: null } })
  }
  await remove()
  await router.push('/applications')
}, { success: t('deleteAppSuccess') })

const sections = computedDeepDiff(() => {
  if (!application.value) return {} as Record<string, { title: string, subtitle?: string, tabs?: any[], agentDesc?: string }>

  const result: Record<string, { title: string, subtitle?: string, tabs?: any[], agentDesc?: string }> = {}

  // Informations section
  result.informations = {
    title: t('info'),
    subtitle: t('informationsSubtitle'),
    agentDesc: 'Read-only overview of the application: owner, application model (base app) and version, key dates. No edit controls here — descriptive metadata is edited in the Metadata section below. A fragment also shows a link to its parent application.'
  }

  // Metadata section
  const metadataTabs: any[] = [
    { key: 'info', title: t('info'), icon: mdiInformation, color: metadataEditFetch.hasDiff.value ? 'accent' : undefined, agentDesc: 'Edit form for descriptive metadata: title, summary, description (markdown), topics, thumbnail image. Two in-form help buttons: next to the summary → the write-application-summary skill (≤300 char summary); next to the description → the write-application-description skill (500-2000 char markdown).' },
  ]
  if (!application.value.partOf) {
    metadataTabs.push({ key: 'attachments', title: t('attachments'), icon: mdiPaperclip, agentDesc: 'Upload/edit/delete file attachments for the application; an attachment can be set as the thumbnail.' })
  }
  if (datasets.value.length) {
    metadataTabs.push({ key: 'datasets', title: t('datasets'), icon: mdiDatabase, agentDesc: 'The datasets used by this application (read-only cards).' })
  }
  if (childrenApps.value.length) {
    metadataTabs.push({ key: 'children-apps', title: t('childrenApps'), icon: mdiImageMultiple, agentDesc: 'Other applications used by this application (read-only cards).' })
  }
  result.metadata = { title: t('metadata'), tabs: metadataTabs, agentDesc: 'Descriptive metadata edition. Save / cancel buttons appear in the section header when there are unsaved changes.' }

  // Render section
  const renderTabs: any[] = [{ key: 'config', title: t('config'), icon: mdiSquareEditOutline, agentDesc: 'Live preview of the application with an "Edit configuration" button leading to the full-screen config editor (where the appConfig_ form tools and their app-config-form skill assist). Use get_application_config to read the current validated configuration.' }]
  // fragments are hidden from every listing, this tab is where they are found
  if (!application.value.partOf) {
    renderTabs.push({ key: 'fragments', title: t('fragments'), icon: mdiPuzzle, agentDesc: 'Sub-applications and utility datasets that are fragments of this application (partOf): hidden from every other listing, listed only here, deleted with it. On a base app embedding applications, a "New application fragment" button creates a sub-application.' })
  }
  result.render = {
    title: t('render'),
    tabs: renderTabs,
    agentDesc: 'Rendered application and entry point to its configuration.'
  }

  // Share section: a fragment is shared through its parent, it has nothing of its own to share
  const shareTabs = []
  if (can('getPermissions') && !application.value.partOf) {
    shareTabs.push({ key: 'permissions', title: t('permissions'), icon: mdiSecurity, agentDesc: 'Grant read / admin permissions to users, organisations, departments or partners, or open access to "anyone".' })
  }
  if (can('getKeys') && !application.value.partOf) {
    shareTabs.push({ key: 'protected-links', title: t('protectedLink'), icon: mdiCloudKey, agentDesc: 'Manage protected links — unconnected access to the application via signed URLs.' })
  }
  if (!$uiConfig.disablePublicationSites && !application.value.partOf) {
    shareTabs.push({ key: 'publication-sites', title: t('publicationSites'), icon: mdiPresentation, agentDesc: 'Publish or unpublish this application on the organisation\'s data portals.' })
  }
  if (!application.value.partOf) shareTabs.push({ key: 'integration', title: t('integration'), icon: mdiCodeTags, agentDesc: 'Ready-to-copy iframe / embed snippets to integrate this application into external pages.' })
  if (shareTabs.length) {
    result.share = { title: t('share'), tabs: shareTabs, agentDesc: 'Access control and publication settings for this application.' }
  }

  const activityTabs = []
  if ($uiConfig.eventsIntegration && can('readJournal')) {
    activityTabs.push({ key: 'traceability', title: t('traceability'), icon: mdiClipboardTextClock, agentDesc: 'Audit trail of user actions on this application (who did what, when).' })
  }
  if ($uiConfig.metricsIntegration && can('readJournal') && canContribDep.value) {
    activityTabs.push({ key: 'audience', title: t('audience'), icon: mdiChartBar, agentDesc: 'Audience of this application over a period, from the metrics service: openings, API calls sent from its pages and the volume they loaded, their history, the datasets it reads, and the openings by calling site, user category and consumer.' })
  }
  if ($uiConfig.eventsIntegration) {
    activityTabs.push({ key: 'notifications', title: t('notifications'), icon: mdiBell, agentDesc: 'Subscribe to in-app / email notifications for events on this application.' })
    if (can('setPermissions')) {
      activityTabs.push({ key: 'webhooks', title: t('webhooks'), icon: mdiWebhook, agentDesc: 'Configure webhooks fired on events for this application.' })
    }
  }
  // the audience does not depend on the events integration
  if (activityTabs.length) {
    result.activity = { title: t('tracking'), tabs: activityTabs, agentDesc: 'Activity tracking for this application.' }
  }

  if (can('delete')) {
    result.dangerZone = { title: t('dangerZone'), tabs: [], agentDesc: 'Destructive operations: change owner, attach to / detach from a parent application, delete the application.' }
  }

  return result
})

// v-tabs highlights the first tab when the default one is missing (traceability without the events
// integration) but leaves the window on the missing one
watch(() => sections.value.activity?.tabs, (tabs) => {
  if (tabs?.length && !tabs.some((tab: any) => tab.key === activityTab.value)) activityTab.value = tabs[0].key
}, { immediate: true })

const tocSections = computed(() => {
  return Object.entries(sections.value).map(([id, s]) => ({
    id: id === 'dangerZone' ? 'danger-zone' : id,
    title: s.title
  }))
})

useAgentApplicationPageGuidance(locale, sections)
</script>

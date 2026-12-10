<template>
  <v-container v-if="dataset">
    <!-- Show dataset status -->
    <dataset-status v-if="dataset.status === 'error' || !!dataset.draftReason" />

    <!-- Metadata details -->
    <df-section-tabs
      v-if="sections.informations"
      id="informations"
      :title="sections.informations.title"
      :subtitle="sections.informations.subtitle"
      :svg="informationsSvg"
    >
      <template #windows>
        <dataset-metadata-details class="mb-4" />
      </template>
    </df-section-tabs>

    <!-- Structure section -->
    <df-section-tabs
      v-if="sections.structure"
      id="structure"
      v-model="structureTab"
      :title="sections.structure.title"
      :tabs="sections.structure.tabs"
      :svg="buildingSvg"
    >
      <template #actions>
        <confirm-menu
          v-if="structureHasRealDiff"
          :btn-props="{ color: 'warning', variant: 'tonal' }"
          :label="t('cancel')"
          :text="t('confirmCancelText')"
          :icon="mdiCancel"
          yes-color="warning"
          @confirm="structureEditFetch.cancel()"
        />
        <v-btn
          v-if="structureHasRealDiff"
          :disabled="!masterDataFormValid || hasInvalidExtension"
          :loading="structureEditFetch.save.loading.value"
          class="ml-2"
          color="accent"
          variant="flat"
          @click="saveStructure()"
        >
          {{ t('save') }}
        </v-btn>
        <df-agent-chat-action
          v-if="structureHasRealDiff"
          :visible-prompt="t('summarizeChanges')"
          :hidden-context="'Summarize everything that is waiting to be saved on this dataset — metadata card and structure alike — following the summarize-dataset-changes skill, so the user can check what they are about to save.'"
          :btn-props="{ class: 'ml-2' }"
          :title="t('summarizeChanges')"
          action-id="summarize-structure-changes"
        />
      </template>

      <template #windows>
        <v-tabs-window-item value="schema">
          <dataset-schema-edit
            v-if="structureEditFetch.data.value"
            v-model="structureEditFetch.data.value.schema"
            :original-schema="structureEditFetch.serverData.value?.schema"
            :primary-key="structureEditFetch.data.value.primaryKey"
            :projection="structureEditFetch.data.value.projection ?? null"
            :conforms-to="structureEditFetch.data.value.conformsTo ?? null"
            :original-conforms-to="structureEditFetch.serverData.value?.conformsTo ?? null"
            :owner="dataset?.owner ?? null"
            :conforms-to-active="!!datasetsMetadata?.conformsTo?.active"
            :attachments-as-image="structureEditFetch.data.value.attachmentsAsImage"
            @update:primary-key="pk => { if (structureEditFetch.data.value) structureEditFetch.data.value.primaryKey = pk }"
            @update:projection="p => { if (structureEditFetch.data.value) structureEditFetch.data.value.projection = p }"
            @update:conforms-to="c => { if (structureEditFetch.data.value) structureEditFetch.data.value.conformsTo = c }"
            @update:attachments-as-image="v => { if (structureEditFetch.data.value) structureEditFetch.data.value.attachmentsAsImage = v }"
          />
        </v-tabs-window-item>

        <v-tabs-window-item value="constraints">
          <v-form v-if="structureEditFetch.data.value && !dataset?.isVirtual && !dataset?.isMetaOnly">
            <dataset-constraints
              :model-value="structureEditFetch.data.value.constraints"
              :dataset-schema="structureEditFetch.data.value.schema"
              :editable="true"
              @update:model-value="c => { if (structureEditFetch.data.value) structureEditFetch.data.value.constraints = c }"
            />
          </v-form>
        </v-tabs-window-item>

        <v-tabs-window-item value="extensions">
          <dataset-extension
            v-if="structureEditFetch.data.value"
            v-model="structureEditFetch.data.value"
            @refresh="onRefreshExtension"
          />
        </v-tabs-window-item>

        <v-tabs-window-item value="rest-config">
          <dataset-rest-config
            v-if="structureEditFetch.data.value && dataset?.isRest"
            :rest="structureEditFetch.data.value.rest"
            :server-rest="structureEditFetch.serverData.value?.rest"
            :dataset="structureEditFetch.data.value"
            @update:rest="r => { if (structureEditFetch.data.value) structureEditFetch.data.value.rest = r }"
          />
        </v-tabs-window-item>

        <!-- fragments are hidden from every listing, this is where they are found -->
        <v-tabs-window-item value="fragments">
          <df-tutorial-alert
            v-if="!dataset.isMetaOnly"
            id="dataset-fragments"
            persistent
          >
            <p class="mb-2">
              {{ t('fragmentsTutorial1') }}
            </p>
            <p class="mb-2">
              {{ t('fragmentsTutorial2') }}
            </p>
            <p>
              {{ t('fragmentsTutorial3') }}
            </p>
          </df-tutorial-alert>
          <fragments-list
            :part-of="{ type: 'dataset', id: dataset.id }"
            :fragments="fragments"
            :has-more="hasMoreFragments"
            :sources="dataset.isVirtual ? (dataset.virtual?.children ?? []) : null"
            :can-add-source="can('writeDescriptionBreaking').value && !structureHasRealDiff"
            :adding-source="addFragmentToSources.loading.value ? addingSourceId : null"
            @load-more="loadMoreFragments"
            @add-source="(fragmentId: string) => { addingSourceId = fragmentId; addFragmentToSources.execute(fragmentId) }"
          >
            <template
              v-if="canContribDep"
              #actions
            >
              <dataset-fragment-attach-menu
                :parent="dataset"
                @attached="store.fragmentsFetch.refresh()"
              />
            </template>
          </fragments-list>
        </v-tabs-window-item>

        <v-tabs-window-item value="virtual">
          <dataset-virtual
            v-if="structureEditFetch.data.value"
            v-model="structureEditFetch.data.value"
          />
        </v-tabs-window-item>

        <v-tabs-window-item value="master-data">
          <dataset-master-data
            v-if="structureEditFetch.data.value"
            v-model="structureEditFetch.data.value"
            @update:valid="v => masterDataFormValid = v"
          />
        </v-tabs-window-item>
      </template>
    </df-section-tabs>

    <!-- Metadata section -->
    <df-section-tabs
      v-if="sections.metadata"
      id="metadata"
      v-model="metadataTab"
      :title="sections.metadata.title"
      :tabs="sections.metadata.tabs"
      :svg="metadataSvg"
    >
      <template #actions>
        <dataset-metadata-completeness
          v-if="metadataEditFetch.data.value"
          :dataset="metadataEditFetch.data.value"
          :datasets-metadata="datasetsMetadata"
        />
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
          @click="saveMetadata()"
        >
          {{ t('save') }}
        </v-btn>
        <df-agent-chat-action
          v-if="metadataEditFetch.hasDiff.value"
          :visible-prompt="t('summarizeChanges')"
          :hidden-context="'Summarize everything that is waiting to be saved on this dataset — metadata card and structure alike — following the summarize-dataset-changes skill, so the user can check what they are about to save.'"
          :btn-props="{ class: 'ml-2' }"
          :title="t('summarizeChanges')"
          action-id="summarize-metadata-changes"
        />
      </template>

      <template #windows>
        <v-tabs-window-item
          v-for="tab of sections.metadata.tabs?.filter((tab: any) => tab.key !== 'attachments')"
          :key="tab.key"
          :value="tab.key"
        >
          <v-form v-if="metadataEditFetch.data.value">
            <dataset-metadata-form
              v-model="metadataEditFetch.data.value"
              :server-data="metadataEditFetch.serverData.value"
              :datasets-metadata="datasetsMetadata"
              :group="tab.key"
            />
          </v-form>
        </v-tabs-window-item>

        <v-tabs-window-item value="attachments">
          <dataset-metadata-attachments />
        </v-tabs-window-item>
      </template>
    </df-section-tabs>

    <!-- Exploration section -->
    <df-section-tabs
      v-if="sections.exploration"
      id="exploration"
      v-model="explorationTab"
      :min-height="200"
      :title="sections.exploration.title"
      :tabs="sections.exploration.tabs"
      :svg="dataSvg"
    >
      <template #windows>
        <v-tabs-window-item
          value="table"
          class="rounded border overflow-hidden"
        >
          <dataset-table
            :height="windowHeight - 300"
            :pagination="true"
            :fullscreen-to="{ path: `/dataset/${route.params.id}/table`, query: route.query }"
          />
        </v-tabs-window-item>

        <v-tabs-window-item
          value="map"
          class="rounded border overflow-hidden"
        >
          <dataset-map :height="windowHeight - 300" />
        </v-tabs-window-item>

        <v-tabs-window-item value="files">
          <dataset-search-files :height="windowHeight - 300" />
        </v-tabs-window-item>

        <v-tabs-window-item value="thumbnails">
          <dataset-thumbnails :height="windowHeight - 300" />
        </v-tabs-window-item>

        <v-tabs-window-item value="revisions">
          <dataset-history />
        </v-tabs-window-item>

        <v-tabs-window-item value="applications">
          <div
            v-if="canContribDep || applications.length"
            class="d-flex align-center flex-wrap ga-2 mb-4"
          >
            <v-btn
              v-if="canContribDep"
              :to="`/new-application?dataset=${dataset.id}`"
              :prepend-icon="mdiPlus"
              color="primary"
              variant="flat"
            >
              {{ t('configureApp') }}
            </v-btn>
            <view-mode-toggle
              v-if="applications.length"
              v-model="applicationsViewMode"
              class="ml-auto"
            />
          </div>
          <p v-if="!applications.length">
            {{ t('noApplications') }}
          </p>
          <v-row v-else-if="applicationsViewMode === 'grid'">
            <v-col
              v-for="app in applications"
              :key="app.id"
              cols="12"
              sm="6"
              md="4"
            >
              <application-card :application="app" />
            </v-col>
          </v-row>
          <v-list
            v-else
            lines="two"
          >
            <application-list-item
              v-for="app in applications"
              :key="app.id"
              :application="app"
            />
          </v-list>
        </v-tabs-window-item>
      </template>
    </df-section-tabs>

    <!-- Share section -->
    <df-section-tabs
      v-if="sections.share"
      id="share"
      v-model="shareTab"
      :min-height="200"
      :title="sections.share.title"
      :tabs="sections.share.tabs"
      :svg="shareSvg"
    >
      <template #content="{ tab }">
        <v-tabs-window
          :model-value="tab"
          class="pa-4"
        >
          <v-tabs-window-item value="permissions">
            <permissions-editor
              v-if="dataset"
              :model-value="permissions"
              :resource="dataset"
              :disabled="!can('setPermissions').value"
              :has-meta-only-fragments="!!dataset.isMetaOnly && nbFragments > 0"
              resource-type="datasets"
              @save="onSavePermissions"
            />
          </v-tabs-window-item>

          <v-tabs-window-item value="readApiKey">
            <dataset-read-api-key />
          </v-tabs-window-item>

          <v-tabs-window-item value="publication-sites">
            <dataset-publication-sites />
          </v-tabs-window-item>

          <!-- Catalog publications -->
          <v-tabs-window-item value="catalog-publications">
            <d-frame
              :key="catalogPublicationsKey"
              :src="catalogPublicationsUrl"
              sync-params
              @notif="(e: any) => sendUiNotif(frameNotifArg(e.detail))"
            />
          </v-tabs-window-item>

          <v-tabs-window-item value="integration">
            <embed-integration
              :resource="dataset"
              resource-type="datasets"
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
          <v-tabs-window-item value="journal">
            <journal-view
              v-if="journal"
              :journal="journal"
              :task-progress="taskProgress"
              type="dataset"
            />
          </v-tabs-window-item>

          <v-tabs-window-item
            v-if="$uiConfig.eventsIntegration"
            value="traceability"
          >
            <event-traceability
              :resource-id="dataset.id"
              resource-type="dataset"
            />
          </v-tabs-window-item>
          <v-tabs-window-item
            v-if="$uiConfig.metricsIntegration"
            value="audience"
          >
            <metrics-audience
              :resource-id="dataset.id"
              resource-type="dataset"
            />
          </v-tabs-window-item>
          <v-tabs-window-item
            v-if="$uiConfig.eventsIntegration"
            value="notifications"
          >
            <event-notifications
              :resource="dataset"
              resource-type="dataset"
            />
          </v-tabs-window-item>
          <v-tabs-window-item
            v-if="$uiConfig.eventsIntegration && can('setPermissions').value"
            value="webhooks"
          >
            <event-webhooks
              :resource="dataset"
              resource-type="dataset"
            />
          </v-tabs-window-item>
          <v-tabs-window-item
            v-if="canReadIntegrity"
            value="integrity"
          >
            <dataset-integrity />
          </v-tabs-window-item>
        </v-tabs-window>
      </template>
    </df-section-tabs>

    <!-- Diagnose section (superadmin only) -->
    <df-section-tabs
      v-if="sections.diagnose"
      id="diagnose"
      v-model="diagnoseTab"
      :svg="dataMaintenanceSvg"
      :title="sections.diagnose.title"
      :subtitle="sections.diagnose.subtitle"
      :tabs="sections.diagnose.tabs"
      color="admin"
      svg-no-margin
    >
      <template #actions>
        <v-btn
          :prepend-icon="mdiRefresh"
          :loading="diagnoseRef?.loading"
          size="small"
          variant="text"
          @click="diagnoseRef?.refresh()"
        >
          {{ t('refresh') }}
        </v-btn>
      </template>
      <template #content="{ tab }">
        <dataset-diagnose
          ref="diagnoseRef"
          :tab="tab"
        />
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
            v-if="canChangeType"
            :prepend-icon="mdiSwapHorizontal"
            class="py-4"
          >
            <div class="text-body-large font-weight-bold">
              {{ t('changeType') }}
            </div>
            <div class="text-body-medium text-medium-emphasis">
              {{ t('changeTypeDesc') }}
            </div>
            <template #append>
              <v-btn
                variant="outlined"
                color="error"
                class="ml-4 align-self-center"
                @click="showChangeTypeDialog = true"
              >
                {{ t('changeType') }}
              </v-btn>
            </template>
          </v-list-item>

          <v-divider v-if="canChangeType && can('changeOwner').value && !dataset.partOf" />

          <v-list-item
            v-if="can('changeOwner').value && !dataset.partOf"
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
            v-if="dataset.partOf && can('changeOwner').value && can('setPermissions').value"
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
            v-if="attachParent && can('changeOwner').value && can('setPermissions').value"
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

          <v-divider v-if="can('changeOwner').value && (canDeleteAllLines || can('delete').value)" />

          <v-list-item
            v-if="canDeleteAllLines"
            :prepend-icon="mdiDeleteSweep"
            class="py-4"
          >
            <div class="text-body-large font-weight-bold">
              {{ t('deleteAllLines') }}
            </div>
            <div class="text-body-medium text-medium-emphasis">
              {{ t('deleteAllLinesDesc') }}
            </div>
            <template #append>
              <v-btn
                variant="outlined"
                color="error"
                class="ml-4 align-self-center"
                @click="showDeleteAllLinesDialog = true"
              >
                {{ t('deleteAllLines') }}
              </v-btn>
            </template>
          </v-list-item>

          <v-divider v-if="canDeleteAllLines && can('delete').value" />

          <v-list-item
            v-if="can('delete').value"
            :prepend-icon="mdiDelete"
            class="py-4"
          >
            <div>
              <div class="text-body-large font-weight-bold">
                {{ t('deleteDataset') }}
              </div>
              <div class="text-body-medium text-medium-emphasis">
                {{ binShelves ? t('deleteDatasetBinDesc', { n: binSettings.retentionDays.value }) : t('deleteDatasetDesc') }}
              </div>
            </div>
            <template #append>
              <v-btn
                variant="outlined"
                color="error"
                class="ml-4 align-self-center"
                @click="showDeleteDialog = true"
              >
                {{ t('deleteDataset') }}
              </v-btn>
            </template>
          </v-list-item>
        </v-list>
      </template>
    </df-section-tabs>

    <dataset-change-type-dialog
      v-if="canChangeType"
      v-model="showChangeTypeDialog"
      :dataset="dataset"
      :nb-fragments="nbFragments"
      :bin-active="binShelves"
      @changed="store.datasetFetch.refresh()"
    />

    <owner-change-dialog
      v-if="can('changeOwner').value && !dataset.partOf"
      v-model="showOwnerDialog"
      :resource="dataset"
      :nb-fragments="nbFragments"
      resource-type="datasets"
      @changed="store.datasetFetch.refresh()"
    />

    <fragment-attach-dialog
      v-if="attachParent && can('changeOwner').value && can('setPermissions').value"
      v-model="showAttachDialog"
      :resource="dataset"
      :parent="attachParent"
      resource-type="datasets"
      @changed="store.datasetFetch.refresh()"
    />

    <v-dialog
      v-model="showDeleteDialog"
      max-width="500"
    >
      <v-card
        :title="t('deleteDataset')"
        :loading="confirmRemove.loading.value ? 'warning' : undefined"
      >
        <v-card-text class="pb-0">
          <template v-if="binShelves">
            <p>{{ t('deleteBinMsg', { title: dataset?.title }) }}</p>
            <p class="mt-2">
              {{ t('deleteBinInaccessible') }}
            </p>
            <p class="mt-2">
              {{ t('deleteBinRestore', { n: binSettings.retentionDays.value }) }}
            </p>
            <p
              v-if="catalogPublicationsCount"
              class="mt-2"
            >
              {{ t('deleteBinCatalogs') }}
            </p>
          </template>
          <template v-else>
            {{ t('deleteMsg', { title: dataset?.title }) }}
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

    <v-dialog
      v-model="showDeleteAllLinesDialog"
      max-width="500"
    >
      <v-card
        :title="t('deleteAllLinesTitle')"
        :loading="confirmDeleteAllLines.loading.value ? 'warning' : undefined"
      >
        <v-card-text class="pb-0">
          {{ t('deleteAllLinesWarning', { title: dataset?.title }) }}
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            :disabled="confirmDeleteAllLines.loading.value"
            @click="showDeleteAllLinesDialog = false"
          >
            {{ t('no') }}
          </v-btn>
          <v-btn
            :loading="confirmDeleteAllLines.loading.value"
            color="warning"
            variant="flat"
            @click="confirmDeleteAllLines.execute()"
          >
            {{ t('yes') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <df-navigation-right>
      <dataset-actions />
      <v-list
        v-if="taskProgress?.task"
        density="compact"
        class="py-0"
        bg-color="background"
      >
        <dataset-task-progress
          :task-progress="taskProgress"
          compact
        />
      </v-list>
      <df-toc :sections="tocSections" />
    </df-navigation-right>
  </v-container>
</template>

<i18n lang="yaml">
en:
  datasets: Datasets
  informationsSubtitle: Find the general and technical information for this dataset.
  structure: Structure
  extensions: Extensions
  restConfig: REST Configuration
  masterData: Master data
  virtual: Virtual dataset
  saved: Changes were saved
  permissionsUpdated: Permissions were updated
  metadata: Metadata
  informations: Information
  generalInformations: General information
  coverage: Additional information
  schema: Schema
  constraints: Constraints
  attachments: Attachments
  fragments: Fragments
  fragmentsTutorial1: "A fragment is a dataset that only exists to feed this virtual dataset. For example one source per territory or per period, prepared separately then gathered here."
  fragmentsTutorial2: "Fragments appear in no listing, this is where they are found. They have the same owner as this virtual dataset and inherit its edit permissions, they are neither shared nor published on their own, and they are deleted with it."
  fragmentsTutorial3: "A new fragment is not used right away. Add it to the sources when it is ready."
  fragmentAddedToSources: The fragment was added to the sources of the dataset.
  save: Save
  cancel: Cancel
  confirmCancelText: Do you want to discard your changes?
  summarizeChanges: Summarize changes
  exploration: Data exploration
  table: Table
  map: Map
  files: Files
  thumbnails: Thumbnails
  revisions: Revisions
  applications: Applications
  configureApp: Configure an application
  noApplications: No application uses this dataset.
  relatedDatasets: See also
  share: Share
  permissions: Permissions
  readApiKey: Read API key
  publicationSites: Portals
  catalogPublications: Remote catalogs
  integration: Embed in a website
  tracking: Tracking
  journal: Journal
  traceability: Traceability
  audience: Audience
  notifications: Notifications
  webhooks: Webhooks
  integrity: Integrity
  diagnose: Diagnose
  diagnoseSubtitle: Technical information for superadmins.
  diagnoseTabEs: Elasticsearch
  diagnoseTabLocks: Locks
  diagnoseTabRaw: Raw JSON
  refresh: Refresh
  dangerZone: Danger Zone
  changeOwner: Change owner
  changeOwnerDesc: Transfer this dataset to another owner.
  changeType: Change the type
  changeTypeDesc: Turn this dataset into a file, editable or metadata-only dataset, keeping its URL and metadata.
  detach: Detach from parent
  detachDesc: This resource becomes an independent dataset again, with the permissions it currently carries.
  detachSuccess: The dataset was detached.
  attach: Attach to the virtual dataset
  attachDesc: "This dataset is only used by “{parent}”: make it a fragment of this virtual dataset, hidden from listings and deleted with it."
  deleteFragmentsWarning: "This dataset has {count} fragment(s) that will be deleted with it."
  detachFirst: Detach first
  deleteAllLines: Delete all lines
  deleteAllLinesDesc: Delete all the lines of the dataset. This action is irreversible.
  deleteAllLinesTitle: Delete all the lines of the dataset
  deleteAllLinesWarning: Do you really want to delete all the lines of the dataset "{title}"? Deletion is permanent and data cannot be recovered.
  deleteDataset: Delete dataset
  deleteDatasetDesc: Deletion is permanent and data cannot be recovered.
  deleteMsg: Do you really want to delete the dataset "{title}"? Deletion is permanent and data cannot be recovered.
  deleteDatasetSuccess: Dataset was deleted successfully.
  deleteDatasetBinDesc: The dataset will be moved to the bin, an admin will be able to restore it for {n} days.
  deleteBinMsg: Do you really want to delete the dataset "{title}"?
  deleteBinInaccessible: The dataset will be moved to the bin and will immediately become inaccessible (API, portals, applications).
  deleteBinRestore: An admin will be able to restore it for {n} days, after which it will be permanently deleted.
  deleteBinCatalogs: Its publications on remote catalogs will be deleted and will not be restored.
  deleteAllLinesSuccess: All lines were deleted successfully.
  yes: Yes
  no: No
fr:
  datasets: Jeux de données
  informationsSubtitle: Retrouvez les informations générales et techniques du jeu de données.
  structure: Structure
  extensions: Enrichissements
  restConfig: Jeu éditable
  masterData: Données de référence
  virtual: Jeu de données virtuel
  saved: Les modifications ont été enregistrées
  permissionsUpdated: Les permissions ont été mises à jour
  metadata: Métadonnées
  informations: Informations
  generalInformations: Informations générales
  coverage: Informations complémentaires
  schema: Schéma
  constraints: Contraintes
  attachments: Pièces jointes
  fragments: Fragments
  fragmentsTutorial1: "Un fragment est un jeu de données qui n'existe que pour alimenter ce jeu de données virtuel. Par exemple une source par territoire ou par période, préparée séparément puis rassemblée ici."
  fragmentsTutorial2: "Les fragments n'apparaissent dans aucune liste, c'est ici qu'on les retrouve. Ils ont le même propriétaire que ce jeu de données virtuel et en héritent les droits de modification, ils ne sont ni partagés ni publiés en propre et ils sont supprimés avec lui."
  fragmentsTutorial3: "Un nouveau fragment n'est pas utilisé tout de suite. Ajoutez-le aux sources quand il est prêt."
  fragmentAddedToSources: Le fragment a été ajouté aux sources du jeu de données.
  save: Enregistrer
  cancel: Annuler
  confirmCancelText: Souhaitez-vous annuler vos modifications ?
  summarizeChanges: Résumer les modifications
  exploration: Exploration des données
  table: Tableau
  map: Carte
  files: Fichiers
  thumbnails: Vignettes
  revisions: Révisions
  applications: Applications
  configureApp: Configurer une application
  noApplications: Aucune application n'utilise ce jeu de données.
  relatedDatasets: Voir aussi
  share: Permissions & partage
  permissions: Permissions
  readApiKey: Clé d'API en lecture
  publicationSites: Portails
  catalogPublications: Catalogues distants
  integration: Intégrer dans un site
  tracking: Suivi
  journal: Journal
  traceability: Traçabilité
  audience: Audience
  notifications: Notifications
  webhooks: Webhooks
  integrity: Intégrité
  diagnose: Diagnostic
  diagnoseSubtitle: Informations techniques pour les administrateurs.
  diagnoseTabEs: Elasticsearch
  diagnoseTabLocks: Verrous
  diagnoseTabRaw: JSON brut
  refresh: Rafraîchir
  dangerZone: Zone de danger
  changeOwner: Changer le propriétaire
  changeOwnerDesc: Transférer ce jeu de données à un autre propriétaire.
  changeType: Changer le type
  changeTypeDesc: Transformer ce jeu de données en jeu fichier, éditable ou métadonnées seules, en gardant son URL et ses métadonnées.
  detach: Détacher du parent
  detachDesc: Cette ressource redevient un jeu de données indépendant, avec les permissions qu'elle porte actuellement.
  detachSuccess: Le jeu de données a été détaché.
  attach: Rattacher au jeu de données virtuel
  attachDesc: "Ce jeu de données n'est utilisé que par « {parent} » : en faire un fragment de ce jeu de données virtuel, masqué des listes et supprimé avec lui."
  deleteFragmentsWarning: "Ce jeu de données a {count} fragment(s) qui seront supprimés avec lui."
  detachFirst: Détacher d'abord
  deleteAllLines: Supprimer toutes les lignes
  deleteAllLinesDesc: Supprime toutes les lignes du jeu de données. Cette action est irréversible.
  deleteAllLinesTitle: Suppression des lignes du jeu de données
  deleteAllLinesWarning: Voulez-vous vraiment supprimer toutes les lignes du jeu de données "{title}" ? La suppression est définitive et les données ne pourront pas être récupérées.
  deleteDataset: Supprimer le jeu de données
  deleteDatasetDesc: La suppression est définitive et les données ne pourront pas être récupérées.
  deleteMsg: Voulez-vous vraiment supprimer le jeu de données "{title}" ? La suppression est définitive et les données ne pourront pas être récupérées.
  deleteDatasetSuccess: Le jeu de données a bien été supprimé.
  deleteDatasetBinDesc: Le jeu de données sera placé dans la corbeille, un administrateur pourra le restaurer pendant {n} jours.
  deleteBinMsg: Voulez-vous vraiment supprimer le jeu de données "{title}" ?
  deleteBinInaccessible: Le jeu de données sera placé dans la corbeille et deviendra immédiatement inaccessible (API, portails, applications).
  deleteBinRestore: Un administrateur pourra le restaurer pendant {n} jours, après quoi il sera définitivement supprimé.
  deleteBinCatalogs: Ses publications sur les catalogues distants seront supprimées et ne seront pas restaurées.
  deleteAllLinesSuccess: Toutes les lignes ont bien été supprimées.
  yes: Oui
  no: Non
</i18n>

<script setup lang="ts">
import type { ViewMode } from '~/composables/use-view-mode'
import informationsSvg from '~/assets/svg/data-process-two-color.svg?raw'
import buildingSvg from '~/assets/svg/team-building-two-color.svg?raw'
import dataSvg from '~/assets/svg/data-storage-two-color.svg?raw'
import metadataSvg from '~/assets/svg/checklist-two-color.svg?raw'
import shareSvg from '~/assets/svg/share-two-color.svg?raw'
import activitySvg from '~/assets/svg/progress-two-color.svg?raw'
import securitySvg from '~/assets/svg/security-two-color.svg?raw'
import dataMaintenanceSvg from '~/assets/svg/data-maintenance-two-color.svg?raw'
import dfNavigationRight from '@data-fair/lib-vuetify/navigation-right.vue'
import ConfirmMenu from '~/components/confirm-menu.vue'
import DatasetRestConfig from '~/components/dataset/rest/dataset-rest-config.vue'
import { mdiAccountSwitch, mdiAlertCircle, mdiAllInclusive, mdiAttachment, mdiBell, mdiCalendarText, mdiCancel, mdiChartBar, mdiClipboardTextClock, mdiCodeJson, mdiCodeTags, mdiContentCopy, mdiDatabaseSearch, mdiDelete, mdiDeleteSweep, mdiEarth, mdiFingerprint, mdiHistory, mdiImage, mdiImageMultiple, mdiInformation, mdiKey, mdiLock, mdiMap, mdiPictureInPictureBottomRightOutline, mdiPlus, mdiPresentation, mdiPuzzle, mdiRefresh, mdiSecurity, mdiShapeOutline, mdiShieldKey, mdiStarFourPoints, mdiSwapHorizontal, mdiTable, mdiTableCog, mdiTableColumnPlusAfter, mdiTransitConnection, mdiWebhook } from '@mdi/js'
import equal from 'fast-deep-equal'
import { useWindowSize } from '@vueuse/core'
import { useAgentLeaveGuard } from '~/composables/use-agent-leave-guard'
import { DfAgentChatAction } from '@data-fair/lib-vuetify-agents'
import useStore from '~/composables/use-store'
import { useDatasetStore } from '~/composables/dataset/dataset-store'
import { refreshExtensionPatch } from '~/utils/extensions'
import { useDatasetWatch } from '~/composables/dataset/watch'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'
import { usePermissions } from '~/composables/use-permissions'
import { useBinSettings } from '~/composables/use-bin-settings'
import { ofetch } from 'ofetch'
import { fieldGroup, modifiedGroups, usedGroups } from '~/utils/metadata-groups'
import { useAgentDatasetSummaryTools } from '~/composables/dataset/agent-summary-tools'
import { useAgentDatasetDescriptionTools } from '~/composables/dataset/agent-description-tools'
import { useAgentDatasetMetadataTools } from '~/composables/dataset/agent-metadata-tools'
import { useAgentDatasetChangesSummaryTools } from '~/composables/dataset/agent-changes-summary-tools'
import { useAgentExpressionTools } from '~/composables/dataset/agent-expression-tools'
import { useAgentState, emitAgentEvent } from '@data-fair/lib-vue-agents'
import { buildDatasetStructureState } from '~/composables/agent/host-state'
import { isEditableColumn } from '~/composables/dataset/agent-schema-annotation-tools-logic'
import { useAgentSchemaAnnotationTools } from '~/composables/dataset/agent-schema-annotation-tools'
import { useAgentAddColumnTools } from '~/composables/dataset/agent-add-column-tools'
import { useAgentColumnLabelsTools } from '~/composables/dataset/agent-column-labels-tools'
import { useAgentSchemaOrderTools } from '~/composables/dataset/agent-schema-order-tools'
import { useAgentPropertyConfigTools } from '~/composables/dataset/agent-property-config-tools'
import { useAgentDatasetPageGuidance } from '~/composables/dataset/agent-page-guidance-tools'
import { hasInvalidExprEvalExtension, hasInvalidRemoteServiceExtension } from '~/composables/dataset/expr-eval-validation'

const { t, locale } = useI18n()
const route = useRoute<'/dataset/[id]/'>()
const router = useRouter()
const { sendUiNotif } = useUiNotif()
const { accountRole } = useSessionAuthenticated()
const session = useSession()
const adminMode = computed(() => !!session.state.user?.adminMode)
// integrity reads (status + revision history) are open to the owner's admins; the enable/disable
// and check/fix actions inside the tab stay superadmin-only (gated in dataset-integrity.vue)
const canReadIntegrity = computed(() => adminMode.value || !!dataset.value?.userPermissions?.includes('readIntegrity'))
const { canContribDep } = usePermissions()
const { height: windowHeight } = useWindowSize()

const breadcrumbs = useBreadcrumbs()
const metadataTab = ref('informations')
const explorationTab = ref('table')
const activityTab = ref('journal')
const structureTab = ref('schema')
const shareTab = ref('')
const diagnoseTab = ref('elasticsearch')
const catalogPublicationsKey = ref(0)
watch(shareTab, (tab) => {
  if (tab === 'catalog-publications') catalogPublicationsKey.value++
})

const store = useDatasetStore()
const { dataset, journal, journalFetch, taskProgress, taskProgressFetch, applicationsFetch, publishedDatasetFetch, datasetsMetadataFetch, digitalDocumentField, imageField, can, id, remove, permissions, permissionsFetch, savePermissions, applyEditFetchSnapshot, fragments, nbFragments, hasMoreFragments, loadMoreFragments, detach } = store

const datasetsMetadata = datasetsMetadataFetch.data
// only needed when the topics left the first tab, always shown
const ownerTopicsFetch = useFetch<any[]>(() => {
  const o = dataset.value?.owner
  return o && fieldGroup(datasetsMetadata.value, 'topics') !== 'informations' ? `${$apiPath}/settings/${o.type}/${o.id}/topics` : null
})

const onSavePermissions = async (newPermissions: import('#api/types').Permission[]) => {
  await savePermissions(newPermissions)
  sendUiNotif({ type: 'success', msg: t('permissionsUpdated') })
}

// Separate editFetch for structure (schema, primaryKey, rest, projection, extensions)
const structureEditFetch = useEditFetch<any>(`${$apiPath}/datasets/${route.params.id}`, {
  query: { draft: true },
  patch: true,
  saveOptions: {
    success: t('saved')
  }
})

// Separate editFetch for metadata (all other descriptive fields)
const metadataEditFetch = useEditFetch<any>(`${$apiPath}/datasets/${route.params.id}`, {
  query: { draft: true },
  patch: true,
  // a store refresh (finalize-end...) refetches while the user may be typing
  keepLocalEdits: true,
  saveOptions: {
    success: t('saved')
  }
})

// Normalize structure data to prevent false diffs from child component initialization
function normalizeStructureData (d: any) {
  if (!d) return
  d.extensions = (d.extensions || []).filter((e: any) => e.active !== false)
  if (!d.masterData) d.masterData = {}
  if (!d.masterData.standardSchema) d.masterData.standardSchema = {}
  if (!d.masterData.virtualDatasets) d.masterData.virtualDatasets = {}
  if (!d.masterData.singleSearchs) d.masterData.singleSearchs = []
  if (!d.masterData.bulkSearchs) d.masterData.bulkSearchs = []
  if (!d.masterData.shareOrgs) d.masterData.shareOrgs = []
  if (d.virtual) {
    d.virtual.children = d.virtual.children || []
    d.virtual.filters = d.virtual.filters || []
  }
}

const masterDataFormValid = ref(true)
const hasInvalidExtension = computed(() =>
  hasInvalidExprEvalExtension(structureEditFetch.data.value) ||
  hasInvalidRemoteServiceExtension(structureEditFetch.data.value)
)

// Sync store.dataset with both editFetch instances
watch(structureEditFetch.serverData, (d) => {
  if (d) {
    normalizeStructureData(d)
    normalizeStructureData(structureEditFetch.data.value)
    applyEditFetchSnapshot(d as any)
  }
})
watch(metadataEditFetch.serverData, (d) => {
  if (d) applyEditFetchSnapshot(d as any)
})

// Sync store.dataset.image back to metadataEditFetch when changed externally (e.g. thumbnail set from attachments tab)
watch(() => dataset.value?.image, (newImage) => {
  if (metadataEditFetch.serverData.value && metadataEditFetch.serverData.value.image !== newImage) {
    const wasUnchanged = metadataEditFetch.data.value?.image === metadataEditFetch.serverData.value.image
    metadataEditFetch.serverData.value.image = newImage
    if (wasUnchanged && metadataEditFetch.data.value) {
      metadataEditFetch.data.value.image = newImage
    }
  }
})

// Agent tools. Every one of them writes into the edited copy only: the section lights up
// as modified, the changed fields and columns are highlighted, and the human presses
// Enregistrer. No agent tool ever reaches the API.
const { vocabularyArray } = useStore()

// Schema writes go through one helper so a tool can mutate the array in place and still
// trigger the reactivity the columns list relies on.
const mutateSchema = (mutate: (schema: any[]) => void) => {
  const schema = structureEditFetch.data.value?.schema
  if (!schema) return
  mutate(schema)
  structureEditFetch.data.value.schema = [...schema]
}

useAgentDatasetSummaryTools(locale, metadataEditFetch.data)
useAgentDatasetDescriptionTools(locale)
useAgentDatasetMetadataTools(locale, metadataEditFetch.data, (patch) => {
  if (!metadataEditFetch.data.value) return
  Object.assign(metadataEditFetch.data.value, patch)
})
useAgentDatasetChangesSummaryTools(locale, {
  metadataData: metadataEditFetch.data,
  metadataServer: metadataEditFetch.serverData,
  structureData: structureEditFetch.data,
  structureServer: structureEditFetch.serverData
})
useAgentExpressionTools(locale, structureEditFetch.data, (extensionIndex, expr) => {
  if (structureEditFetch.data.value?.extensions?.[extensionIndex]) {
    structureEditFetch.data.value.extensions[extensionIndex].expr = expr
  }
})
useAgentSchemaAnnotationTools(locale, structureEditFetch.data, vocabularyArray.data as any, mutateSchema)
useAgentColumnLabelsTools(locale, structureEditFetch.data, mutateSchema)
useAgentAddColumnTools(locale, structureEditFetch.data, mutateSchema)
useAgentSchemaOrderTools(locale, structureEditFetch.data, (schema) => {
  if (structureEditFetch.data.value) structureEditFetch.data.value.schema = schema
})
useAgentPropertyConfigTools(locale, structureEditFetch.data, (configs) => {
  if (!structureEditFetch.data.value?.schema) return
  for (const cfg of configs) {
    const prop = structureEditFetch.data.value.schema.find((p: any) => p.key === cfg.key)
    if (!prop) continue
    if (cfg.typeOverride !== undefined) {
      if (cfg.typeOverride === null) {
        if (prop['x-transform']) {
          delete prop['x-transform'].type
          delete prop['x-transform'].format
          if (!prop['x-transform'].expr) delete prop['x-transform']
        }
      } else {
        if (!prop['x-transform']) prop['x-transform'] = {}
        prop['x-transform'].type = cfg.typeOverride.type
        if (cfg.typeOverride.format) prop['x-transform'].format = cfg.typeOverride.format
        else delete prop['x-transform'].format
      }
    }
    if (cfg.capabilities !== undefined) {
      if (cfg.capabilities === null || !Object.keys(cfg.capabilities).length) {
        delete prop['x-capabilities']
      } else {
        prop['x-capabilities'] = cfg.capabilities
      }
    }
  }
})

const onRefreshExtension = async (extension: any) => {
  // without the server list the patch would carry only this extension and drop the others
  const serverData = structureEditFetch.serverData.value
  if (!serverData) return
  await store.patchDataset.execute(refreshExtensionPatch(serverData.extensions ?? [], extension))
  await structureEditFetch.fetch.refresh()
}

const showOwnerDialog = ref(false)
const showChangeTypeDialog = ref(false)
const canChangeType = computed(() => !dataset.value?.isVirtual && can('changeType').value)
const showDeleteDialog = ref(false)

// with the bin of the owner organization active, a deletion shelves the dataset
const binSettings = useBinSettings()
const binShelves = computed(() => binSettings.active.value && dataset.value?.owner.type === 'organization' && dataset.value.owner.id === session.account.value?.id)
// the catalogs service drops its publications at shelving, they do not come back on restore
const catalogPublicationsCount = ref(0)
watch(showDeleteDialog, async (show) => {
  if (!show || !binShelves.value || !$uiConfig.catalogsIntegration || accountRole.value !== 'admin' || !dataset.value) return
  try {
    const res = await ofetch<{ count: number }>(`${$sitePath}/catalogs/api/publications`, { query: { dataFairDatasetId: dataset.value.id, size: 0 } })
    catalogPublicationsCount.value = res.count
  } catch {
    catalogPublicationsCount.value = 0
  }
})
const showDeleteAllLinesDialog = ref(false)
const diagnoseRef = useTemplateRef<{ refresh: () => void, loading: boolean }>('diagnoseRef')

const canDeleteAllLines = computed(() => dataset.value?.isRest && can('deleteLine').value)

const confirmRemove = useAsyncAction(async () => {
  await remove()
  await router.push('/datasets')
}, { success: t('deleteDatasetSuccess') })

const showAttachDialog = ref(false)
// attaching is only proposed towards a parent already known to use this dataset: the single virtual
// dataset having it among its children, with the same owner (a fragment has exactly its parent's
// owner) and not itself a fragment (one level only). Used by several virtual datasets, the dataset
// is shared: making it depend on one of them (deleted with it) would be wrong, nothing is proposed.
const attachParent = computed(() => {
  const d = dataset.value
  if (!d || d.partOf || nbFragments.value || store.nbVirtualDatasets.value !== 1) return null
  const parent = store.virtualParents.value[0]
  if (!parent || parent.partOf) return null
  const sameOwner = parent.owner?.type === d.owner.type && parent.owner?.id === d.owner.id && (parent.owner?.department ?? null) === (d.owner.department ?? null)
  return sameOwner ? parent : null
})
const confirmDetach = useAsyncAction(async () => {
  await detach()
  await store.datasetFetch.refresh()
}, { success: t('detachSuccess') })
// a new fragment is not one of the virtual dataset's sources until the user judges it ready
const addingSourceId = ref<string | null>(null)
const addFragmentToSources = useAsyncAction(async (fragmentId: string) => {
  const virtual = dataset.value?.virtual
  if (!virtual) return
  await $fetch(`datasets/${dataset.value!.id}`, { method: 'PATCH', body: { virtual: { ...virtual, children: [...(virtual.children ?? []), fragmentId] } } })
  // the structure form refreshes from this fetch when it has no pending change (the button is disabled otherwise)
  await store.datasetFetch.refresh()
}, { success: t('fragmentAddedToSources') })
const confirmDetachAllAndRemove = useAsyncAction(async () => {
  for (const fragment of fragments.value.datasets) {
    await $fetch(`datasets/${fragment.id}`, { method: 'PATCH', body: { partOf: null } })
  }
  await remove()
  await router.push('/datasets')
}, { success: t('deleteDatasetSuccess') })

const confirmDeleteAllLines = useAsyncAction(async () => {
  showDeleteAllLinesDialog.value = false
  await $fetch(`datasets/${id}/lines`, { method: 'DELETE' })
}, { success: t('deleteAllLinesSuccess') })

useDatasetWatch(store, ['journal', 'info', 'taskProgress'])

// Re-sync editFetch instances when the store refreshes (e.g., after finalize-end, analyze-end)
watch(store.datasetFetch.data, () => {
  if (!structureHasRealDiff.value) structureEditFetch.fetch.refresh()
  if (!metadataEditFetch.hasDiff.value) metadataEditFetch.fetch.refresh()
})

// Fetch additional data once dataset is loaded
watch(dataset, (d) => {
  if (!d) return
  breadcrumbs.receive({
    breadcrumbs: [
      { text: t('datasets'), to: '/datasets' },
      { text: d.title || d.id }
    ]
  })
  if (can('readJournal').value && !d.isMetaOnly && !journalFetch.initialized.value) journalFetch.refresh()
  if (can('getPermissions').value && (!d.draftReason || d.draftReason.key === 'file-updated') && !permissionsFetch.initialized.value) permissionsFetch.refresh()
  if (can('readJournal').value && !taskProgressFetch.initialized.value) taskProgressFetch.refresh()
  if (d.finalizedAt && !applicationsFetch.initialized.value) applicationsFetch.refresh()
  if (d.draftReason?.key === 'file-updated' && !publishedDatasetFetch.initialized.value) publishedDatasetFetch.refresh()
  if (!datasetsMetadataFetch.initialized.value) datasetsMetadataFetch.refresh()
}, { immediate: true })

const applications = computed(() => applicationsFetch.data.value?.results ?? [])
const applicationsViewMode = ref<ViewMode>('grid')

const catalogPublicationsUrl = computed(() => {
  if (!dataset.value) return ''
  return `${window.location.origin}/catalogs/dataset-publications?dataset-id=${dataset.value.id}`
})

// Diff-detection computeds for structure tabs
const schemaHasDiff = computed(() => {
  const d = structureEditFetch.data.value
  const s = structureEditFetch.serverData.value
  if (!d || !s) return false
  return !equal(d.schema, s.schema) ||
    !equal(d.primaryKey, s.primaryKey) ||
    !equal(d.projection, s.projection) ||
    !equal(d.conformsTo, s.conformsTo) ||
    !!d.attachmentsAsImage !== !!s.attachmentsAsImage
})

const constraintsHasDiff = computed(() => {
  const d = structureEditFetch.data.value
  const s = structureEditFetch.serverData.value
  if (!d || !s) return false
  return !equal(d.constraints ?? [], s.constraints ?? [])
})

const extensionsHasDiff = computed(() => {
  const d = structureEditFetch.data.value
  const s = structureEditFetch.serverData.value
  if (!d || !s) return false
  return !equal(d.extensions, s.extensions)
})

const restHasDiff = computed(() => {
  const d = structureEditFetch.data.value
  const s = structureEditFetch.serverData.value
  if (!d || !s) return false
  return !equal(d.rest, s.rest)
})

// Check if a value is an empty default (undefined, null, empty array, or empty object)
function isEmptyDefault (val: any) {
  if (val == null) return true
  if (Array.isArray(val)) return val.length === 0
  if (typeof val === 'object') return Object.keys(val).length === 0
  return false
}

const masterDataHasDiff = computed(() => {
  const d = structureEditFetch.data.value?.masterData
  const s = structureEditFetch.serverData.value?.masterData
  if (!d && !s) return false
  // Compare property by property, ignoring values that go from empty to empty
  const allKeys = new Set([...Object.keys(d || {}), ...Object.keys(s || {})])
  for (const key of allKeys) {
    const dVal = d?.[key]
    const sVal = s?.[key]
    if (isEmptyDefault(dVal) && isEmptyDefault(sVal)) continue
    if (!equal(dVal, sVal)) return true
  }
  return false
})

const virtualHasDiff = computed(() => {
  const d = structureEditFetch.data.value
  const s = structureEditFetch.serverData.value
  if (!d || !s) return false
  return !equal(d.virtual, s.virtual) || !equal(d.schema, s.schema)
})

const structureHasRealDiff = computed(() => schemaHasDiff.value || constraintsHasDiff.value || extensionsHasDiff.value || restHasDiff.value || masterDataHasDiff.value || virtualHasDiff.value)

// What the schema form is, told to the assistant the way the creation wizard tells
// it about the Create button: `ready` means Enregistrer can be pressed now. Before
// this, an assistant that had just staged columns with add_columns could only
// assert the button was ready and ask the person to report the save back.
const structureColumnCount = computed(() =>
  (structureEditFetch.data.value?.schema ?? []).filter(isEditableColumn).length)

useAgentState('structure', () => buildDatasetStructureState({
  columns: structureColumnCount.value,
  unsaved: structureHasRealDiff.value,
  valid: masterDataFormValid.value && !hasInvalidExtension.value
}))

// The metadata card's pending edits. Without it an assistant that had written
// searchTerms with set_dataset_metadata read structure.unsaved:false and told the
// person their edit had not registered.
useAgentState('metadata', () => ({ unsaved: metadataEditFetch.hasDiff.value }))

/** Save, then report it — the transition a declared wait resolves on. */
const saveStructure = async () => {
  await structureEditFetch.save.execute()
  if (structureHasRealDiff.value) return
  emitAgentEvent('dataset-structure-saved', {
    id: structureEditFetch.data.value?.id,
    columns: structureColumnCount.value
  })
}

/** Save the metadata card, then report it — what a wait declared after set_dataset_metadata resolves on. */
const saveMetadata = async () => {
  await metadataEditFetch.save.execute()
  if (metadataEditFetch.hasDiff.value) return
  emitAgentEvent('dataset-metadata-saved', { id: metadataEditFetch.data.value?.id })
}

// Leave guards for unsaved changes, also refused by the assistant's navigate tool
useAgentLeaveGuard(structureHasRealDiff, { locale, label: 'dataset structure' })
useAgentLeaveGuard(metadataEditFetch.hasDiff, { locale, label: 'metadata card' })

const sections = computedDeepDiff(() => {
  if (!dataset.value) return {}
  const d = dataset.value
  const result: Record<string, { title: string, tabs?: any[], subtitle?: string, agentDesc?: string }> = {}

  // Informations section
  result.informations = {
    title: t('informations'),
    subtitle: t('informationsSubtitle'),
    agentDesc: 'Read-only summary of the dataset: owner, record count, source file (for file datasets), key dates (creation, last data update, last metadata update), processing status. No edit controls here — descriptive metadata is edited in the Metadata section below. A fragment also shows a link to its parent dataset and, under a virtual parent, an "Add to the sources" button while it is not yet one of the parent\'s sources.'
  }

  // Structure section (new)
  // a meta-only has no schema: its structure is only its fragments
  if (can('writeDescriptionBreaking').value && (d.finalizedAt || d.isVirtual || d.isMetaOnly)) {
    const structureTabs: any[] = d.isMetaOnly ? [] : [{
      key: 'schema',
      title: t('schema'),
      icon: mdiTableCog,
      color: schemaHasDiff.value ? 'accent' : undefined,
      agentDesc: 'Columns list with their types, formats and indexing capabilities. For REST datasets: add/remove columns and set the primary key. Optional geo projection selector. Optionally a "conformsTo" editor at the top to declare schemas the dataset conforms to. Toolbar help buttons: **Annotate schema** (suggest titles/descriptions) → `schema_annotator`; **Configure properties** (type overrides, indexing capabilities) → `property_config_advisor`.'
    }]

    if (!d.isVirtual && !d.isMetaOnly) {
      structureTabs.push({
        key: 'constraints',
        title: t('constraints'),
        icon: mdiFingerprint,
        color: constraintsHasDiff.value ? 'accent' : undefined,
        agentDesc: 'Dataset-level unicity constraints: each constraint selects a combination of columns whose values must be unique across all rows. Not available on virtual and metaOnly datasets. Saving a change re-validates the data: file datasets are reprocessed (violations put the dataset in error with a diagnostic file), REST datasets get a unique index (addition is rejected if existing data violates it).'
      })
      structureTabs.push({
        key: 'extensions',
        title: t('extensions'),
        icon: mdiTableColumnPlusAfter,
        color: extensionsHasDiff.value ? 'accent' : undefined,
        agentDesc: '**Column-value transformations and row enrichments live here.** Two extension types: (a) remote-service extensions calling external REST APIs (geocoding, SIRENE lookup, geo enrichment, etc.); (b) expr-eval calculated columns (PAD_LEFT, CONCAT, SUBSTRING, REPLACE, TRANSFORM_DATE, MD5, JSON_PARSE, …). Add via the "Add extension" menu. For expr-eval, opening an extension card\'s edit dialog reveals the expression input with a help button next to it → the write-expression skill (writes and tests the expression against sample data).'
      })
    }

    if (d.isRest) {
      structureTabs.push({
        key: 'rest-config',
        title: t('restConfig'),
        icon: mdiAllInclusive,
        color: restHasDiff.value ? 'accent' : undefined,
        agentDesc: 'Settings specific to REST datasets: row history (revisions), per-row TTL (auto-deletion after N days), history TTL, and whether to track the user who last updated each row.'
      })
    }

    // fragments are hidden from every listing, this tab is where they are found
    if (!d.partOf && (d.isVirtual || d.isMetaOnly || nbFragments.value)) {
      structureTabs.push({
        key: 'fragments',
        title: t('fragments'),
        icon: mdiPuzzle,
        agentDesc: d.isMetaOnly
          ? 'Datasets that are fragments of this meta-only dataset (partOf): hidden from every other listing, listed only here and in the "child datasets" section of its portal page, deleted with it. They inherit its whole list / read permission classes. A "new fragment" button creates one.'
          : 'Datasets that are fragments of this virtual dataset (partOf): hidden from every other listing, listed only here, deleted with it. Each card tells whether the fragment is already one of the virtual dataset\'s sources, with an "add to sources" button when it is not. A "new fragment" button creates one.'
      })
    }

    if (d.isVirtual) {
      structureTabs.push({
        key: 'virtual',
        title: t('virtual'),
        icon: mdiPictureInPictureBottomRightOutline,
        color: virtualHasDiff.value ? 'accent' : undefined,
        agentDesc: 'Configuration of a virtual dataset: pick child datasets, choose which of their columns to expose, and define row-level filters (in/nin) that restrict the visible rows.'
      })
    }

    // a fragment cannot be reference data (refused by the API)
    if (!d.draftReason && !d.isMetaOnly && !d.partOf && accountRole.value === 'admin') {
      structureTabs.push({
        key: 'master-data',
        title: t('masterData'),
        icon: mdiStarFourPoints,
        color: !masterDataFormValid.value ? 'error' : (masterDataHasDiff.value ? 'accent' : undefined),
        appendIcon: !masterDataFormValid.value ? mdiAlertCircle : undefined,
        agentDesc: 'Expose this dataset as a master-data source (reusable as reference data via remote-service extensions on other datasets). Help button "Configure master data" → the masterData_ form tools and their master-data-form skill.'
      })
    }

    result.structure = { title: t('structure'), tabs: structureTabs, agentDesc: 'Structural definition of the dataset: column schema, calculated-column / remote-service extensions, and storage-mode configuration. Saving structural changes may trigger a reindex.' }
  }

  // Metadata section: two default tabs, then the categories of the owner's settings
  const modifiedMetadataGroups = metadataEditFetch.hasDiff.value && !d.partOf
    ? modifiedGroups(datasetsMetadata.value, metadataEditFetch.data.value, metadataEditFetch.serverData.value)
    : new Set<string>()
  // a diff no tab holds (an emptied custom metadata object) or a fragment's single tab
  if (metadataEditFetch.hasDiff.value && !modifiedMetadataGroups.size) modifiedMetadataGroups.add('informations')
  const groupColor = (key: string) => modifiedMetadataGroups.has(key) ? 'accent' : undefined
  const metadataTabs: any[] = [
    { key: 'informations', title: datasetsMetadata.value?.informationsTitle || t('generalInformations'), icon: mdiInformation, color: groupColor('informations'), agentDesc: 'Edit form for descriptive metadata. By default holds title, summary, description (markdown), license, creator, origin, topics and the custom metadata; the owner settings can move any of them except title, summary and description to another tab. Two in-form help buttons: next to the summary → the write-dataset-summary skill (a plain-text summary from sample data); next to the description → the write-dataset-description skill (markdown). Both follow the sizes given by read_dataset_metadata.' }
  ]
  // a tab holding no metadata shown on datasets is left out
  // same conditions as the metadata form, which hides these fields
  const metadataGroupsInUse = usedGroups(datasetsMetadata.value, [
    ...(ownerTopicsFetch.data.value?.length ? [] : ['topics']),
    ...(d.finalizedAt || d.isMetaOnly ? [] : ['relatedDatasets'])
  ])
  if (!d.partOf) {
    if (metadataGroupsInUse.has('coverage')) metadataTabs.push({ key: 'coverage', title: datasetsMetadata.value?.coverageTitle || t('coverage'), icon: mdiEarth, color: groupColor('coverage'), agentDesc: 'Second tab of the metadata form. By default holds spatial/temporal coverage, update frequency, source modification date, image, keywords, hidden search terms (searchTerms, never displayed) and related datasets. Help button next to the search terms → the write-search-terms skill (proposes synonyms and acronyms, applied via set_dataset_metadata searchTerms).' })
    for (const group of datasetsMetadata.value?.groups ?? []) {
      if (metadataGroupsInUse.has(group.key)) metadataTabs.push({ key: group.key, title: group.title, icon: group.icon?.svgPath ?? mdiShapeOutline, color: groupColor(group.key), agentDesc: 'Metadata category defined in the owner settings: holds the metadata (mostly custom ones) the settings assign to it.' })
    }
  }
  if (!d.draftReason && !d.partOf) {
    metadataTabs.push({ key: 'attachments', title: t('attachments'), icon: mdiAttachment, color: undefined, agentDesc: 'Upload/edit/delete file attachments for the dataset (PDF references, supporting docs, etc.). An attachment can optionally be set as the dataset thumbnail.' })
  }
  result.metadata = { title: t('metadata'), tabs: metadataTabs, agentDesc: 'Descriptive metadata edition. Save / cancel buttons in the section header. When there are unsaved changes a **Summarize changes** button also appears in the header → the summarize-dataset-changes skill (a short summary of the diff).' }

  // Exploration section (direct component tabs)
  if (d.finalizedAt && !d.isMetaOnly) {
    const explorationTabs: any[] = [
      { key: 'table', title: t('table'), icon: mdiTable, agentDesc: 'Paginated table of the rows with toolbar: free-text search (`q`), faceted filters, column selector, download menu (CSV/XLSX/Parquet/…), display-mode switch. Two help buttons: **Filter help** → the query-dataset-data skill (then `navigate` applies the filterQuery as URL query params); **Check quality** → the check-data-quality skill (6-step audit: completeness, uniqueness, outliers, format consistency, distribution anomalies).' }
    ]
    if (d.bbox) {
      explorationTabs.push({ key: 'map', title: t('map'), icon: mdiMap, agentDesc: 'Interactive map of geolocalized rows. Accepts the same filter query params as the table tab (including `_c_bbox` and `_c_geo_distance`).' })
    }
    // attachments shown as images already have the thumbnails tab, searching their text makes no sense
    if (digitalDocumentField.value && !d.attachmentsAsImage) {
      explorationTabs.push({ key: 'files', title: t('files'), icon: mdiContentCopy, agentDesc: 'Browse the digital-document files attached to rows (when the schema has a documentURI / file field).' })
    }
    if (imageField.value) {
      explorationTabs.push({ key: 'thumbnails', title: t('thumbnails'), icon: mdiImage, agentDesc: 'Thumbnail grid of the row images (when the schema has an image field).' })
    }
    if (d.rest?.history) {
      explorationTabs.push({ key: 'revisions', title: t('revisions'), icon: mdiHistory, agentDesc: 'Per-row revision history. Visible only for REST datasets that have history enabled in the Structure → REST config tab.' })
    }
    if ((!d.draftReason || d.draftReason.key === 'file-updated') && !d.partOf) {
      explorationTabs.push({ key: 'applications', title: t('applications'), icon: mdiImageMultiple, agentDesc: 'Visualization applications already configured on top of this dataset, with a "+" button to create a new one.' })
    }
    if (explorationTabs.length) {
      result.exploration = { title: t('exploration'), tabs: explorationTabs, agentDesc: 'Browse and explore the dataset content.' }
    }
  }

  // Share section: a fragment is shared through its parent, it has nothing of its own to share
  if (!d.partOf && (!d.draftReason || d.draftReason.key === 'file-updated')) {
    const shareTabs: any[] = []
    if (can('getPermissions').value) {
      shareTabs.push({ key: 'permissions', title: t('permissions'), icon: mdiSecurity, agentDesc: 'Grant read / write / admin permissions to specific users, organisations, departments or partners, or open access to "anyone".' })
    }
    if (can('setReadApiKey').value) {
      shareTabs.push({ key: 'readApiKey', title: t('readApiKey'), icon: mdiKey, agentDesc: 'Generate and manage a read-only API key — for embedding or programmatic access without a user session.' })
    }
    shareTabs.push({ key: 'publication-sites', title: t('publicationSites'), icon: mdiPresentation, agentDesc: 'Publish or unpublish this dataset on the organisation\'s data portals (open or limited audience).' })
    if ($uiConfig.catalogsIntegration && accountRole.value === 'admin') {
      shareTabs.push({ key: 'catalog-publications', title: t('catalogPublications'), icon: mdiTransitConnection, agentDesc: 'Publish this dataset to external catalogs (data.gouv.fr, CKAN, etc.). Rendered as a d-frame from the catalogs service — admin-only.' })
    }
    if (d.finalizedAt) {
      shareTabs.push({ key: 'integration', title: t('integration'), icon: mdiCodeTags, agentDesc: 'Ready-to-copy iframe snippets and JS embed code to integrate this dataset\'s table / map into external pages.' })
    }
    if (shareTabs.length) {
      result.share = { title: t('share'), tabs: shareTabs, agentDesc: 'Access control and publication settings for this dataset.' }
    }
  }

  // Activity section
  const activityTabs: any[] = []
  if (can('readJournal').value && !d.isMetaOnly) {
    activityTabs.push({ key: 'journal', title: t('journal'), icon: mdiCalendarText, agentDesc: 'Chronological processing journal: ingestion, indexing, extension execution, errors. The natural first place to look when investigating why a dataset is stuck or in error state.' })
  }
  if ($uiConfig.eventsIntegration && can('readJournal').value) {
    activityTabs.push({ key: 'traceability', title: t('traceability'), icon: mdiClipboardTextClock, agentDesc: 'Audit trail of user actions on this dataset (who did what, when).' })
  }
  // the audience is reserved to the admins and contributors of the active account (metrics checks it too)
  if ($uiConfig.metricsIntegration && can('readJournal').value && canContribDep.value) {
    activityTabs.push({ key: 'audience', title: t('audience'), icon: mdiChartBar, agentDesc: 'Audience of this dataset over a period, from the metrics service: downloads, downloaded volume, API calls, their history, and the requests by visualization, calling site, user category and consumer.' })
  }
  if ($uiConfig.eventsIntegration) {
    if (!d.isMetaOnly) {
      activityTabs.push({ key: 'notifications', title: t('notifications'), icon: mdiBell, agentDesc: 'Subscribe the current user to in-app / email notifications for events on this dataset (errors, publication, etc.).' })
    }
    if (can('setPermissions').value && !d.isMetaOnly) {
      activityTabs.push({ key: 'webhooks', title: t('webhooks'), icon: mdiWebhook, agentDesc: 'Configure outbound HTTP webhooks fired on dataset events.' })
    }
  }
  // the journal is data-fair's own: the section must not depend on the events integration
  if (activityTabs.length) {
    result.activity = { title: t('tracking'), tabs: activityTabs, agentDesc: 'Logs, audit trail, audience, notifications and webhooks for this dataset.' }
  }
  // Integrity tab — appended to the activity section, creating it if eventsIntegration is off.
  // Reads (status + revision history) are visible to the owner's admins; the enable/disable and
  // reconcile (fix) actions inside the panel remain superadmin-only. Which is why the tab is only
  // offered to a reader once integrity is actually on: with nothing checked there is no status, no
  // history and no action they could take — an empty tab. A superadmin always gets it, since the
  // enable switch it holds is how integrity gets turned on in the first place.
  if (canReadIntegrity.value && (adminMode.value || d.integrity?.active)) {
    // breach verdicts ride the dataset doc itself (integrity field, stripped by clean() for
    // readers without readIntegrity) — no extra request needed to color the tab
    const integrityBreach = d.integrity?.lastCheck?.status === 'breach'
    activityTabs.push({ key: 'integrity', title: t('integrity'), icon: mdiShieldKey, color: integrityBreach ? 'error' : undefined, agentDesc: 'Data-integrity panel: tamper-detection status, last check and revision history — readable by the owner account admins. The enable/disable and reconcile (fix) actions are superadmin-only.' })
    result.activity = result.activity || { title: t('tracking'), tabs: activityTabs, agentDesc: 'Logs, audit trail, audience, notifications and webhooks for this dataset.' }
  }

  // Diagnose section (superadmin only)
  if (adminMode.value) {
    result.diagnose = {
      title: t('diagnose'),
      subtitle: t('diagnoseSubtitle'),
      tabs: [
        { key: 'elasticsearch', title: t('diagnoseTabEs'), icon: mdiDatabaseSearch },
        { key: 'locks', title: t('diagnoseTabLocks'), icon: mdiLock },
        { key: 'rawJson', title: t('diagnoseTabRaw'), icon: mdiCodeJson }
      ],
      agentDesc: 'Superadmin-only diagnostics: Elasticsearch index state, internal locks held on the dataset, and the raw JSON document as stored in MongoDB. Use to investigate stuck or corrupt datasets.'
    }
  }

  // Danger zone section
  if (canChangeType.value || can('changeOwner').value || canDeleteAllLines.value || can('delete').value) {
    result.dangerZone = { title: t('dangerZone'), tabs: [], agentDesc: 'Irreversible operations: change type (metadata-only, file, editable; towards metadata-only deletes the data), change owner, delete all lines (REST), delete the entire dataset. Always let the user perform these themselves — never trigger them programmatically.' }
  }

  return result
})

// v-tabs highlights the first tab when the default one is missing (traceability without the events
// integration, journal of a metadata-only dataset) but leaves the window on the missing one
watch(() => sections.value.activity?.tabs, (tabs) => {
  if (tabs?.length && !tabs.some((tab: any) => tab.key === activityTab.value)) activityTab.value = tabs[0].key
}, { immediate: true })

const tocSections = computed(() => {
  return Object.entries(sections.value).map(([id, s]) => ({
    id: id === 'dangerZone' ? 'danger-zone' : id,
    title: s.title
  }))
})

useAgentDatasetPageGuidance(locale, sections)
</script>

<template>
  <template v-if="application">
    <v-row density="compact">
      <v-col
        v-if="application.owner"
        cols="12"
        md="6"
        lg="4"
      >
        <v-list-item prepend-gap="28">
          <template #prepend>
            <df-owner-avatar
              :owner="application.owner"
              :show-tooltip="false"
            />
          </template>
          <div class="text-body-small text-medium-emphasis">
            {{ t('owner') }}
          </div>
          <div>
            {{ application.owner.name }}<template v-if="application.owner.department">
              - {{ departmentLabel(application.owner.department, application.owner.departmentName) }}
            </template>
          </div>
        </v-list-item>
      </v-col>

      <v-col
        v-if="application.partOf"
        cols="12"
        md="6"
        lg="4"
      >
        <fragment-info
          :part-of="application.partOf"
        />
      </v-col>

      <v-col
        v-if="baseAppFetch.data.value"
        cols="12"
        md="6"
        lg="4"
      >
        <v-list-item :prepend-icon="mdiSquareEditOutline">
          <div class="text-body-small text-medium-emphasis">
            {{ t('baseApp') }}
          </div>
          <div>
            {{ baseAppFetch.data.value.title || application.url }}
            <span v-if="baseAppFetch.data.value.version">
              — {{ t('version') }} {{ baseAppFetch.data.value.version }}
            </span>
          </div>
          <div
            v-if="modelChange"
            class="text-body-small text-medium-emphasis"
          >
            {{ t('draftModel', { model: modelChange.to.version ? `${modelChange.to.title} ${modelChange.to.version}` : modelChange.to.title }) }}
          </div>
        </v-list-item>
      </v-col>

      <v-col
        v-if="application.updatedAt"
        cols="12"
        md="6"
        lg="4"
      >
        <v-list-item :prepend-icon="mdiPencil">
          <div class="text-body-small text-medium-emphasis">
            {{ t('metadataUpdated') }}
          </div>
          <div>{{ formatDate(application.updatedAt) }}</div>
        </v-list-item>
      </v-col>

      <v-col
        cols="12"
        md="6"
        lg="4"
      >
        <v-list-item :prepend-icon="mdiPlusCircleOutline">
          <div class="text-body-small text-medium-emphasis">
            {{ t('created') }}
          </div>
          <div>{{ formatDate(application.createdAt) }}</div>
        </v-list-item>
      </v-col>

      <v-col
        v-if="nbParentApps > 0 && !(nbParentApps === 1 && parentApps[0]?.id === application.partOf?.id)"
        cols="12"
        md="6"
        lg="4"
      >
        <v-list-item :prepend-icon="mdiImageMultiple">
          <div class="text-body-small text-medium-emphasis">
            {{ t('usedByLabel') }}
          </div>
          <div>
            <router-link :to="`/applications?application=${application.id}`">
              {{ t('nbParentApps', nbParentApps) }}
            </router-link>
          </div>
        </v-list-item>
      </v-col>
    </v-row>
    <fragment-foreign-references
      v-if="application.partOf"
      :resource-id="application.id"
      :part-of="application.partOf"
      resource-type="application"
    />
  </template>
</template>

<i18n lang="yaml">
en:
  owner: Owner
  baseApp: Application model
  version: version
  draftModel: "Draft not validated: {model}"
  metadataUpdated: Metadata updated
  created: Created
  usedByLabel: Used by
  nbParentApps: no application | 1 application | {count} applications
fr:
  owner: Propriétaire
  baseApp: Modèle d'application
  version: version
  draftModel: "Brouillon non validé : {model}"
  metadataUpdated: Métadonnées mises à jour
  created: Création
  usedByLabel: Utilisée par
  nbParentApps: aucune application | 1 application | {count} applications
</i18n>

<script setup lang="ts">
import { mdiImageMultiple, mdiPencil, mdiPlusCircleOutline, mdiSquareEditOutline } from '@mdi/js'
import useLocaleDayjs from '@data-fair/lib-vue/locale-dayjs.js'
import useApplicationStore from '~/composables/application/application-store'
import { pendingModelChange } from '~/composables/application/model-change-logic'

const { application, baseAppFetch, nbParentApps, parentApps } = useApplicationStore()

const { t } = useI18n()

// the live model is shown above: the draft's, until validated, under it
const modelChange = computed(() => application.value && pendingModelChange(application.value))
const { dayjs } = useLocaleDayjs()
const { departmentLabel } = useDisplayOwner()

const formatDate = (dateStr?: string) => {
  if (!dateStr) return ''
  return dayjs(dateStr).format('lll')
}
</script>

<template>
  <v-card
    :to="to ?? `/application/${application.id}`"
    class="h-100 d-flex flex-column"
  >
    <v-card-item class="text-primary">
      <template #title>
        <span
          :title="application.title || application.id"
          class="font-weight-bold"
        >{{ application.title || application.id }}</span>
        <v-tooltip
          v-if="application.status === 'error'"
          :text="t('error')"
        >
          <template #activator="{ props: tooltipProps }">
            <v-icon
              v-bind="tooltipProps"
              :icon="mdiAlert"
              color="error"
              size="small"
              class="ml-1"
            />
          </template>
        </v-tooltip>
      </template>
      <template #append>
        <df-owner-avatar
          v-if="showAll || !!(application.owner?.department && !session.state.account?.department)"
          :owner="application.owner"
          :omit-owner-name="!showAll"
        />
      </template>
    </v-card-item>

    <v-img
      :src="captureUrl"
      :aspect-ratio="1050 / 450"
      class="flex-grow-1"
    >
      <!-- the capture failed and there is no previous one: data-fair answers an error status -->
      <template #error>
        <div class="d-flex align-center justify-center fill-height bg-surface-light">
          <v-icon
            :icon="mdiImageOffOutline"
            size="48"
            color="medium-emphasis"
          />
        </div>
      </template>
    </v-img>

    <!--
      min-height: auto => remove default v-card-actions min-height
    -->
    <v-card-actions
      class="flex-column align-start text-body-small py-2"
      style="min-height: auto"
    >
      <!-- Topics list -->
      <topic-chips :topics="application.topics" />

      <!-- Visibility + Updated at -->
      <div class="d-flex align-center flex-wrap">
        <resource-visibility
          v-if="application.visibility || application.partOf"
          :visibility="application.visibility"
          :part-of="application.partOf"
          :foreign="foreign"
          size="small"
        />
        <capability-chip
          v-if="showCapabilityChip"
          :user-permissions="cardUserPermissions"
          :access-sources="cardAccessSources"
          resource-type="applications"
          class="ml-2"
        />
        <span
          v-if="application.updatedAt"
          class="ml-2"
        >
          {{ t('updatedAt', { date: formatDate(application.updatedAt) }) }}
        </span>
      </div>
    </v-card-actions>
  </v-card>
</template>

<i18n lang="yaml">
en:
  error: Error status
  updatedAt: Updated on {date}
fr:
  error: En erreur
  updatedAt: Mis à jour le {date}
</i18n>

<script setup lang="ts">
import type { Application } from '#api/types'
import { mdiAlert, mdiImageOffOutline } from '@mdi/js'
import { foreignReferences, type ReferencingResource } from '~/utils/fragments'

const { t, locale } = useI18n()
const session = useSession()
const showAll = useBooleanSearchParam('showAll')

const props = defineProps<{
  application: Partial<Application> & Pick<Application, 'id' | 'title' | 'updatedAt' | 'owner'> & { visibility?: 'public' | 'private' | 'protected', thumbnail?: string }
  showCapability?: boolean
  // the resource whose page lists this card as one of its users: flags a fragment used outside of its parent
  usedBy?: ReferencingResource
  // the page the card opens, the back-office page of the application by default
  to?: string
}>()

const cardUserPermissions = computed(() => (props.application as Application & { userPermissions?: string[] }).userPermissions)
const cardAccessSources = computed(() => (props.application as Application & { accessSources?: AccessSources }).accessSources)
// temporarily limited to the access audit page, hidden in the regular resource lists
const showCapabilityChip = computed(() => props.showCapability)
const foreign = computed(() => !!props.application.partOf && !!props.usedBy && foreignReferences(props.application.partOf, [props.usedBy]).length > 0)

const captureUrl = computed(() => {
  return props.application.thumbnail || props.application.image || `${props.application.href}/capture?updatedAt=${props.application.updatedAt}`
})

const formatDate = (dateStr: string) => {
  return new Date(dateStr).toLocaleDateString(locale.value)
}
</script>

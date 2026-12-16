<template>
  <!-- a row of the list mode of the datasets page; selectors and sub-lists use the compact dataset-list-item -->
  <v-list-item
    :to="`/dataset/${dataset.id}`"
    lines="two"
    density="compact"
    class="dataset-list-row"
  >
    <template #prepend>
      <v-icon
        :icon="typeIcon"
        :title="typeLabel"
        color="primary"
        class="mr-1"
      />
    </template>

    <v-list-item-title
      :title="dataset.title || dataset.id"
      class="font-weight-bold"
    >
      {{ dataset.title || dataset.id }}
    </v-list-item-title>
    <v-list-item-subtitle class="d-flex align-center flex-wrap ga-1 opacity-100">
      <template
        v-for="(part, i) in metaParts"
        :key="i"
      >
        <span v-if="i > 0">·</span>
        <span
          :class="part.color && `text-${part.color}`"
          class="d-inline-flex align-center ga-1"
        >
          <v-icon
            v-if="part.icon"
            :icon="part.icon"
            size="14"
          />
          {{ part.text }}
        </span>
      </template>
    </v-list-item-subtitle>

    <!-- columns of fixed width, aligned from one row to the next; a column empty on every row is left out -->
    <template #append>
      <div class="d-flex align-center ga-4">
        <div
          v-if="columns.topics"
          class="d-none d-md-flex align-center justify-end ga-1"
          style="width: 240px"
        >
          <topic-chip
            v-for="topic in shownTopics"
            :key="topic.id ?? topic.title"
            :topic="topic"
          />
          <span
            v-if="hiddenTopics.length"
            :title="hiddenTopics.map(topic => topic.title).join(', ')"
            class="text-label-medium"
          >+{{ hiddenTopics.length }}</span>
        </div>
        <div
          v-if="columns.completeness"
          class="d-none d-md-flex align-center text-body-small"
          style="width: 72px"
        >
          <dataset-completeness-info
            v-if="dataset.completeness"
            :completeness="dataset.completeness"
            :datasets-metadata="datasetsMetadata"
          />
        </div>
        <div
          v-if="columns.owner"
          class="d-none d-md-flex"
          style="min-width: 28px"
        >
          <df-owner-avatar
            v-if="showOwner"
            :owner="dataset.owner"
            :omit-owner-name="!showAll"
          />
        </div>
        <!-- same hover card as the resource cards; a fragment keeps the puzzle icon naming its parent -->
        <div
          class="d-flex justify-center"
          style="width: 32px"
        >
          <resource-visibility
            v-if="dataset.partOf"
            :visibility="dataset.visibility"
            :part-of="dataset.partOf"
            size="small"
          />
          <card-visibility
            v-else-if="dataset.visibility"
            :visibility="dataset.visibility"
          />
        </div>
      </div>
    </template>
  </v-list-item>
</template>

<i18n lang="yaml">
en:
  file: File
  virtual: Virtual
  editable: Editable
  metaOnly: Metadata only
  draft: Draft
  error: Error status
  integrityBreach: Integrity breach
  lines: "0 line | 1 line | {count} lines"
  updatedAt: Updated on {date}
fr:
  file: Fichier
  virtual: Virtuel
  editable: Éditable
  metaOnly: Métadonnées
  draft: Brouillon
  error: En erreur
  integrityBreach: Intégrité compromise
  lines: "0 ligne | 1 ligne | {count} lignes"
  updatedAt: Modifié le {date}
</i18n>

<script setup lang="ts">
import type { Dataset } from '#api/types'
import { formatNumber } from '@data-fair/lib-utils/format/number.js'
import truncateMiddle from 'truncate-middle'
import {
  mdiAlert,
  mdiAllInclusive,
  mdiFile,
  mdiInformationOutline,
  mdiPictureInPictureBottomRightOutline,
  mdiProgressWrench,
  mdiShieldAlert
} from '@mdi/js'

const { t, locale } = useI18n()
const { dayjs } = useLocaleDayjs()
const session = useSession()
const showAll = useBooleanSearchParam('showAll')

const { dataset, columns = { topics: true, completeness: true, owner: true } } = defineProps<{
  dataset: Dataset
  // the optional columns, decided by the page from all the displayed rows
  columns?: { topics: boolean, completeness: boolean, owner: boolean }
  // settings of the current account, for the labels of the completeness criteria
  datasetsMetadata?: Record<string, any> | null
}>()

// same icons and labels as the dataset card
const typeIcon = computed(() => dataset.isVirtual
  ? mdiPictureInPictureBottomRightOutline
  : dataset.isRest ? mdiAllInclusive : dataset.isMetaOnly ? mdiInformationOutline : mdiFile)
const typeLabel = computed(() => t(dataset.isVirtual ? 'virtual' : dataset.isRest ? 'editable' : dataset.isMetaOnly ? 'metaOnly' : 'file'))

// same rule as the card: the department avatar when the list mixes departments
const showOwner = computed(() => showAll.value || !!(dataset.owner?.department && !session.state.account?.department))

const shownTopics = computed(() => dataset.topics?.slice(0, 2) ?? [])
const hiddenTopics = computed(() => dataset.topics?.slice(2) ?? [])

const metaParts = computed(() => {
  const parts: { icon?: string, text: string, color?: string }[] = []
  if (dataset.status === 'draft') parts.push({ icon: mdiProgressWrench, text: t('draft'), color: 'warning' })
  if (dataset.status === 'error') parts.push({ icon: mdiAlert, text: t('error'), color: 'error' })
  if (dataset.integrity?.lastCheck?.status === 'breach') parts.push({ icon: mdiShieldAlert, text: t('integrityBreach'), color: 'error' })
  const file = dataset.originalFile || dataset.file || dataset.draft?.originalFile || dataset.draft?.file
  if (file) parts.push({ text: truncateMiddle(file.name, 40, 6, '...') + (file.size ? ` (${formatBytes(file.size)})` : '') })
  else parts.push({ text: typeLabel.value })
  if (dataset.count != null) parts.push({ text: t('lines', { count: formatNumber(dataset.count, locale.value) }, dataset.count) })
  if (dataset.updatedAt) parts.push({ text: t('updatedAt', { date: dayjs(dataset.updatedAt).format('L') }) })
  return parts
})
</script>

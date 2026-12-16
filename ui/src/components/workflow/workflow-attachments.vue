<template>
  <div v-if="attachments.length">
    <h3 class="text-title-large mt-6 mb-2">
      {{ t('attachments') }}
    </h3>
    <v-row>
      <v-col
        v-for="attachment in attachments"
        :key="attachment.name || attachment.url"
        cols="12"
        md="6"
      >
        <v-card
          variant="outlined"
          class="bg-surface"
        >
          <v-card-title class="text-body-large font-weight-bold">
            <a
              :href="attachment.url"
              :download="attachment.type === 'url' ? undefined : attachment.name"
              :target="attachment.type === 'url' ? '_blank' : undefined"
            >
              {{ attachment.title || attachment.name }}
            </a>
          </v-card-title>
          <v-card-subtitle v-if="attachment.name">
            {{ attachment.name }}<template v-if="attachment.size">
              ({{ formatBytes(attachment.size, locale) }})
            </template><template v-if="attachment.updatedAt">
              - {{ dayjs(attachment.updatedAt).format('lll') }}
            </template>
          </v-card-subtitle>
          <!-- the dataset is fetched with html=vuetify: the description is sanitized HTML -->
          <v-card-text v-if="attachment.description">
            <div v-html="/*eslint-disable-line vue/no-v-html*/attachment.description" />
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>
  </div>
</template>

<i18n lang="yaml">
en:
  attachments: Attachments
fr:
  attachments: Pièces jointes
</i18n>

<script setup lang="ts">
import { formatBytes } from '@data-fair/lib-vue/format/bytes.js'
import useDatasetStore from '~/composables/dataset/dataset-store'

const { t, locale } = useI18n()
const { dayjs } = useLocaleDayjs()
const { dataset } = useDatasetStore()

type Attachment = { type?: string, title: string, description?: string, name?: string, url?: string, size?: number, updatedAt?: string }
const attachments = computed(() => (dataset.value?.attachments ?? []) as Attachment[])
</script>


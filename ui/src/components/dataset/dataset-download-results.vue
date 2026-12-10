<template>
  <v-sheet>
    <v-alert
      :icon="false"
      type="info"
      rounded="0"
      variant="text"
      class="mb-0"
    >
      {{ t('alert1') }}
    </v-alert>
    <v-list
      v-if="total > pageSize"
      class="py-0"
      density="compact"
      style="position:relative"
    >
      <v-list-item
        :disabled="largeCsvLoading || total === 0"
        target="download"
        @click="showCsvOptions = !showCsvOptions"
      >
        <template #prepend>
          <v-icon :icon="mdiFileDelimitedOutline" />
        </template>
        <v-list-item-title>
          {{ t('csv') }}
        </v-list-item-title>
      </v-list-item>
      <dataset-download-csv-options
        v-if="showCsvOptions"
        v-model:csv-sep="csvSep"
        @click="downloadLargeCSV.execute()"
      />
      <v-btn
        v-if="largeCsvLoading"
        :icon="mdiCancel"
        :title="t('cancel')"
        color="warning"
        density="compact"
        style="position:absolute;top:6px;right:8px;"
        @click="cancelLargeCsv"
      />
      <div style="height:4px;width:100%;">
        <v-progress-linear
          v-if="largeCsvLoading"
          :buffer-value="largeCsvBufferProgress"
          :model-value="largeCsvProgress"
          height="4"
          style="margin:0;"
          stream
        />
      </div>
    </v-list>
    <v-alert
      v-if="total > pageSize"
      :icon="false"
      type="warning"
      rounded="0"
      density="compact"
      variant="text"
      class="my-0"
    >
      {{ t('alert2') }}
    </v-alert>

    <v-list
      class="pt-0"
      density="compact"
    >
      <template v-if="total <= pageSize">
        <v-list-item
          :disabled="total === 0"
          target="download"
          @click="showCsvOptions = !showCsvOptions"
        >
          <template #prepend>
            <v-icon :icon="mdiFileDelimitedOutline" />
          </template>
          <v-list-item-title>
            {{ t('csv') }}
          </v-list-item-title>
        </v-list-item>
        <dataset-download-csv-options
          v-if="showCsvOptions"
          v-model:csv-sep="csvSep"
          :href="downloadUrls.csv"
          @click="clickDownload('csv')"
        />
      </template>

      <v-list-item
        :href="downloadUrls.xlsx"
        :disabled="total === 0"
        target="download"
        @click="clickDownload('xlsx')"
      >
        <template #prepend>
          <v-icon :icon="mdiMicrosoftExcel" />
        </template>
        <v-list-item-title>
          {{ t('xlsx') }}
        </v-list-item-title>
      </v-list-item>
      <v-list-item
        :href="downloadUrls.ods"
        :disabled="total === 0"
        target="download"
        @click="clickDownload('ods')"
      >
        <template #prepend>
          <v-icon :icon="mdiFileTableOutline" />
        </template>
        <v-list-item-title>
          {{ t('ods') }}
        </v-list-item-title>
      </v-list-item>
      <v-list-item
        v-if="dataset?.bbox"
        :href="downloadUrls.geojson"
        :disabled="total === 0"
        target="download"
        @click="clickDownload('geojson')"
      >
        <template #prepend>
          <v-icon :icon="mdiMap" />
        </template>
        <v-list-item-title>
          {{ t('geojson') }}
        </v-list-item-title>
      </v-list-item>
      <v-list-item
        v-if="dataset?.bbox"
        :href="downloadUrls.shp"
        :disabled="total === 0"
        target="download"
        @click="clickDownload('shp')"
      >
        <template #prepend>
          <v-icon :icon="mdiMap" />
        </template>
        <v-list-item-title>
          {{ t('shp') }}
        </v-list-item-title>
      </v-list-item>
    </v-list>
  </v-sheet>
</template>

<i18n lang="yaml">
en:
  downloadTitle: Download results
  alert1: These downloads take into consideration the current filters and sorting.
  alert2: The next formats are limited to the 10,000 first lines.
  csv: Download as CSV
  xlsx: Download as XLSX
  ods: Download as ODS
  geojson: Download as GeoJSON
  shp: Download as Shapefile
  cancel: Cancel
fr:
  downloadTitle: Télécharger les résultats
  alert1: Ces téléchargements tiennent compte du tri et de la recherche.
  alert2: Les formats suivants sont limités aux 10 000 premières lignes.
  csv: Télécharger au format CSV
  xlsx: Télécharger au format XLSX
  ods: Télécharger au format ODS
  geojson: Télécharger au format GeoJSON
  shp: Télécharger au format Shapefile
  cancel: Annuler
</i18n>

<script setup lang="ts">
import streamSaver from 'streamsaver'
import { withQuery } from 'ufo'
import { readCompactJson } from '@data-fair/data-fair-shared/compact-json/reader.ts'
import { compileCsv } from '@data-fair/data-fair-shared/compact-json/csv.ts'
import { mdiFileDelimitedOutline, mdiFileTableOutline, mdiMicrosoftExcel, mdiMap, mdiCancel } from '@mdi/js'
import debugModule from 'debug'

const debug = debugModule('download-results')

const { baseUrl, selectedCols, total, pageSize } = defineProps({
  baseUrl: { type: String, required: true },
  selectedCols: { type: Array as () => String[], required: true },
  total: { type: Number, required: true },
  // the lines of one page of the large CSV export, and the threshold of that large mode (smaller in tests)
  pageSize: { type: Number, default: 10000 }
})

// the limit of the other formats and of the CSV of one request
const maxLines = 10000

const emit = defineEmits(['download'])

const { t } = useI18n()
const { dataset } = useDatasetStore()

const largeCsvLoading = ref(false)
const largeCsvBufferProgress = ref(0)
const largeCsvProgress = ref(0)
const largeCsvCancelled = ref(false)
const showCsvOptions = ref(false)
const csvSep = ref(',')

const baseParams = computed(() => {
  const p: Record<string, any> = { size: maxLines, page: 1, truncate: undefined }
  if (selectedCols.length) p.select = selectedCols.join(',')
  return p
})
const downloadUrls = computed(() => ({
  csv: withQuery(baseUrl, { ...baseParams.value, format: 'csv', sep: csvSep.value }),
  xlsx: withQuery(baseUrl, { ...baseParams.value, format: 'xlsx' }),
  ods: withQuery(baseUrl, { ...baseParams.value, format: 'ods' }),
  geojson: withQuery(baseUrl, { ...baseParams.value, format: 'geojson' }),
  shp: withQuery(baseUrl, { ...baseParams.value, format: 'shp' })
}))

const pageRetries = 10
const pageRetryDelay = 2000

// the statuses ofetch retries, besides network errors and cut bodies
const retryStatuses = [408, 409, 425, 429, 500, 502, 503, 504]

// one compact-json page of /lines as CSV text, retried as a whole on a failure (network, server error, cut body)
// the CSV has the selected keys only, as the server's CSV: compact-json adds special columns after them (_score…)
const readCsvPage = async (url: string, selectKeys: string[], sep: string, schema: any[], first: boolean, signal: AbortSignal) => {
  for (let attempt = 0; ; attempt++) {
    let res: Response | undefined
    try {
      res = await fetch(url, { credentials: 'include', signal })
      if (!res.ok || !res.body) throw new Error(`${res.status} - ${await res.text()}`)
      let text = ''
      const csv = compileCsv(selectKeys, schema, { sep, header: first, bom: first })
      let toCsv: (row: any[]) => string = csv.row
      const env = await readCompactJson(res.body, {
        onHead: head => {
          text = csv.prologue
          // the selected keys come first in the columns: a row is then written as is, its extra cells ignored
          const positions = selectKeys.map(key => head.columns.indexOf(key))
          if (positions.some((p, i) => p !== i)) toCsv = row => csv.row(positions.map(p => p === -1 ? null : row[p]))
        },
        onRow: row => { text += toCsv(row) }
      })
      return { text, env }
    } catch (err) {
      if (attempt >= pageRetries || signal.aborted) throw err
      if (res && !res.ok && !retryStatuses.includes(res.status)) throw err
      debug('page read failed, retry', err)
      await new Promise(resolve => setTimeout(resolve, pageRetryDelay))
      if (signal.aborted) throw err
    }
  }
}

let fileStream: WritableStream | null = null
let writer: WritableStreamDefaultWriter | null = null
let abortController: AbortController | null = null
const downloadLargeCSV = useAsyncAction(async () => {
  largeCsvCancelled.value = false
  largeCsvLoading.value = true
  abortController = new AbortController()
  const signal = abortController.signal
  let complete = false
  let failure: unknown
  try {
    streamSaver.mitm = `${$sitePath}/data-fair/streamsaver/mitm.html`
    fileStream = streamSaver.createWriteStream(`${dataset.value?.slug}.csv`)
    writer = fileStream.getWriter()

    // compact-json pages written as CSV here: an explicit select, so the columns are known and stable
    const schema = dataset.value?.schema ?? []
    const selectKeys = selectedCols.length
      ? selectedCols.map(String)
      : schema.filter(p => !p['x-calculated']).map(p => p.key)
    const select = selectKeys.join(',')
    const sep = csvSep.value
    const encoder = new TextEncoder()
    let nbChunks = Math.ceil(total / pageSize)
    let nextUrl: string | undefined = withQuery(baseUrl, { size: pageSize, page: 1, select, format: 'compact-json' })
    let chunk = 0
    debug(`start download, nbChunks=${nbChunks}`)
    while (nextUrl && !largeCsvCancelled.value) {
      largeCsvBufferProgress.value = Math.min(((chunk + 1) / nbChunks) * 100, 100)
      debug('fetch next chunk', nextUrl)
      const first = chunk === 0
      // a page is written only once read whole, so that a retried page is never written twice
      const { text, env } = await readCsvPage(nextUrl, selectKeys, sep, schema, first, signal)
      if (first && typeof env.total === 'number') nbChunks = Math.max(Math.ceil(env.total / pageSize), 1)
      nextUrl = env.next
      if (largeCsvCancelled.value) break
      debug('write data to stream')
      await writer.write(encoder.encode(text))
      debug('data written')
      largeCsvProgress.value = Math.min(((chunk + 1) / nbChunks) * 100, 100)
      chunk += 1
    }
    if (!largeCsvCancelled.value) {
      complete = true
      clickDownload('csv')
    }
  } catch (error) {
    debug('download loop error', error)
    failure = error
    if (!largeCsvCancelled.value && !!error) throw error
  } finally {
    // a complete export is closed; a failed one is aborted, so the browser never keeps a truncated file as done
    // (a cancelled one was already aborted by cancelLargeCsv)
    if (writer && !largeCsvCancelled.value) {
      if (complete) await writer.close()
      else await writer.abort(failure).catch(() => {})
    }
    abortController = null
    largeCsvLoading.value = false
    largeCsvCancelled.value = false
    largeCsvBufferProgress.value = 0
    largeCsvProgress.value = 0
  }
})

const cancelLargeCsv = () => {
  debug('cancel the download')
  largeCsvCancelled.value = true
  abortController?.abort()
  if (writer) {
    try { writer.releaseLock() } catch (err) {}
  }
  if (fileStream) {
    try { fileStream.abort() } catch (err) {}
  }
}

const clickDownload = (format: string) => {
  parent.postMessage({ trackEvent: { action: 'download_filtered', label: `${dataset.value?.slug} - ${format}` } })
  emit('download')
}

</script>

<style lang="css" scoped>
</style>

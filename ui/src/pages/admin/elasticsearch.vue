<template>
  <v-container>
    <div class="d-flex align-center mb-4">
      <h2 class="text-title-large">
        {{ t('title') }}
      </h2>
      <v-spacer />
      <span
        v-if="lastFetchedLabel"
        class="text-body-small text-medium-emphasis mr-2"
      >{{ lastFetchedLabel }}</span>
      <v-btn
        :prepend-icon="mdiRefresh"
        :loading="diagnoseFetch.loading.value"
        size="small"
        variant="text"
        @click="refresh"
      >
        {{ t('refresh') }}
      </v-btn>
    </div>

    <v-alert
      v-if="data?.errors?.length"
      type="warning"
      variant="tonal"
      class="mb-4"
    >
      <div class="text-body-medium font-weight-bold">
        {{ t('partialErrors') }}
      </div>
      <ul>
        <li
          v-for="e in data.errors"
          :key="e.section"
        >
          <code>{{ e.section }}</code>: {{ e.message }}
        </li>
      </ul>
    </v-alert>

    <df-section-tabs
      id="cluster"
      :subtitle="t('sections.subtitles.cluster')"
      :title="t('sections.cluster')"
      color="admin"
    >
      <template #content>
        <div class="pa-4">
          <!-- Cluster header card -->
          <v-card
            v-if="data?.cluster"
            variant="flat"
            class="mb-4"
          >
            <v-card-title class="text-body-large">
              {{ t('cluster.title') }}
              <v-chip
                :color="statusColor(data.cluster.status)"
                size="small"
                class="ml-2"
              >
                {{ data.cluster.status }}
              </v-chip>
            </v-card-title>
            <v-card-text>
              <v-row density="compact">
                <v-col
                  v-for="kpi in clusterKpis"
                  :key="kpi.label"
                  cols="6"
                  md="3"
                >
                  <div class="text-body-small text-medium-emphasis">
                    {{ kpi.label }}
                  </div>
                  <div class="text-body-medium">
                    {{ kpi.value }}
                  </div>
                </v-col>
              </v-row>
            </v-card-text>
          </v-card>

          <!-- Nodes table -->
          <v-card
            v-if="data?.nodes"
            variant="flat"
            class="mb-4"
          >
            <v-card-title class="text-body-large">
              {{ t('nodes.title') }}
            </v-card-title>
            <v-data-table
              :headers="nodeHeaders"
              :items="data.nodes"
              :items-per-page="-1"
              item-value="id"
              density="compact"
              show-expand
            >
              <template #item.roles="{ item }">
                <v-chip
                  v-for="r in item.roles"
                  :key="r"
                  size="x-small"
                  class="mr-1"
                >
                  {{ r }}
                </v-chip>
              </template>
              <template #item.heapUsedPct="{ item }">
                {{ pctOrDash(item.heapUsedPct) }}
              </template>
              <template #item.parentBreaker="{ item }">
                <span
                  v-if="item.parentBreaker"
                  :class="(parentBreakerPct(item) ?? 0) >= 85 ? 'text-warning font-weight-bold' : ''"
                  :title="`${formatBytes(item.parentBreaker.estimatedBytes, locale)} / ${formatBytes(item.parentBreaker.limitBytes, locale)}`"
                >{{ pctOrDash(parentBreakerPct(item)) }}</span>
                <span v-else>—</span>
              </template>
              <template #item.cpuPct="{ item }">
                {{ pctOrDash(item.cpuPct) }}
              </template>
              <template #item.load1m="{ item }">
                {{ numOrDash(item.load1m) }}
              </template>
              <template #item.shardCount="{ item }">
                {{ shardCellLabel(item) }}
                <v-chip
                  v-if="isShardCapNear(item)"
                  :title="t('nodes.shardCap')"
                  color="warning"
                  size="x-small"
                  class="ml-1"
                >
                  !
                </v-chip>
              </template>
              <template #item.disk="{ item }">
                {{ pctOrDash(item.disk.usedPct) }}
                <v-chip
                  v-if="item.disk.watermark && item.disk.watermark !== 'ok'"
                  :color="watermarkColor(item.disk.watermark)"
                  size="x-small"
                  class="ml-1"
                >
                  {{ item.disk.watermark }}
                </v-chip>
              </template>
              <template #expanded-row="{ columns, item }">
                <tr>
                  <td :colspan="columns.length">
                    <div class="my-2">
                      <div
                        v-if="trippedBreakers(item).length"
                        class="mb-2"
                      >
                        <strong>{{ t('nodes.breakers') }}:</strong>
                        <span
                          v-for="b in trippedBreakers(item)"
                          :key="b.name"
                          class="ml-2"
                        ><code>{{ b.name }}</code>: {{ b.tripped }}</span>
                      </div>
                      <div v-if="item.threadPoolsOfInterest.length">
                        <strong>{{ t('nodes.threadPools') }}:</strong>
                        <table class="ml-2 text-body-small">
                          <tr>
                            <th>name</th>
                            <th>active</th>
                            <th>queue</th>
                            <th>rejected</th>
                          </tr>
                          <tr
                            v-for="tp in item.threadPoolsOfInterest"
                            :key="tp.name"
                          >
                            <td><code>{{ tp.name }}</code></td>
                            <td>{{ tp.active }}</td>
                            <td>{{ tp.queue }}</td>
                            <td>{{ tp.rejected }}</td>
                          </tr>
                        </table>
                      </div>
                      <div
                        v-if="item.indexingPressure"
                        class="mt-2"
                      >
                        <strong>{{ t('nodes.indexingPressure') }}:</strong>
                        combined={{ formatBytes(item.indexingPressure.currentCombinedBytes, locale) }},
                        primary={{ formatBytes(item.indexingPressure.currentPrimaryBytes, locale) }},
                        coord={{ formatBytes(item.indexingPressure.currentCoordinatingBytes, locale) }}
                        <br>
                        <strong>{{ t('nodes.indexingRejections') }}:</strong>
                        coord={{ item.indexingPressure.coordinatingRejections }},
                        primary={{ item.indexingPressure.primaryRejections }}
                      </div>
                      <div
                        v-if="item.oldGc"
                        class="mt-2"
                      >
                        <strong>{{ t('nodes.oldGc') }}:</strong>
                        {{ item.oldGc.count }} ({{ Math.round(item.oldGc.timeMs / 1000) }} s)
                      </div>
                    </div>
                  </td>
                </tr>
              </template>
            </v-data-table>
          </v-card>
        </div>
      </template>
    </df-section-tabs>

    <df-section-tabs
      v-if="data"
      id="long-tasks"
      :subtitle="t('sections.subtitles.longTasks')"
      :title="t('longTasks.title')"
      :tabs="longTaskTabs"
      color="admin"
    >
      <template #windows>
        <!-- Long-running search queries -->
        <v-tabs-window-item value="search">
          <v-card
            v-if="data"
            variant="flat"
            class="mb-4"
          >
            <v-alert
              v-if="data.longTasks.search.truncated"
              type="warning"
              variant="tonal"
              class="mx-4 mb-2"
            >
              {{ t('longTasks.truncated', { shown: data.longTasks.search.items.length, total: data.longTasks.search.totalCount }) }}
            </v-alert>
            <v-data-table
              :headers="searchTaskHeaders"
              :items="data.longTasks.search.items"
              :items-per-page="25"
              :no-data-text="t('longTasks.noneSearch')"
              item-value="id"
              density="compact"
              show-expand
            >
              <template #item.runningTimeMs="{ item }">
                {{ Math.round(item.runningTimeMs) }} ms
              </template>
              <template #item.primary="{ item }">
                <template v-if="item.targets[0]?.datasetId">
                  <a
                    :href="`/data-fair/dataset/${item.targets[0].datasetId}`"
                    target="_top"
                    class="simple-link"
                  >{{ item.targets[0].datasetTitle || item.targets[0].datasetId }}</a>
                </template>
                <template v-else-if="item.targets[0]">
                  <code>{{ item.targets[0].indexName }}</code>
                </template>
                <span
                  v-else
                  class="text-medium-emphasis"
                >—</span>
              </template>
              <template #expanded-row="{ columns, item }">
                <tr>
                  <td :colspan="columns.length">
                    <div
                      v-if="item.sourceQuery"
                      class="my-2"
                    >
                      <strong>{{ t('longTasks.sourceQuery') }}:</strong>
                      <pre class="text-body-small">{{ JSON.stringify(item.sourceQuery, null, 2) }}</pre>
                    </div>
                    <div
                      v-else-if="item.sourceQueryOversized"
                      class="my-2 text-medium-emphasis"
                    >
                      {{ t('longTasks.sourceQueryOversized') }}
                      <pre class="text-body-small mt-1">{{ item.description }}</pre>
                    </div>
                    <pre
                      v-else
                      class="text-body-small"
                    >{{ item.description }}</pre>
                    <div v-if="item.targets.length > 1">
                      <strong>{{ t('longTasks.otherTargets') }}:</strong>
                      <ul>
                        <li
                          v-for="(tgt, i) in item.targets.slice(1)"
                          :key="i"
                        >
                          <a
                            v-if="tgt.datasetId"
                            :href="`/data-fair/dataset/${tgt.datasetId}`"
                            target="_top"
                            class="simple-link"
                          >{{ tgt.datasetTitle || tgt.datasetId }}</a>
                          <code v-else>{{ tgt.indexName }}</code>
                        </li>
                      </ul>
                    </div>
                  </td>
                </tr>
              </template>
            </v-data-table>
          </v-card>
        </v-tabs-window-item>

        <!-- Other long-running tasks -->
        <v-tabs-window-item value="other">
          <v-card
            v-if="data"
            variant="flat"
            class="mb-4"
          >
            <v-alert
              v-if="data.longTasks.other.truncated"
              type="warning"
              variant="tonal"
              class="mx-4 mb-2"
            >
              {{ t('longTasks.truncated', { shown: data.longTasks.other.items.length, total: data.longTasks.other.totalCount }) }}
            </v-alert>
            <v-data-table
              :headers="otherTaskHeaders"
              :items="data.longTasks.other.items"
              :items-per-page="25"
              :no-data-text="t('longTasks.noneOther')"
              item-value="id"
              density="compact"
              show-expand
            >
              <template #item.category="{ item }">
                <v-chip
                  :color="categoryColor(item.category)"
                  size="x-small"
                >
                  {{ item.category }}
                </v-chip>
              </template>
              <template #item.runningTimeMs="{ item }">
                {{ Math.round(item.runningTimeMs) }} ms
              </template>
              <template #item.primary="{ item }">
                <template v-if="item.targets[0]?.datasetId">
                  <a
                    :href="`/data-fair/dataset/${item.targets[0].datasetId}`"
                    target="_top"
                    class="simple-link"
                  >{{ item.targets[0].datasetTitle || item.targets[0].datasetId }}</a>
                </template>
                <template v-else-if="item.targets[0]">
                  <code>{{ item.targets[0].indexName }}</code>
                </template>
                <span
                  v-else
                  class="text-medium-emphasis"
                >—</span>
              </template>
              <template #expanded-row="{ columns, item }">
                <tr>
                  <td :colspan="columns.length">
                    <pre class="text-body-small">{{ item.description }}</pre>
                    <div v-if="item.targets.length > 1">
                      <strong>{{ t('longTasks.otherTargets') }}:</strong>
                      <ul>
                        <li
                          v-for="(tgt, i) in item.targets.slice(1)"
                          :key="i"
                        >
                          <a
                            v-if="tgt.datasetId"
                            :href="`/data-fair/dataset/${tgt.datasetId}`"
                            target="_top"
                            class="simple-link"
                          >{{ tgt.datasetTitle || tgt.datasetId }}</a>
                          <code v-else>{{ tgt.indexName }}</code>
                        </li>
                      </ul>
                    </div>
                  </td>
                </tr>
              </template>
            </v-data-table>
          </v-card>
        </v-tabs-window-item>
      </template>
    </df-section-tabs>

    <df-section-tabs
      id="indices"
      :subtitle="t('sections.subtitles.indices')"
      :title="t('sections.indices')"
      color="admin"
    >
      <template #content>
        <div class="pa-4">
          <!-- Unassigned shards -->
          <v-card
            variant="flat"
            class="mb-4"
          >
            <v-card-title class="text-body-large">
              {{ t('unassignedShards.title') }}
            </v-card-title>
            <v-card-text
              v-if="!data?.unassignedShards?.length"
              class="text-medium-emphasis"
            >
              {{ t('unassignedShards.none') }}
            </v-card-text>
            <v-data-table
              v-else
              :headers="unassignedHeaders"
              :items="unassignedShardRows"
              :items-per-page="25"
              item-value="rowKey"
              density="compact"
              show-expand
            >
              <template #item.index="{ item }">
                <a
                  v-if="item.datasetId"
                  :href="`/data-fair/dataset/${item.datasetId}`"
                  target="_top"
                  class="simple-link"
                >{{ item.datasetTitle || item.datasetId }}</a>
                <code v-else>{{ item.index }}</code>
              </template>
              <template #item.primary="{ item }">
                {{ item.primary ? 'primary' : 'replica' }}
              </template>
              <template #expanded-row="{ columns, item }">
                <tr>
                  <td :colspan="columns.length">
                    <pre class="text-body-small">{{ item.details ?? '—' }}</pre>
                  </td>
                </tr>
              </template>
            </v-data-table>
          </v-card>

          <!-- Indices summary -->
          <v-card
            v-if="data?.indicesSummary"
            variant="flat"
            class="mb-4"
          >
            <v-card-title class="text-body-large">
              {{ t('indices.title') }}
            </v-card-title>
            <v-card-text>
              <v-row density="compact">
                <v-col
                  cols="6"
                  md="3"
                >
                  <div class="text-body-small text-medium-emphasis">
                    {{ t('indices.nbDataFairIndices') }}
                  </div>
                  <div class="text-body-medium">
                    {{ data.indicesSummary.nbDataFairIndices }}
                  </div>
                </v-col>
                <v-col
                  cols="6"
                  md="3"
                >
                  <div class="text-body-small text-medium-emphasis">
                    {{ t('indices.nbDatasetsWithIndex') }}
                  </div>
                  <div class="text-body-medium">
                    {{ data.indicesSummary.nbDatasetsWithIndex }} / {{ data.indicesSummary.nbDatasetsInMongo }}
                  </div>
                </v-col>
                <v-col
                  cols="6"
                  md="3"
                >
                  <div class="text-body-small text-medium-emphasis">
                    {{ t('indices.totalDocs') }}
                  </div>
                  <div class="text-body-medium">
                    {{ data.indicesSummary.totalDocs }}
                  </div>
                </v-col>
                <v-col
                  cols="6"
                  md="3"
                >
                  <div class="text-body-small text-medium-emphasis">
                    {{ t('indices.totalPrimary') }}
                  </div>
                  <div class="text-body-medium">
                    {{ formatBytes(data.indicesSummary.totalPrimaryBytes, locale) }}
                  </div>
                </v-col>
                <v-col
                  cols="6"
                  md="3"
                >
                  <div class="text-body-small text-medium-emphasis">
                    {{ t('indices.deletedRatio') }}
                  </div>
                  <div class="text-body-medium">
                    {{ (data.indicesSummary.deletedRatio * 100).toFixed(1) }}%
                  </div>
                </v-col>
              </v-row>
            </v-card-text>
          </v-card>

          <!-- Indices named after a dataset that the hourly sweep deletes (orphan) or will delete (pending),
         with the shared definition of datasets/es/operations.ts classifyIndex -->
          <v-card
            v-if="data?.orphanIndices"
            variant="flat"
            class="mb-4"
          >
            <v-card-title class="text-body-large">
              {{ t('orphans.title') }}
            </v-card-title>
            <v-card-text>
              <p class="text-medium-emphasis mb-2">
                {{ t('orphans.help') }}
              </p>
              <v-table
                density="compact"
                class="mb-2"
                style="max-width: 600px"
              >
                <thead>
                  <tr>
                    <th />
                    <th>{{ t('orphans.headers.count') }}</th>
                    <th>{{ t('orphans.headers.size') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="row in orphanVolumeRows"
                    :key="row.key"
                  >
                    <td>{{ row.label }}</td>
                    <td>{{ row.count }}</td>
                    <td>
                      {{ formatBytes(row.storeBytes, locale) }}
                      <v-chip
                        v-if="row.state === 'orphan' && row.count > 0"
                        color="warning"
                        size="x-small"
                        class="ml-1"
                      >
                        !
                      </v-chip>
                    </td>
                  </tr>
                </tbody>
              </v-table>
              <p
                v-if="data.orphanIndices.lastSweep"
                class="text-body-small text-medium-emphasis"
              >
                {{ t('orphans.lastSweep', { date: dayjs(data.orphanIndices.lastSweep.at).format('lll'), nb: data.orphanIndices.lastSweep.nbDeleted }) }}
              </p>
              <p
                v-else
                class="text-body-small text-medium-emphasis"
              >
                {{ t('orphans.noSweep') }}
              </p>
              <v-alert
                v-if="data.orphanIndices.lastSweep?.refused"
                type="error"
                variant="tonal"
                density="compact"
                class="my-2"
              >
                {{ t('orphans.refused', data.orphanIndices.lastSweep.refused) }}
              </v-alert>
              <v-alert
                v-if="data.orphanIndices.lastSweep?.nbFailures"
                type="warning"
                variant="tonal"
                density="compact"
                class="my-2"
              >
                {{ t('orphans.failures', { nb: data.orphanIndices.lastSweep.nbFailures }) }}
                <ul>
                  <li
                    v-for="f in data.orphanIndices.lastSweep.failures"
                    :key="f.index"
                  >
                    <code>{{ f.index }}</code> : {{ f.message }}
                  </li>
                </ul>
              </v-alert>
            </v-card-text>
            <template v-if="data.orphanIndices.largest.items.length">
              <v-card-subtitle v-if="data.orphanIndices.largest.truncated">
                {{ t('orphans.truncated', { shown: data.orphanIndices.largest.items.length, total: data.orphanIndices.largest.totalCount }) }}
              </v-card-subtitle>
              <v-data-table
                :headers="orphanHeaders"
                :items="data.orphanIndices.largest.items"
                :items-per-page="25"
                item-value="index"
                density="compact"
              >
                <template #item.index="{ item }">
                  <code>{{ item.index }}</code>
                </template>
                <template #item.datasetId="{ item }">
                  <a
                    v-if="item.datasetTitle"
                    :href="`/data-fair/dataset/${item.datasetId}`"
                    target="_top"
                    class="simple-link"
                  >{{ item.datasetTitle }}</a>
                  <span v-else>{{ item.datasetId }}</span>
                </template>
                <template #item.reason="{ item }">
                  {{ t('orphans.reasons.' + reasonKey(item.reason)) }}
                </template>
                <template #item.deleteInMs="{ item }">
                  {{ deletionLabel(item) }}
                </template>
                <template #item.ageMs="{ item }">
                  {{ item.ageMs == null ? '—' : formatDelay(item.ageMs) }}
                </template>
                <template #item.storeBytes="{ item }">
                  {{ formatBytes(item.storeBytes, locale) }}
                </template>
              </v-data-table>
            </template>
          </v-card>
        </div>
      </template>
    </df-section-tabs>

    <!-- Datasets that need an action (a reindex, a capability), one tab per list -->
    <df-section-tabs
      v-if="data"
      id="datasets"
      :subtitle="t('sections.subtitles.datasets')"
      :title="t('sections.datasets')"
      :tabs="datasetTabs"
      color="admin"
    >
      <template #windows>
        <!-- Datasets with ES warnings (moved from errors.vue) -->
        <v-tabs-window-item
          v-if="data.datasetsWithEsWarnings"
          value="warnings"
        >
          <p
            v-if="data.datasetsWithEsWarnings.count === 0"
            class="text-medium-emphasis"
          >
            {{ t('warnings.none') }}
          </p>
          <v-sheet
            v-else
            class="my-4"
            style="max-height:800px; overflow-y: scroll;"
          >
            <v-list lines="two">
              <v-list-item
                v-for="w in data.datasetsWithEsWarnings.results"
                :key="w.id"
              >
                <v-list-item-title>
                  <a
                    :href="`/data-fair/dataset/${w.id}`"
                    target="_top"
                    class="simple-link"
                  >{{ w.title }} ({{ w.owner.name }})</a>
                </v-list-item-title>
                <v-list-item-subtitle>{{ w.esWarning }}</v-list-item-subtitle>
                <template #append>
                  <!-- reindex rebuilds the index with the SAME mapping, so it cannot fix
                   IgnoredKeywordValues (an ignore_above / capability-config issue) -->
                  <v-btn
                    v-if="w.esWarning !== 'IgnoredKeywordValues'"
                    :icon="mdiPlay"
                    :title="t('warnings.reindex')"
                    :loading="reindex.loading.value"
                    color="primary"
                    variant="text"
                    @click="reindex.execute(w.id)"
                  />
                </template>
              </v-list-item>
            </v-list>
          </v-sheet>
        </v-tabs-window-item>

        <!-- REST datasets whose index predates the _bytes mapping: single-line writes are refused
         until a full reindex rebuilds it (docs/architecture/storage-accounting.md) -->
        <v-tabs-window-item
          v-if="data.restDatasetsWithoutLineBytes"
          value="legacyIndex"
        >
          <p
            v-if="data.restDatasetsWithoutLineBytes.count === 0"
            class="text-medium-emphasis"
          >
            {{ t('legacyIndex.none') }}
          </p>
          <template v-else>
            <p class="text-medium-emphasis">
              {{ t('legacyIndex.help', { count: data.restDatasetsWithoutLineBytes.count }) }}
            </p>
            <v-sheet
              class="my-4"
              style="max-height:800px; overflow-y: scroll;"
            >
              <v-list lines="two">
                <v-list-item
                  v-for="d in data.restDatasetsWithoutLineBytes.results"
                  :key="d.id"
                >
                  <v-list-item-title>
                    <a
                      :href="`/data-fair/dataset/${d.id}`"
                      target="_top"
                      class="simple-link"
                    >{{ d.title }} ({{ d.owner.name }})</a>
                  </v-list-item-title>
                  <v-list-item-subtitle>
                    {{ t('legacyIndex.subtitle', { status: d.status, count: d.count ?? 0, date: d.dataUpdatedAt ? dayjs(d.dataUpdatedAt).format('lll') : '-' }) }}
                  </v-list-item-subtitle>
                  <template #append>
                    <v-btn
                      :icon="mdiPlay"
                      :title="t('legacyIndex.reindex')"
                      :loading="reindex.loading.value"
                      color="primary"
                      variant="text"
                      @click="reindex.execute(d.id)"
                    />
                  </template>
                </v-list-item>
              </v-list>
            </v-sheet>
          </template>
        </v-tabs-window-item>

        <!-- Datasets whose prepared tiles (vtPrepare) are in the layout of an older index: read with a
         script, slower, until a full reindex rebuilds the index. Nothing is broken. -->
        <v-tabs-window-item
          v-if="data.datasetsWithLegacyPreparedTiles"
          value="legacyTiles"
        >
          <p
            v-if="data.datasetsWithLegacyPreparedTiles.count === 0"
            class="text-medium-emphasis"
          >
            {{ t('legacyTiles.none') }}
          </p>
          <template v-else>
            <p class="text-medium-emphasis">
              {{ t('legacyTiles.help', { count: data.datasetsWithLegacyPreparedTiles.count }) }}
            </p>
            <v-sheet
              class="my-4"
              style="max-height:800px; overflow-y: scroll;"
            >
              <v-list lines="two">
                <v-list-item
                  v-for="d in data.datasetsWithLegacyPreparedTiles.results"
                  :key="d.id"
                >
                  <v-list-item-title>
                    <a
                      :href="`/data-fair/dataset/${d.id}`"
                      target="_top"
                      class="simple-link"
                    >{{ d.title }} ({{ d.owner.name }})</a>
                  </v-list-item-title>
                  <v-list-item-subtitle>
                    {{ t('legacyTiles.subtitle', { status: d.status, count: d.count ?? 0, date: d.dataUpdatedAt ? dayjs(d.dataUpdatedAt).format('lll') : '-' }) }}
                  </v-list-item-subtitle>
                  <template #append>
                    <v-btn
                      :icon="mdiPlay"
                      :title="t('legacyTiles.reindex')"
                      :loading="reindex.loading.value"
                      color="primary"
                      variant="text"
                      @click="reindex.execute(d.id)"
                    />
                  </template>
                </v-list-item>
              </v-list>
            </v-sheet>
          </template>
        </v-tabs-window-item>
      </template>
    </df-section-tabs>

    <!-- Geographic density (docs/architecture/map-tiles.md, "Density and prepared tiles"): the
         datasets whose vector tiles are served sampled, those prepared tiles would fill, and the others -->
    <df-section-tabs
      v-if="data?.geoDensity"
      id="geo-density"
      :subtitle="t('sections.subtitles.geoDensity')"
      :title="t('geoDensity.title')"
      color="admin"
    >
      <template #content>
        <div class="pa-4">
          <p class="text-medium-emphasis">
            {{ t('geoDensity.help', { maxPageSize: geoMaxPageSize.toLocaleString(locale), sampledFrom: (geoMaxPageSize / 20).toLocaleString(locale) }) }}
          </p>
          <p class="text-medium-emphasis mt-2">
            {{ t('geoDensity.prepared', { maxPageSize: geoMaxPageSize.toLocaleString(locale) }) }}
          </p>
          <p class="text-medium-emphasis mt-2">
            {{ t('geoDensity.reading', { maxPageSize: geoMaxPageSize.toLocaleString(locale) }) }}
          </p>
          <p
            v-if="data.geoDensity.pending"
            class="text-medium-emphasis"
          >
            {{ t('geoDensity.pending', { count: data.geoDensity.pending }) }}
          </p>
          <template
            v-for="list in (['candidates', 'notPreparable'] as const)"
            :key="list"
          >
            <h4 class="text-title-medium mt-4">
              {{ t(`geoDensity.${list}.title`, { count: data.geoDensity[list].count }) }}
            </h4>
            <p class="text-medium-emphasis">
              {{ t(`geoDensity.${list}.help`, { maxPageSize: geoMaxPageSize.toLocaleString(locale) }) }}
            </p>
            <p
              v-if="data.geoDensity[list].count === 0"
              class="text-medium-emphasis"
            >
              {{ t('geoDensity.none') }}
            </p>
            <v-table
              v-else
              density="compact"
              class="my-2"
            >
              <thead>
                <tr>
                  <th style="min-width: 140px">
                    {{ t('geoDensity.dataset') }}
                  </th>
                  <th class="text-right">
                    {{ t('geoDensity.lines') }}
                  </th>
                  <th
                    v-for="z in densityZooms(list)"
                    :key="z"
                    class="text-right text-no-wrap"
                  >
                    {{ t('geoDensity.zoom', { z }) }}
                    <div class="text-medium-emphasis font-weight-regular">
                      {{ t(`geoDensity.scale.z${z}`) }}
                    </div>
                  </th>
                  <th
                    v-if="list === 'candidates'"
                    class="text-right"
                  >
                    {{ t('geoDensity.vertices') }}
                  </th>
                  <th v-if="list === 'candidates'">
                    {{ t('geoDensity.gain') }}
                  </th>
                  <th v-else>
                    {{ t('geoDensity.reason') }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="d in data.geoDensity[list].results"
                  :key="d.id"
                  :data-dataset="d.id"
                >
                  <td>
                    <a
                      :href="`/data-fair/dataset/${d.id}`"
                      target="_top"
                      class="simple-link"
                    >{{ d.title }}</a>
                    <span class="text-medium-emphasis"> ({{ d.owner.name }})</span>
                  </td>
                  <td class="text-right">
                    {{ (d.count ?? 0).toLocaleString(locale) }}
                  </td>
                  <td
                    v-for="z in densityZooms(list)"
                    :key="z"
                    :class="{ 'font-weight-bold': zoomOf(d, z)?.saturatedTiles }"
                    :title="t('geoDensity.cellTitle', { saturated: zoomOf(d, z)?.saturatedTiles ?? 0, max: (zoomOf(d, z)?.maxCount ?? 0).toLocaleString(locale) })"
                    class="text-right text-no-wrap"
                  >
                    <div>{{ t('geoDensity.tiles', zoomOf(d, z)?.saturatedTiles ?? 0) }}</div>
                    <div class="text-body-small text-medium-emphasis font-weight-regular">
                      {{ t('geoDensity.max', { max: (zoomOf(d, z)?.maxCount ?? 0).toLocaleString(locale) }) }}
                    </div>
                  </td>
                  <td
                    v-if="list === 'candidates'"
                    class="text-right text-no-wrap"
                  >
                    <template v-if="d.geoVertices">
                      {{ Math.round(d.geoVertices.avg).toLocaleString(locale) }}
                      <span class="text-medium-emphasis">/ {{ d.geoVertices.max.toLocaleString(locale) }}</span>
                    </template>
                    <span
                      v-else
                      :title="t('geoDensity.noVertices')"
                      class="text-medium-emphasis"
                    >-</span>
                  </td>
                  <td v-if="list === 'candidates'">
                    <v-chip
                      v-for="gain in gainsOf(d)"
                      :key="gain"
                      :title="t(`geoDensity.gains.${gain}.title`, { maxPageSize: geoMaxPageSize.toLocaleString(locale), heavy: data.geoDensity.heavyVertices })"
                      :data-gain="gain"
                      size="small"
                      class="mr-1"
                    >
                      {{ t(`geoDensity.gains.${gain}.label`) }}
                    </v-chip>
                  </td>
                  <td v-else>
                    <v-chip
                      :title="t(`geoDensity.reasons.${d.hasGeometry ? 'z12' : 'points'}.title`)"
                      :data-reason="d.hasGeometry ? 'z12' : 'points'"
                      size="small"
                    >
                      {{ t(`geoDensity.reasons.${d.hasGeometry ? 'z12' : 'points'}.label`) }}
                    </v-chip>
                  </td>
                </tr>
              </tbody>
            </v-table>
          </template>
        </div>
      </template>
    </df-section-tabs>

    <v-progress-circular
      v-if="diagnoseFetch.loading.value && !data"
      color="admin"
      indeterminate
    />

    <df-navigation-right>
      <df-toc :sections="tocSections" />
    </df-navigation-right>
  </v-container>
</template>

<i18n lang="yaml">
en:
  title: Elasticsearch
  refresh: Refresh
  lastFetched: 'Last fetched: {time}'
  partialErrors: Some sections failed to load
  sections:
    cluster: Cluster and nodes
    indices: Shards and indices
    datasets: Datasets to handle
    subtitles:
      cluster: Cluster health and the load of each node
      longTasks: Elasticsearch tasks running beyond the threshold
      indices: Unassigned shards, data-fair indices and orphan indices
      datasets: Datasets whose index needs an action
      geoDensity: The datasets that would gain from prepared vector tiles
    tabs:
      search: Search queries
      other: Other tasks
      warnings: Elasticsearch warnings
      legacyIndex: Editable, to reindex
      legacyTiles: Prepared tiles, to reindex
  cluster:
    title: Cluster
    dataNodes: Data nodes
    activeShards: Active shards
    unassigned: Unassigned
    relocating: Relocating
    initializing: Initializing
    pendingTasks: Pending tasks
    pendingTasksAge: 'max age {age} ms'
  nodes:
    title: Nodes
    breakers: Tripped breakers
    threadPools: Thread pools (queue / rejected)
    indexingPressure: Indexing pressure
    indexingRejections: Writes refused since the node started
    oldGc: Old GC collections since the node started
    shardCap: Near per-node shard cap
  longTasks:
    title: Long-running tasks
    searchTitle: Long-running search queries
    otherTitle: Other long-running tasks
    noneSearch: No search queries above the configured threshold
    noneOther: No other tasks above the configured threshold
    otherTargets: Other targets
    sourceQuery: Source query
    sourceQueryOversized: Query too large to display inline — raw description below
    truncated: 'Showing top {shown} of {total} — cluster may be saturated (pending tasks, thread-pool rejections, stuck queries).'
    headers:
      running: running
      target: target
      node: node
      category: category
      action: action
  unassignedShards:
    title: Unassigned shards
    none: No unassigned shards
  indices:
    title: Data-fair indices
    nbDataFairIndices: Indices
    nbDatasetsWithIndex: Datasets with index
    totalDocs: Total docs
    totalPrimary: Primary storage
    deletedRatio: Deleted docs
  orphans:
    title: Orphan indices
    help: "Indices named after a dataset but referenced by no alias, or whose dataset no longer exists. The hourly sweep deletes the orphans; the pending ones are inside the 24h grace period (a running indexing has no alias yet) or their dataset is locked by a running task. Sizes include replicas."
    headers:
      count: Count
      size: Size
      index: index
      dataset: dataset
      reason: reason
      age: age
      deletion: deletion
    states:
      orphan: Orphans
      pending: Pending
    reasons:
      noAlias: no alias
      datasetDeleted: dataset deleted
    lastSweep: "Last sweep on {date}: {nb} index(es) deleted."
    noSweep: No sweep recorded.
    refused: "The last sweep refused to delete {nbDeleted} of {nbDatasetIndices} indices whose dataset is missing from the database: check the database connection."
    failures: "{nb} deletion(s) failed in the last sweep, retried in the next one:"
    truncated: "The {shown} largest of {total}"
    nextSweep: next sweep
    locked: after the running task
    unknownAge: unknown creation date
    hours: "{n}h"
    days: "{n}d"
  warnings:
    title: Datasets with Elasticsearch warnings
    none: No datasets with Elasticsearch warnings
    reindex: Reindex
  legacyIndex:
    title: Editable datasets to reindex
    none: No editable dataset on an index older than version 6.18.0
    help: "{count} editable dataset(s) on an index built before version 6.18.0: line-by-line writes were lost there between the 6.18.0 deployment and its fix, a full reindex rebuilds the index from the stored data."
    subtitle: "status {status}, {count} lines, last write {date}"
    reindex: Reindex
  legacyTiles:
    title: Prepared vector tiles to reindex
    none: No dataset with prepared vector tiles in the former storage
    help: "{count} dataset(s) with vector tiles prepared at indexing, still in the former storage: their tiles work but cost more than twice as much to read. A full reindex stores them the new way; it also happens by itself the next time the dataset is fully indexed."
    subtitle: "status {status}, {count} lines, last data update {date}"
    reindex: Reindex
  geoDensity:
    title: Density of vector tiles
    help: "A vector tile reads at most {maxPageSize} features. Once a tile holds more than {sampledFrom}, Data Fair also counts its 8 neighbours (9 Elasticsearch requests) and thins it out in proportion to the densest one. These are the most expensive tiles, behind the 429 errors on dense maps."
    prepared: "With the \"Prepared vector tiles\" capability of a geometry column, geometries are cut into tiles at indexing, up to zoom 10. A tile then reads these pieces, without counting its neighbours or carrying whole geometries, and fills up to {maxPageSize} features: not always complete, but fuller and cheaper."
    reading: "Zoom columns: the number of tiles over {maxPageSize} features, then the features of the densest tile."
    tiles: "no tile | {n} tile | {n} tiles"
    max: "max {max}"
    reason: Reason
    reasons:
      points:
        label: Lat/lon points
        title: "No geometry column: prepared tiles cannot be activated"
      z12:
        label: Dense at zoom 12
        title: "Prepared tiles stop at zoom 10: the dense tiles are beyond"
    gain: Expected gain
    gains:
      fuller:
        label: Fuller tiles
        title: "Tiles over {maxPageSize} features up to zoom 10: thinned out today, fuller once prepared, without the neighbour counts"
      lighter:
        label: Lighter geometries
        title: "{heavy} vertices or more per geometry on average: every tile reads and cuts the whole geometries today, whatever the density"
    scale:
      z6: large region
      z8: county
      z10: metro area
      z12: town
    pending: "{count} dataset(s) still waiting for their density (computed in the background)."
    none: None
    dataset: Dataset
    lines: Lines
    zoom: "Zoom {z}"
    vertices: "Vertices (avg / max)"
    noVertices: Counted at the next full indexing of the dataset
    cellTitle: "{saturated} tile(s) served sampled, {max} features in the densest tile"
    candidates:
      title: "Candidates for prepared tiles ({count})"
      help: "Geometry column without prepared tiles. To prepare them: the \"Prepared vector tiles\" capability on the geometry column, then a reindex."
    notPreparable:
      title: "Dense, out of reach of prepared tiles ({count})"
      help: "Tiles over {maxPageSize} features that preparation does not reach: latitude / longitude points (no geometry column to cut), or a density over the limit at zoom 12 only."
fr:
  title: Elasticsearch
  refresh: Rafraîchir
  lastFetched: 'Dernière mise à jour : {time}'
  partialErrors: Certaines sections n'ont pas pu être chargées
  sections:
    cluster: Cluster et nœuds
    indices: Shards et index
    datasets: Jeux de données à traiter
    subtitles:
      cluster: État du cluster et charge de chaque nœud
      longTasks: Tâches Elasticsearch en cours au-delà du seuil
      indices: Shards non assignés, index de data-fair et index orphelins
      datasets: Jeux de données dont l'index demande une action
      geoDensity: Les jeux de données qui gagneraient aux tuiles vectorielles préparées
    tabs:
      search: Requêtes de recherche
      other: Autres tâches
      warnings: Avertissements Elasticsearch
      legacyIndex: Éditables, à réindexer
      legacyTiles: Tuiles préparées, à réindexer
  cluster:
    title: Cluster
    dataNodes: Nœuds data
    activeShards: Shards actifs
    unassigned: Non assignés
    relocating: En déplacement
    initializing: En initialisation
    pendingTasks: Tâches en attente
    pendingTasksAge: 'max age {age} ms'
  nodes:
    title: Nœuds
    breakers: Disjoncteurs déclenchés
    threadPools: Pools de threads (queue / rejected)
    indexingPressure: Pression d'indexation
    indexingRejections: Écritures refusées depuis le démarrage
    oldGc: Collectes old GC depuis le démarrage
    shardCap: Proche de la limite de shards par nœud
  longTasks:
    title: Tâches longues
    searchTitle: Requêtes de recherche longues
    otherTitle: Autres tâches longues
    noneSearch: Aucune requête de recherche au-delà du seuil
    noneOther: Aucune autre tâche au-delà du seuil
    otherTargets: Autres cibles
    sourceQuery: Requête source
    sourceQueryOversized: Requête trop volumineuse pour être affichée — description brute ci-dessous
    truncated: 'Affichage des {shown} premières sur {total} — le cluster est peut-être saturé (tâches en attente, rejets de pool de threads, requêtes bloquées).'
    headers:
      running: durée
      target: cible
      node: nœud
      category: catégorie
      action: action
  unassignedShards:
    title: Shards non assignés
    none: Aucun shard non assigné
  indices:
    title: Index data-fair
    nbDataFairIndices: Index
    nbDatasetsWithIndex: Datasets avec index
    totalDocs: Documents (total)
    totalPrimary: Stockage primaire
    deletedRatio: Documents supprimés
  orphans:
    title: Index orphelins
    help: "Index nommés d'après un jeu de données mais référencés par aucun alias, ou dont le jeu de données n'existe plus. Le balayage horaire supprime les orphelins ; les index en attente sont dans le délai de grâce de 24 h (une indexation en cours n'a pas encore d'alias) ou leur jeu de données est verrouillé par une tâche en cours. Volumes réplicas compris."
    headers:
      count: Nombre
      size: Taille
      index: index
      dataset: jeu de données
      reason: raison
      age: âge
      deletion: suppression
    states:
      orphan: Orphelins
      pending: En attente
    reasons:
      noAlias: sans alias
      datasetDeleted: jeu de données supprimé
    lastSweep: "Dernier balayage le {date} : {nb} index supprimé(s)."
    noSweep: Aucun balayage enregistré.
    refused: "Le dernier balayage a refusé de supprimer {nbDeleted} des {nbDatasetIndices} index dont le jeu de données est absent de la base : vérifiez la connexion à la base de données."
    failures: "{nb} suppression(s) en échec au dernier balayage, retentée(s) au prochain :"
    truncated: "Les {shown} plus gros sur {total}"
    nextSweep: au prochain balayage
    locked: après la tâche en cours
    unknownAge: date de création inconnue
    hours: "{n} h"
    days: "{n} j"
  warnings:
    title: Jeux de données avec avertissements Elasticsearch
    none: Aucun jeu de données avec avertissements Elasticsearch
    reindex: Réindexer
  legacyIndex:
    title: Jeux de données éditables à réindexer
    none: Aucun jeu de données éditable sur un index antérieur à la version 6.18.0
    help: "{count} jeu(x) de données éditable(s) sur un index construit avant la version 6.18.0 : les écritures ligne à ligne y ont été perdues entre le déploiement de la 6.18.0 et son correctif, une réindexation complète reconstruit l'index à partir des données stockées."
    subtitle: "état {status}, {count} lignes, dernière écriture {date}"
    reindex: Réindexer
  legacyTiles:
    title: Tuiles vectorielles préparées à réindexer
    none: Aucun jeu de données avec des tuiles vectorielles préparées dans l'ancien stockage
    help: "{count} jeu(x) de données avec des tuiles vectorielles préparées à l'indexation, encore dans l'ancien stockage : leurs tuiles fonctionnent mais coûtent plus de deux fois plus cher à lire. Une réindexation complète les stocke de la nouvelle façon ; elle se fait aussi d'elle-même à la prochaine indexation complète du jeu de données."
    subtitle: "état {status}, {count} lignes, dernière mise à jour des données {date}"
    reindex: Réindexer
  geoDensity:
    title: Densité des tuiles vectorielles
    help: "Une tuile vectorielle lit au plus {maxPageSize} éléments. Dès qu'une tuile en compte plus de {sampledFrom}, Data Fair compte aussi ses 8 voisines (9 requêtes Elasticsearch) et l'allège en proportion de la plus dense. Ce sont les tuiles les plus coûteuses, à l'origine des erreurs 429 sur les cartes denses."
    prepared: "Avec la capacité « Tuiles vectorielles préparées » d'une colonne géométrie, les géométries sont découpées en tuiles à l'indexation, jusqu'au zoom 10. Une tuile lit alors ces morceaux, sans compter ses voisines ni transporter les géométries entières, et se remplit jusqu'à {maxPageSize} éléments : pas toujours complète, mais plus remplie et moins coûteuse."
    reading: "Colonnes de zoom : le nombre de tuiles de plus de {maxPageSize} éléments, puis les éléments de la tuile la plus dense."
    tiles: "aucune tuile | {n} tuile | {n} tuiles"
    max: "max {max}"
    reason: Raison
    reasons:
      points:
        label: Points lat/lon
        title: "Pas de colonne géométrie : les tuiles préparées ne peuvent pas être activées"
      z12:
        label: Dense au zoom 12
        title: "Les tuiles préparées s'arrêtent au zoom 10 : les tuiles denses sont au-delà"
    gain: Gain attendu
    gains:
      fuller:
        label: Tuiles plus remplies
        title: "Des tuiles de plus de {maxPageSize} éléments jusqu'au zoom 10 : allégées aujourd'hui, plus remplies une fois préparées, sans compter les voisines"
      lighter:
        label: Géométries allégées
        title: "{heavy} sommets ou plus par géométrie en moyenne : chaque tuile lit et découpe aujourd'hui les géométries entières, quelle que soit la densité"
    scale:
      z6: grande région
      z8: département
      z10: agglomération
      z12: commune
    pending: "{count} jeu(x) de données en attente de leur densité (calculée en arrière-plan)."
    none: Aucun
    dataset: Jeu de données
    lines: Lignes
    zoom: "Zoom {z}"
    vertices: "Sommets (moy. / max)"
    noVertices: Comptés à la prochaine indexation complète du jeu de données
    cellTitle: "{saturated} tuile(s) servie(s) échantillonnée(s), {max} éléments dans la tuile la plus dense"
    candidates:
      title: "Candidats aux tuiles préparées ({count})"
      help: "Colonne géométrie sans tuiles préparées. Pour les préparer : la capacité « Tuiles vectorielles préparées » sur la colonne géométrie, puis une réindexation."
    notPreparable:
      title: "Denses, hors de portée des tuiles préparées ({count})"
      help: "Des tuiles de plus de {maxPageSize} éléments que la préparation n'atteint pas : des points latitude / longitude (pas de colonne géométrie à découper), ou une densité qui ne dépasse la limite qu'au zoom 12."
</i18n>

<script setup lang="ts">
import { mdiRefresh, mdiPlay } from '@mdi/js'
import { formatBytes } from '@data-fair/lib-vue/format/bytes.js'
import { useBreadcrumbs } from '~/composables/layout/use-breadcrumbs'

const { t, locale } = useI18n()
const breadcrumbs = useBreadcrumbs()
breadcrumbs.receive({ breadcrumbs: [{ text: t('title') }] })

type LongTaskBucket = {
  items: any[]
  totalCount: number
  truncated: boolean
}
type GeoDensityRow = {
  id: string
  title: string
  owner: { name: string }
  count?: number
  // absent on a heavy-geometry candidate whose density is not computed yet
  geoDensity?: { maxPageSize: number, zooms: { z: number, maxCount: number, saturatedTiles: number }[], rank: number }
  geoVertices?: { avg: number, max: number }
  hasGeometry: boolean
}
type DiagnoseResponse = {
  cluster: any | null
  nodes: any[]
  longTasks: { search: LongTaskBucket, other: LongTaskBucket }
  unassignedShards: any[]
  indicesSummary: any | null
  orphanIndices: {
    byState: Record<'orphan' | 'pending', Record<'no-alias' | 'dataset-deleted', { count: number, storeBytes: number }>>
    largest: { items: any[], totalCount: number, truncated: boolean }
    lastSweep: any | null
  } | null
  datasetsWithEsWarnings: { count: number, results: any[] }
  restDatasetsWithoutLineBytes: { count: number, results: any[] }
  datasetsWithLegacyPreparedTiles: { count: number, results: any[] }
  geoDensity: {
    candidates: { count: number, results: GeoDensityRow[] }
    notPreparable: { count: number, results: GeoDensityRow[] }
    heavyVertices: number
    pending: number
  }
  errors: Array<{ section: string, message: string }>
}

const { dayjs } = useLocaleDayjs()
const diagnoseFetch = useFetch<DiagnoseResponse>($apiPath + '/admin/elasticsearch/diagnose')
const data = computed(() => diagnoseFetch.data.value)

const lastFetchedAt = ref<Date | null>(null)
watch(() => diagnoseFetch.data.value, v => { if (v) lastFetchedAt.value = new Date() })
const lastFetchedLabel = computed(() => lastFetchedAt.value
  ? t('lastFetched', { time: lastFetchedAt.value.toLocaleTimeString() })
  : '')

const refresh = () => diagnoseFetch.refresh()

// candidates are about the zooms prepared tiles cover (<= 10), the others show zoom 12 too
const densityZooms = (list: 'candidates' | 'notPreparable') => list === 'candidates' ? [6, 8, 10] : [6, 8, 10, 12]
// sections of the page, in its order, for the table of contents (df-toc in the right navigation)
const tocSections = computed(() => [
  { id: 'cluster', title: t('sections.cluster') },
  data.value && { id: 'long-tasks', title: t('longTasks.title') },
  { id: 'indices', title: t('sections.indices') },
  data.value && { id: 'datasets', title: t('sections.datasets') },
  data.value?.geoDensity && { id: 'geo-density', title: t('geoDensity.title') }
].filter(Boolean) as { id: string, title: string }[])
// a tab gets the warning color when its list is not empty
const countTab = (key: string, title: string, count: number | undefined) => count === undefined
  ? null
  : { key, title: `${title} (${count})`, color: count ? 'warning' : undefined }
const longTaskTabs = computed(() => [
  countTab('search', t('sections.tabs.search'), data.value?.longTasks.search.totalCount),
  countTab('other', t('sections.tabs.other'), data.value?.longTasks.other.totalCount)
])
const datasetTabs = computed(() => [
  countTab('warnings', t('sections.tabs.warnings'), data.value?.datasetsWithEsWarnings?.count),
  countTab('legacyIndex', t('sections.tabs.legacyIndex'), data.value?.restDatasetsWithoutLineBytes?.count),
  countTab('legacyTiles', t('sections.tabs.legacyTiles'), data.value?.datasetsWithLegacyPreparedTiles?.count)
])
const zoomOf = (d: GeoDensityRow, z: number) => d.geoDensity?.zooms.find(zoom => zoom.z === z)
const geoMaxPageSize = computed(() => {
  const geo = data.value?.geoDensity
  return (geo?.candidates.results[0] ?? geo?.notPreparable.results[0])?.geoDensity?.maxPageSize ?? 10000
})
// why a candidate gains from prepared tiles (the two criteria of listGeoDensity, api/src/admin/service.ts)
const gainsOf = (d: GeoDensityRow) => {
  const gains: ('fuller' | 'lighter')[] = []
  if ((d.geoDensity?.rank ?? 0) >= 1) gains.push('fuller')
  if ((d.geoVertices?.avg ?? 0) >= (data.value?.geoDensity.heavyVertices ?? Infinity)) gains.push('lighter')
  return gains
}

const reindex = useAsyncAction(async (datasetId: string) => {
  await $fetch(`datasets/${datasetId}/_reindex`, { method: 'POST' })
  diagnoseFetch.refresh()
})

const statusColor = (s: string) => s === 'green' ? 'success' : s === 'yellow' ? 'warning' : 'error'
const watermarkColor = (w: string) => w === 'flood' ? 'error' : 'warning'

const pctOrDash = (v: number | null) => v == null ? '—' : `${Math.round(v)}%`
const numOrDash = (v: number | null) => v == null ? '—' : (Math.round(v * 100) / 100).toString()

const shardCellLabel = (n: any) => {
  if (n.shardCount == null) return '—'
  if (n.maxShardsPerNode == null) return `${n.shardCount}`
  return `${n.shardCount} / ${n.maxShardsPerNode}`
}

const isShardCapNear = (n: any) =>
  n.shardCount != null && n.maxShardsPerNode != null &&
  n.shardCount >= 0.9 * n.maxShardsPerNode

const trippedBreakers = (n: any) => Object.entries(n.breakers ?? {})
  .map(([name, b]: any) => ({ name, tripped: (b as any).tripped }))
  .filter(b => b.tripped > 0)

const clusterKpis = computed(() => {
  const c = data.value?.cluster
  if (!c) return []
  return [
    { label: t('cluster.dataNodes'), value: `${c.numberOfDataNodes} / ${c.numberOfNodes}` },
    { label: t('cluster.activeShards'), value: c.activeShards },
    { label: t('cluster.unassigned'), value: c.unassignedShards },
    { label: t('cluster.relocating'), value: c.relocatingShards },
    { label: t('cluster.initializing'), value: c.initializingShards },
    { label: t('cluster.pendingTasks'), value: `${c.pendingTasks.count} (${t('cluster.pendingTasksAge', { age: c.pendingTasks.maxAgeMs ?? 0 })})` }
  ]
})

// the parent breaker trips when the real heap usage reaches its limit (95% of the heap by default)
const parentBreakerPct = (node: any): number | null => node.parentBreaker?.limitBytes
  ? (node.parentBreaker.estimatedBytes / node.parentBreaker.limitBytes) * 100
  : null

const nodeHeaders = [
  { title: 'name', key: 'name' },
  { title: 'roles', key: 'roles' },
  { title: 'heap', key: 'heapUsedPct' },
  { title: 'parent breaker', key: 'parentBreaker' },
  { title: 'cpu', key: 'cpuPct' },
  { title: 'load 1m', key: 'load1m' },
  { title: 'disk', key: 'disk' },
  { title: 'shards', key: 'shardCount' },
  { title: '', key: 'data-table-expand' }
]

const searchTaskHeaders = [
  { title: t('longTasks.headers.running'), key: 'runningTimeMs' },
  { title: t('longTasks.headers.target'), key: 'primary' },
  { title: t('longTasks.headers.node'), key: 'node' },
  { title: '', key: 'data-table-expand' }
]

const otherTaskHeaders = [
  { title: t('longTasks.headers.category'), key: 'category' },
  { title: t('longTasks.headers.action'), key: 'action' },
  { title: t('longTasks.headers.running'), key: 'runningTimeMs' },
  { title: t('longTasks.headers.target'), key: 'primary' },
  { title: t('longTasks.headers.node'), key: 'node' },
  { title: '', key: 'data-table-expand' }
]

// Items in the "other" bucket carry categories 'write' | 'admin' | 'other'.
// 'search' never appears here — the API splits search tasks into a separate bucket.
const categoryColor = (c: 'write' | 'admin' | 'other'): string | undefined =>
  c === 'write' ? 'warning' : c === 'admin' ? 'info' : undefined

const unassignedShardRows = computed(() =>
  (data.value?.unassignedShards ?? []).map(s => ({
    ...s,
    rowKey: `${s.index}#${s.shard}#${s.primary ? 'p' : 'r'}`
  }))
)

const unassignedHeaders = [
  { title: 'index / dataset', key: 'index' },
  { title: 'shard', key: 'shard' },
  { title: 'role', key: 'primary' },
  { title: 'reason', key: 'reason' },
  { title: '', key: 'data-table-expand' }
]

const HOUR = 60 * 60 * 1000
const reasonKey = (reason: string) => reason === 'no-alias' ? 'noAlias' : 'datasetDeleted'
const formatDelay = (ms: number) => ms < 48 * HOUR
  ? t('orphans.hours', { n: Math.max(1, Math.ceil(ms / HOUR)) })
  : t('orphans.days', { n: Math.floor(ms / (24 * HOUR)) })

const deletionLabel = (item: any) => {
  if (item.state === 'orphan') return t('orphans.nextSweep')
  if (item.locked) return t('orphans.locked')
  if (item.deleteInMs == null) return t('orphans.unknownAge')
  return formatDelay(item.deleteInMs)
}

const orphanVolumeRows = computed(() => {
  const byState = data.value?.orphanIndices?.byState
  if (!byState) return []
  return (['orphan', 'pending'] as const).flatMap(state =>
    (['no-alias', 'dataset-deleted'] as const).map(reason => ({
      key: `${state}-${reason}`,
      state,
      label: `${t('orphans.states.' + state)} — ${t('orphans.reasons.' + reasonKey(reason))}`,
      ...byState[state][reason]
    }))
  )
})

const orphanHeaders = [
  { title: t('orphans.headers.index'), key: 'index' },
  { title: t('orphans.headers.dataset'), key: 'datasetId' },
  { title: t('orphans.headers.reason'), key: 'reason' },
  { title: t('orphans.headers.age'), key: 'ageMs' },
  { title: t('orphans.headers.deletion'), key: 'deleteInMs' },
  { title: t('orphans.headers.size'), key: 'storeBytes' }
]
</script>

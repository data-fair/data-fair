<template>
  <v-toolbar
    v-if="showToolbar"
    color="surface"
    density="compact"
    flat
  >
    <dataset-nb-results
      v-if="can('count')"
      :limit="0"
      :total="total"
      :margin-pct="meta?.totalMarginPct"
      :ignored-words="meta?.ignoredWords"
      class="ml-2"
      style="min-width:80px;max-width:80px;"
    />
    <search-field
      v-if="can('search')"
      v-model="q"
    />
    <dataset-filters
      v-if="can('filters')"
      v-model="filters"
      class="flex-grow-1"
    />
    <v-spacer />
    <template v-if="showPaginationBtns">
      <v-btn
        :disabled="!canPrevPage"
        :icon="mdiChevronLeft"
        size="small"
        variant="text"
        @click="paginationPage--"
      />
      <v-btn
        :disabled="!canNextPage || fetchResults.loading.value"
        :icon="mdiChevronRight"
        size="small"
        variant="text"
        @click="nextPage"
      />
    </template>

    <!-- Agent helpers -->
    <df-agent-chat-action
      v-if="edit && showAgentActions"
      :visible-prompt="t('helpEditDataPrompt')"
      :hidden-context="dataEntryContext"
      :btn-props="{ class: 'mx-1' }"
      :title="t('helpEditDataPrompt')"
      action-id="help-edit-data"
    />
    <df-agent-chat-action
      v-if="showAgentActions"
      :visible-prompt="t('helpFilterPrompt')"
      :hidden-context="filterHelpContext"
      :btn-props="{ class: 'mx-1' }"
      :title="t('helpFilterPrompt')"
      action-id="help-filter-table"
    />
    <df-agent-chat-action
      v-if="showAgentActions"
      :visible-prompt="t('checkDataQualityPrompt')"
      :hidden-context="dataQualityContext"
      :btn-props="{ class: 'mx-1' }"
      :title="t('checkDataQualityPrompt')"
      action-id="check-data-quality"
    />
    <v-btn-group
      v-if="showBtnGroup"
      class="mx-2 flex-shrink-0"
      density="compact"
      variant="outlined"
      divided
    >
      <dataset-table-select-display
        v-if="can('display') && vuetifyDisplay.mdAndUp.value"
        v-model="displayMode"
        :edit="edit"
      />
      <dataset-select-cols
        v-if="can('select-cols')"
        v-model="cols"
        :title-overrides="colTitles"
      />
      <dataset-download-results-menu
        v-if="can('download') && baseFetchUrl && total !== undefined"
        :base-url="baseFetchUrl"
        :selected-cols="cols"
        :total="total"
      />
      <v-btn
        v-if="fullscreenTo && can('fullscreen')"
        :title="t('fullscreen')"
        :icon="mdiOpenInNew"
        :to="fullscreenTo"
        color="primary"
        size="large"
      />
    </v-btn-group>
  </v-toolbar>
  <v-sheet
    class="pa-0"
    style="position:relative;"
  >
    <!-- v-table has no loading prop -->
    <v-progress-linear
      v-if="fetchResults.loading.value && displayMode !== 'list'"
      height="2"
      style="z-index:3;"
      absolute
      indeterminate
    />
    <v-table
      v-if="displayMode === 'table' || displayMode === 'table-dense'"
      ref="tableRoot"
      :height="pagination ? undefined : height - (showToolbar ? 48 : 0)"
      :fixed-header="!pagination"
      class="dataset-table"
      @keydown="onTableKeydown"
      @focusin="onTableFocusin"
      @focusout="onTableFocusout"
    >
      <caption class="d-sr-only">
        {{ tableLabel }}. {{ t('keyboardHint') }}
      </caption>
      <thead ref="thead">
        <tr>
          <template
            v-for="(header, i) of headers"
            :key="header.key"
          >
            <th
              :data-row="0"
              :data-col="i"
              :tabindex="isTabbableCell(0, i) ? 0 : -1"
              :aria-sort="header.key === sort?.key ? (sort.direction === 1 ? 'ascending' : 'descending') : undefined"
              :title="header.title"
              :class="{
                'sticky': header.sticky,
                'bg-surface': header.sticky,
                'border-e-thin': header.sticky,
                'pr-2': header.sticky,
                'pl-2': displayMode === 'table-dense',
                'selectable-header': headerKeys || !!header.synthetic
              }"
              :style="{
                'min-width': (header.property || header.synthetic) ? (colsWidths[i] ?? minColWidth) + 'px' : '',
                cursor: header.property && showHeaderMenu(header) ? 'pointer' : 'default',
              }"
              scope="col"
              class="text-left"
              @mouseenter="hoveredHeader = showHeaderMenu(header) ? header : undefined"
              @mouseleave="hoveredHeader = undefined"
            >
              <div
                v-if="header.synthetic"
                class="pr-2 header-wrapper"
              >
                <span class="two-lines">{{ header.title }}</span>
              </div>
              <div
                v-else-if="header.key === '_actions'"
                class="header-wrapper"
              >
                <span class="d-sr-only">{{ t('emptyHeaders._actions') }}</span>
                <async-dataset-table-header-actions
                  v-if="!selectable"
                  :dense="displayMode === 'table-dense'"
                  :results="results"
                  :selected-cols="selectedCols"
                />
              </div>
              <button
                v-else-if="header.property && showHeaderMenu(header)"
                :id="`${instanceId}-header-button-${header.cssKey ?? header.key}`"
                type="button"
                tabindex="-1"
                class="pr-2 header-wrapper dataset-table-th-button"
              >
                <span class="two-lines">{{ header.title }}</span>
                <v-icon
                  v-if="hoveredHeader?.key === header.key || header.key === sort?.key"
                  :color="header.key === sort?.key ? 'primary' : 'default'"
                  :icon="header.key === sort?.key ? (sort.direction === 1 ? mdiSortAscending : mdiSortDescending) : mdiMenuDown"
                  class="action-icon"
                />
              </button>
              <div
                v-else
                class="pr-2 header-wrapper"
              >
                <span
                  v-if="header.title"
                  class="two-lines"
                >{{ header.title }}</span>
                <!-- a header cell is never empty for a screen reader (RGAA 5.6) -->
                <span
                  v-else
                  class="d-sr-only"
                >{{ t('emptyHeaders.' + header.key) }}</span>
              </div>
            </th>
            <dataset-table-header-menu
              v-if="header.property && showHeaderMenu(header)"
              :activator="`#${instanceId}-header-button-${header.cssKey ?? header.key}`"
              :filter-height="height - 20"
              :filters="filters"
              :no-filter="!can('filters')"
              :no-sort="!can('sort')"
              :no-cols="!can('select-cols')"
              :fixed="fixed === header.key"
              :header="header as TableHeaderWithProperty"
              :no-fix="!canFixCols"
              :time-zone-label="dateTimeColumnZone(header)"
              :sort="header.key === sort?.key ? sort.direction : undefined"
              @filter="addFilter"
              @hide="hideHeader(header, i)"
              @fix-col="onFixCol(header.key)"
              @update:sort="direction => {sort = direction ? {direction, key: header.key} : undefined}"
            />
          </template>
        </tr>
        <tr v-if="fetchResults.loading.value">
          <td
            :colspan="headers?.length"
            class="pa-0"
            style="position: relative"
          >
            <v-progress-linear
              color="primary"
              height="3"
              style="width: 100%; position: absolute; top: 0;"
              indeterminate
            />
          </td>
        </tr>
      </thead>
      <!-- Infinite scroll mode -->
      <tbody v-if="!pagination">
        <v-virtual-scroll
          ref="virtualScroll"
          :item-height="lineHeight"
          :items="results"
          renderless
        >
          <template #default="{ item, index }">
            <tr v-intersect="(isIntersecting: boolean) => isIntersecting && onScrollItem(index)">
              <dataset-table-cell
                v-for="(header, j) of headers"
                :key="header.key"
                v-model:selected-results="selectedResults"
                :data-row="index + 1"
                :data-col="j"
                :tabindex="isTabbableCell(index + 1, j) ? 0 : -1"
                :dense="displayMode === 'table-dense'"
                :filter="header.property && findEqFilter(filters, header.property, item)"
                :filters="filters"
                :header="header"
                :hovered="can('cells') && hovered && hovered[0] === item && (hovered[1] === item.values[header.key] || (Array.isArray(item.values[header.key]) && hovered[1] && (item.values[header.key] as ExtendedResultValue[]).includes(hovered[1]))) ? hovered[1] : undefined"
                :line-height="lineHeight"
                :no-interaction="!can('cells')"
                :no-filter="!can('filters')"
                :result="item"
                :selectable="selectable"
                :selected="selectedItem === item._id"
                @hoverstart="hoverStart"
                @hoverstop="hoverStop"
                @show-map-preview="selectMapPreview(item._id)"
                @show-detail-dialog="showDetailDialog = {result: item, property: header.property}"
                @filter="f => can('cells') && addFilter(f)"
                @remove-filter="f => can('cells') && removeFilter(f)"
                @edit="showEditDialog = item"
                @delete="showDeleteDialog = item"
                @select="selectedItem = selectedItem === item._id ? '' : item._id"
              />
            </tr>
          </template>
        </v-virtual-scroll>
      </tbody>
      <!-- Pagination mode -->
      <tbody v-else>
        <tr
          v-for="(item, index) in paginatedResults"
          :key="item._id"
        >
          <dataset-table-cell
            v-for="(header, j) of headers"
            :key="header.key"
            v-model:selected-results="selectedResults"
            :data-row="index + 1"
            :data-col="j"
            :tabindex="isTabbableCell(index + 1, j) ? 0 : -1"
            :dense="displayMode === 'table-dense'"
            :filter="header.property && findEqFilter(filters, header.property, item)"
            :filters="filters"
            :header="header"
            :hovered="can('cells') && hovered && hovered[0] === item && (hovered[1] === item.values[header.key] || (Array.isArray(item.values[header.key]) && hovered[1] && (item.values[header.key] as ExtendedResultValue[]).includes(hovered[1]))) ? hovered[1] : undefined"
            :line-height="lineHeight"
            :no-interaction="!can('cells')"
            :no-filter="!can('filters')"
            :result="item"
            :selectable="selectable"
            :selected="selectedItem === item._id"
            @hoverstart="hoverStart"
            @hoverstop="hoverStop"
            @show-map-preview="selectMapPreview(item._id)"
            @show-detail-dialog="showDetailDialog = {result: item, property: header.property}"
            @filter="f => can('cells') && addFilter(f)"
            @remove-filter="f => can('cells') && removeFilter(f)"
            @edit="showEditDialog = item"
            @delete="showDeleteDialog = item"
            @select="selectedItem = selectedItem === item._id ? '' : item._id"
          />
        </tr>
      </tbody>
      <df-scroll-to-top selector=".v-table__wrapper" />
    </v-table>

    <!-- card mode -->
    <div
      v-if="displayMode === 'list' && headers"
      ref="cardsList"
      :style="`height: ${height - (showToolbar ? 48 : 0)}px; overflow-y: auto;overflow-x: hidden;`"
      class="dataset-table-list-wrapper"
      @keydown="onCardsKeydown"
      @focusin="onCardsFocusin"
      @focusout="onCardsFocusout"
    >
      <div style="height:2px;width:100%;">
        <v-progress-linear
          v-if="fetchResults.loading.value"
          height="2"
          style="margin:0;"
          indeterminate
        />
      </div>

      <v-row
        class="ma-0"
        density="compact"
      >
        <v-col
          v-for="(result, index) in (pagination ? paginatedResults : results)"
          :key="result._id"
          cols="12"
          sm="6"
          md="4"
          lg="3"
          xl="2"
        >
          <dataset-table-card
            v-model:sort="sort"
            :filter-height="height - 20"
            :filters="filters"
            :headers="headersWithProperty"
            :hovered="hovered && hovered[0] === result ? hovered[1] : undefined"
            :no-interaction="!can('cells')"
            :no-filter="!can('filters')"
            :no-sort="!can('sort')"
            :no-cols="!can('select-cols')"
            :result="result"
            :index="index"
            :tabbable-field="tabbableCardField.card === index ? tabbableCardField.field : -1"
            :selected-fields="selectedCols"
            :truncate="truncate"
            :selectable="selectable"
            :selected="selectedItem === result._id"
            :map-preview="!!headers.some(h => h.key === '_map_preview')"
            @select="selectedItem = selectedItem === result._id ? '' : result._id"
            @show-map-preview="selectMapPreview(result._id)"
            @filter="addFilter"
            @hide="header => hideHeader(header)"
            @hoverstart="hoverStart"
            @hoverstop="hoverStop"
            @show-detail-dialog="header => showDetailDialog = {result, property: header.property}"
          />
        </v-col>
      </v-row>

      <!-- list mode show more (infinite scroll only) -->
      <v-row
        v-if="results.length && !pagination"
        v-intersect="(isIntersecting: boolean) => isIntersecting && !fetchResults.loading.value && fetchResults.execute()"
        class="my-0 align-center"
      >
        &nbsp;
      </v-row>
      <df-scroll-to-top selector=".dataset-table-list-wrapper" />
    </div>
  </v-sheet>

  <v-dialog
    :model-value="!!showMapPreview"
    :scrim="false"
    max-width="800"
    @update:model-value="closeMapPreview"
  >
    <v-card v-if="showMapPreview">
      <v-btn
        :icon="mdiClose"
        style="position:absolute;top:4px;right:4px;z-index:1000;"
        color="primary"
        variant="flat"
        size="small"
        @click="showMapPreview = undefined"
      />
      <async-dataset-map
        :height="mapHeight"
        :no-interaction="true"
        :search="false"
        :selected-item="showMapPreview"
        navigation-position="top-left"
      />
    </v-card>
  </v-dialog>

  <dataset-table-detail-dialog
    v-if="showDetailDialog && showDetailDialog.property"
    :extended-result="showDetailDialog.result"
    :model-value="!!showDetailDialog"
    :property="showDetailDialog.property"
    @update:model-value="showDetailDialog = undefined"
  />

  <v-dialog
    v-if="edit"
    :model-value="!!showDeleteDialog"
    max-width="500"
    persistent
  >
    <v-card :title="t('deleteLine')">
      <v-card-text>
        <v-alert type="warning">
          {{ t('deleteLineWarning') }}
        </v-alert>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn
          @click="showDeleteDialog = undefined"
        >
          {{ t('cancel') }}
        </v-btn>
        <v-btn
          :loading="deleteLine.loading.value"
          color="warning"
          variant="flat"
          @click="deleteLine.execute()"
        >
          {{ t('delete') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>

  <v-dialog
    v-if="edit"
    :model-value="!!showEditDialog"
    max-width="800"
    persistent
  >
    <v-card
      :loading="!editedLine"
      :title="t('editLine')"
    >
      <v-form
        ref="editLineForm"
        v-model="editLineValid"
        @keydown.enter="onEnterSubmit"
      >
        <v-card-text>
          <async-dataset-edit-line-form
            v-if="editedLine"
            v-model="editedLine"
            :extension="true"
            :loading="editLine.loading.value"
            :ro-primary-key="true"
            :owner="!ownLines"
            :data-title="t('editLine')"
            prefix-name="editLine_"
            @on-file-upload="(f: File) => {file = f}"
          />
        </v-card-text>
      </v-form>
      <v-card-actions>
        <v-spacer />
        <v-btn
          @click="showEditDialog = undefined"
        >
          {{ t('cancel') }}
        </v-btn>
        <v-btn
          :loading="editLine.loading.value"
          color="primary"
          variant="flat"
          @click="editLine.execute()"
        >
          {{ t('save') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<i18n lang="yaml">
  en:
    cancel: Cancel
    delete: Delete
    save: Save
    editLine: Edit a line
    helpFilterPrompt: Help me filter this data
    checkDataQualityPrompt: Check data quality
    deleteLine: Delete a line
    deleteLineWarning: Warning, the data from this line will be lost permanently
    helpEditDataPrompt: Help me enter data
    fullscreen: Show fullscreen
    tableCaption: "Data table: {title}"
    tableCaptionFallback: Data table
    keyboardHint: Use the arrow keys to move between cells and Enter to use the actions of a cell.
    colTitles:
      _updatedBy: Updated by
      _owner: Line owner
    emptyHeaders:
      _actions: Actions
      _map_preview: Map
      _thumbnail: Image
  fr:
    cancel: Annuler
    delete: Supprimer
    save: Enregistrer
    editLine: Éditer une ligne
    deleteLine: Supprimer une ligne
    deleteLineWarning: Attention, la donnée de cette ligne sera perdue définitivement.
    helpFilterPrompt: Aide-moi à filtrer ces données
    checkDataQualityPrompt: Vérifier la qualité de ces données
    helpEditDataPrompt: Aide-moi à saisir des données
    fullscreen: Afficher en plein écran
    tableCaption: "Tableau de données : {title}"
    tableCaptionFallback: Tableau de données
    keyboardHint: Utilisez les flèches pour passer d'une cellule à l'autre et Entrée pour utiliser les actions d'une cellule.
    colTitles:
      _updatedBy: Mis à jour par
      _owner: Propriétaire de ligne
    emptyHeaders:
      _actions: Actions
      _map_preview: Carte
      _thumbnail: Image
</i18n>

<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import type { VVirtualScroll, VForm } from 'vuetify/components'
import type { TableHeaderWithProperty } from './use-headers'
import type { DatasetLine, SchemaProperty } from '#api/types'
import { mdiSortDescending, mdiSortAscending, mdiMenuDown, mdiClose, mdiChevronLeft, mdiChevronRight, mdiOpenInNew } from '@mdi/js'
import useLines, { type ExtendedResultValue, type ExtendedResult } from '../../../composables/dataset/lines'
import { dateTimeZoneLabel } from '../../../composables/dataset/format-date-logic'
import { addLineDialogPrecondition, hasLineFormTools, lineDialogOpenedResult, describeLine } from '../../../composables/dataset/agent-edit-line-logic'
import { agentToolError } from '~/composables/agent/utils'
import { untilReady } from '../../../composables/dataset/agent-creation-tools-logic'
import { useAgentState } from '@data-fair/lib-vue-agents'
import { buildLineDialogState } from '~/composables/agent/host-state'
import { nextPosition, nextCardPosition, type CellPosition, type CardPosition, type GridBounds } from './table-keyboard'
import useHeaders, { isVisibleCol, type TableHeader, type SyntheticColumn, type TableSort } from './use-headers'
import { provideDatasetEdition } from './use-dataset-edition'
import { useDisplay } from 'vuetify'
import { useFilters, findEqFilter } from '../../../composables/dataset/filters'
import { allInteractions, type Interaction } from '../../../composables/dataset/interactions'
import { useShowAgentChat } from '~/composables/agent/use-show-chat'
import { DfAgentChatAction } from '@data-fair/lib-vuetify-agents'
import { useAgentTool } from '@data-fair/lib-vue-agents'

const asyncDatasetMap = defineAsyncComponent(() => import('~/components/dataset/map/dataset-map.vue'))
const asyncDatasetTableHeaderActions = defineAsyncComponent(() => import('~/components/dataset/table/dataset-table-header-actions.vue'))
const asyncDatasetEditLineForm = defineAsyncComponent(() => import('~/components/dataset/form/dataset-edit-line-form.vue'))

const { height, noInteraction, interactions, edit, ownLines, selectable, pagination, searchOnly, syntheticColumns, headerKeys, fullscreenTo } = defineProps({
  height: { type: Number, default: 800 },
  // legacy all-or-nothing switch, kept for the callers that do not need per-element control
  noInteraction: { type: Boolean, default: false },
  // explicit list of active interactive elements, takes precedence over noInteraction/searchOnly
  interactions: { type: Array as () => Interaction[], default: undefined },
  edit: { type: Boolean, default: false },
  // own-lines mode: list and edit only the active account's own lines, through the own/{owner}/* routes.
  // Opt-in like edit; meant for crowd-sourcing embeds where the user holds only manageOwnLines.
  ownLines: { type: Boolean, default: false },
  selectable: { type: Boolean, default: false },
  pagination: { type: Boolean, default: false },
  searchOnly: { type: Boolean, default: false },
  syntheticColumns: { type: Array as () => SyntheticColumn[], default: () => [] },
  headerKeys: { type: Boolean, default: false },
  fullscreenTo: { type: Object as () => RouteLocationRaw, default: undefined },
})

const activeInteractions = computed<Interaction[]>(() => {
  if (interactions) return interactions
  if (!noInteraction) return [...allInteractions]
  return searchOnly ? ['count', 'search'] : []
})
const can = (interaction: Interaction) => activeInteractions.value.includes(interaction)
const showAgentChat = useShowAgentChat()
// an active element is not enough for the toolbar to be worth its 48px: an embed has no fullscreen
// target and no agent chat, so those two would otherwise reserve an empty bar
const showAgentActions = computed(() => can('agent') && showAgentChat.value)
// fixing a column to the left is impossible when the first column is already sticky for the
// row actions or the selection checkboxes
const canFixCols = computed(() => can('fix-cols') && !selectable && !edit)
const showBtnGroup = computed(() => (can('display') && vuetifyDisplay.mdAndUp.value) || can('select-cols') || can('download') || (can('fullscreen') && !!fullscreenTo))
// no pagination buttons without any interaction, nor when every line fits on the single page
const showPaginationBtns = computed(() => pagination && activeInteractions.value.length > 0 && (total.value === undefined || canPrevPage.value || canNextPage.value))
const showToolbar = computed(() => can('count') || can('search') || can('filters') || showPaginationBtns.value || showAgentActions.value || showBtnGroup.value)
// same per column: sorting only shows up on a sortable column
const showHeaderMenu = (header: TableHeader) => (can('sort') && header.sortable) || can('filters') || can('select-cols') || canFixCols.value

const displayMode = defineModel<string>('display', { default: 'table' })
const cols = defineModel<string[]>('cols', { default: () => [] })
const sortStr = defineModel<string>('sort')
const fixed = defineModel<string>('fixed')
const q = defineModel<string>('q', { default: '' })
const selectedItem = defineModel<string>('selectedItem', { default: '' })

const { t } = useI18n()
const onFixCol = (key: string) => {
  if (fixed.value === key) fixed.value = undefined
  else fixed.value = key
}

const lineHeight = computed(() => displayMode.value === 'table-dense' ? 28 : 40)
// Vuetify's --v-table-header-height, dense mode included
const theadHeight = 56
const pageSize = computed(() => {
  if (pagination) {
    // In pagination mode, fit exactly in visible area to avoid scrollbar
    // the toolbar is reserved whenever it may hold the pagination buttons, as they depend on this page size
    const availableHeight = height - (activeInteractions.value.length ? 48 : 0) - theadHeight
    return Math.max(5, Math.floor(availableHeight / lineHeight.value))
  }
  return Math.ceil(((height / lineHeight.value) + 4) / 20) * 20
})

const sort = computed<TableSort | undefined>({
  get (): TableSort | undefined {
    if (!sortStr.value) return undefined
    if (sortStr.value.startsWith('-')) return { direction: -1, key: sortStr.value.slice(1) }
    return { direction: 1, key: sortStr.value }
  },
  set (v) {
    if (!v) sortStr.value = undefined
    else sortStr.value = (v.direction === -1 ? '-' : '') + v.key
  }
})

const vuetifyDisplay = useDisplay()
const session = useSession()

const { dataset, id: datasetId, imageField } = useDatasetStore()
// const charsWidths = ref<Record<string, number> | null>(null)

// Scope per-table DOM IDs so two coexisting tables (e.g. back-office + preview
// drawer) don't collide on the header button selectors used as v-menu activators.
const instanceId = useId()

const tableLabel = computed(() => dataset.value?.title
  ? t('tableCaption', { title: dataset.value.title })
  : t('tableCaptionFallback'))

// in own-lines mode every read/write targets the own/{owner} routes, whose owner is the full active
// account (department included), exactly as the own-lines embed form builds it
const linesOwner = computed(() => {
  if (!ownLines) return undefined
  const account = session.account.value
  if (!account) return undefined
  return `${account.type}:${account.id}` + (account.department ? `:${account.department}` : '')
})

const allCols = computed(() => dataset.value?.schema?.filter(isVisibleCol).map(p => p.key) ?? [])
const selectedCols = computed(() => cols.value.length ? cols.value : allCols.value)

const hideHeader = async (header: TableHeader, col?: number) => {
  // from its menu, the focus goes with the column: give it to the header taking its place
  const fromMenu = !!document.activeElement?.closest('.v-overlay')
  let newCols = cols.value
  if (!cols.value.length) {
    newCols = [...allCols.value]
  }
  cols.value = newCols.filter(col => col !== header.key)
  if (!fromMenu || col === undefined) return
  await nextTick()
  focusCell({ row: 0, col: Math.min(col, (headers.value?.length ?? 1) - 1) })
}

// Agent contexts
const dataEntryContext = computed(() => {
  const d = dataset.value
  if (!d) return ''
  const lines = [
    `The user is on the data editing page for REST dataset "${d.title}" (id: ${d.id}).`,
    'You can help them add or edit data lines.',
    'To add a new line: use the open_add_line_dialog tool, then fill the form fields with the editLine_ form tools it makes available, following the edit-line-form skill.',
    'To edit an existing line: first find its _id — search_data returns one per row when `_id` is included in its `select`, so ask for it in the same lookup as the values — then use open_edit_line_dialog with that _id and modify the form with the editLine_ form tools it makes available.',
    'IMPORTANT: Do NOT submit the form. The user will click Save manually.',
    'Start by asking the user what they want to do.'
  ]
  if (d.schema?.length) {
    lines.push(`Dataset columns: ${d.schema.filter((f: any) => !f['x-calculated']).map((f: any) => `${f.key} (${f.title || f.key}, ${f.type})`).join(', ')}`)
  }
  return lines.join(' ')
})

const { filters, addFilter, removeFilter, queryParams: filtersQueryParams } = useFilters(dataset, { excludeKeys: selectable ? ['_id_eq'] : [] })
const filterHelpContext = computed(() => {
  const d = dataset.value
  if (!d) return ''
  const activeFilters = filters.value.map(f => `${f.property.title || f.property.key} ${f.operator} ${f.formattedValue || f.value}`).join(', ')
  const columns = d.schema?.filter((f: any) => !['_i', '_id', '_rand'].includes(f.key)).map((f: any) => `${f.key} (${f.title || f.key}, ${f.type})`).join(', ')
  return `The user is viewing the table page of dataset "${d.title}" (id: ${d.id}).${activeFilters ? ` Active filters: ${activeFilters}.` : ' No filters are currently applied.'} Ask the user what data they want to see or filter before querying, following the query-dataset-data skill.${columns ? ` Its known columns, so you can query directly without fetching the schema: ${columns}.` : ''} After exploring, use the navigate tool to apply filters to this table page: pass the "Filter query:" line the query tool printed, verbatim, as the query parameter of the navigate tool, adding cols=col1,col2,col3 from the relevant column keys to choose the visible columns.`
})

const dataQualityContext = computed(() => {
  const d = dataset.value
  if (!d) return ''
  return `The user is viewing the table page of dataset "${d.title}" (id: ${d.id}). They clicked the "Check data quality" button. Before checking, ask the user if they want a full quality analysis or if they want to focus on specific aspects (completeness, duplicates, outliers, or format issues). Once the user confirms, run the check following the check-data-quality skill.`
})

const conceptFilters = useConceptFilters(useReactiveSearchParams())
const extraParams = computed(() => ({
  ...filtersQueryParams.value,
  ...conceptFilters,
  ...(imageField.value ? { thumbnail: '40x40' } : {})
}))
const indexedAt = ref<string>()
const { baseFetchUrl, total, meta, next, results, fetchResults, truncate } = useLines(displayMode, pageSize, selectedCols, q, sortStr, extraParams, indexedAt, linesOwner)

// caption under a date-time column header stating the timezone its values are displayed in
// (the offset comes from a real cell so it is DST-correct); empty when values are shown in the
// viewer's own timezone (UTC-stored / offset-less) — the per-cell tooltip covers that case
const dateTimeColumnZone = (header: TableHeader): string | undefined => {
  if (header.property?.format !== 'date-time') return undefined
  // timeZone is part of the runtime schema but absent from the generated SchemaProperty type
  const fieldTimeZone = (header.property as { timeZone?: string | null }).timeZone
  const sample = results.value.find(r => r.raw?.[header.key] != null)?.raw[header.key]
  const label = dateTimeZoneLabel(sample, { timeZone: fieldTimeZone })
  if (label) return label
  if (sample === undefined && fieldTimeZone) return fieldTimeZone
  return undefined
}

// Pagination mode: slice results into pages, fetch more via next when needed
const paginationPage = ref(0)
const paginatedResults = computed(() => results.value.slice(paginationPage.value * pageSize.value, (paginationPage.value + 1) * pageSize.value))
const canPrevPage = computed(() => paginationPage.value > 0)
const canNextPage = computed(() => (paginationPage.value + 1) * pageSize.value < results.value.length || !!next.value)
const nextPage = async () => {
  const end = (paginationPage.value + 1) * pageSize.value
  if (end >= results.value.length && next.value) {
    await fetchResults.execute()
  }
  paginationPage.value++
}
// the API titles these columns from the data's point of view ("Utilisateur de mise à jour"), which is
// verbose and imprecise as a table header ; relabel them for display rather than in the schema
const colTitles = computed(() => Object.fromEntries(['_updatedBy', '_owner'].map(key => [key, t(`colTitles.${key}`)])))
const { headers, headersWithProperty } = useHeaders(selectedCols, !can('cells'), edit, selectable, fixed, () => syntheticColumns, () => headerKeys, colTitles, ownLines)
const { selectedResults, saveLine, removeLine, addLineTrigger, lineDialog } = provideDatasetEdition(baseFetchUrl, indexedAt, linesOwner)

if (edit) {
  // The pair the creation wizard and the schema form already have: what is true
  // now, and — from saveLine — the transition that ends a declared wait. Inside the
  // `edit` gate with the tools, because a read-only table has no dialog to report.
  useAgentState('line-dialog', () => buildLineDialogState({
    mode: lineDialog.value?.mode ?? null,
    valid: !!lineDialog.value?.valid
  }))

  // The openers return only once the dialog's form tools are registered: the chat
  // offers a tool registered while a host tool runs on its very next step, so the
  // model can fill the form straight away (see lineDialogOpenedResult). Registration
  // waits on the form's schema and layout, hence the bounded poll.
  const untilLineFormRegistered = () => untilReady(() => hasLineFormTools((navigator as any).modelContext?.listTools?.()), 5000)

  useAgentTool({
    name: 'open_add_line_dialog',
    description: 'Open the "Add a new line" dialog on the data editing page. After opening, fill the form fields with the editLine_ form tools and their edit-line-form skill (they become available once the dialog opens). The user will click Save manually.',
    annotations: { title: 'Ouvrir le dialogue d\'ajout de ligne', readOnlyHint: false },
    inputSchema: {
      type: 'object' as const,
      properties: {}
    },
    execute: async () => {
      // A dataset with nothing to fill gets the reason, not an open dialog and an
      // invitation to fill an empty form (see agent-edit-line-logic.ts).
      const refusal = addLineDialogPrecondition(dataset.value?.schema)
      if (refusal) return refusal
      addLineTrigger.value = true
      return lineDialogOpenedResult('add', await untilLineFormRegistered())
    }
  })

  useAgentTool({
    name: 'open_edit_line_dialog',
    description: 'Open the "Edit line" dialog for a specific data row. Provide the line _id. After opening, modify the form fields with the editLine_ form tools and their edit-line-form skill (they become available once the dialog opens). The user will click Save manually.',
    annotations: { title: 'Ouvrir le dialogue d\'édition de ligne', readOnlyHint: false },
    inputSchema: {
      type: 'object' as const,
      properties: {
        lineId: { type: 'string' as const, description: 'The _id of the line to edit. search_data returns it when `_id` is one of the keys in its `select` parameter.' }
      },
      required: ['lineId'] as const
    },
    execute: async (params: { lineId: string }) => {
      // Fetched here, not only by the dialog's watcher, so an unknown _id is refused
      // instead of reading as a form that is still loading.
      let line: DatasetLine
      try {
        line = await $fetch(`datasets/${datasetId}/lines/${encodeURIComponent(params.lineId)}`)
      } catch (err: any) {
        return agentToolError('open_edit_line_dialog', `no line with _id "${params.lineId}" could be read (${err?.statusCode ?? err?.status ?? err?.message}). search_data returns each row's _id when \`_id\` is in its \`select\`.`)
      }
      showEditDialog.value = { _id: params.lineId } as ExtendedResult
      // The form may still be registered for a line opened before, so wait for this one.
      const ready = await untilReady(() => loadedLineId.value === params.lineId && hasLineFormTools((navigator as any).modelContext?.listTools?.()), 5000)
      return lineDialogOpenedResult('edit', ready, describeLine(dataset.value?.schema, line))
    }
  })
}

const virtualScroll = ref<VVirtualScroll>()
const colsWidths = ref<number[]>([])
const thead = ref<HTMLElement>()
const tableRoot = ref<{ $el?: HTMLElement } | null>(null)

const minColWidth = computed(() => {
  return displayMode.value === 'table-dense' ? 80 : 120
})
const incColsWidth = async () => {
  thead.value?.querySelectorAll('th').forEach((h, i) => {
    colsWidths.value[i] = Math.max(colsWidths.value[i] ?? minColWidth.value, Math.round(h.clientWidth))
  })
}
watch(displayMode, () => { colsWidths.value = [] })
watch(selectedCols, () => { colsWidths.value = [] })

watch(baseFetchUrl, () => {
  if (!baseFetchUrl.value) return
  // colsWidths.value = []
  paginationPage.value = 0
  virtualScroll.value?.scrollToIndex(0)
})
const onScrollItem = async (index: number) => {
  // ignore scroll on deprecated items that will soon be replaced
  if (fetchResults.loading.value) return
  incColsWidth()
  if (index === results.value.length - 1) {
    // scrolled until the current end of the table
    if (!fetchResults.loading.value) fetchResults.execute()
  }
}

const hovered = ref<[ExtendedResult, ExtendedResultValue]>()
let _hoverTimeout: ReturnType<typeof setTimeout> | undefined
const hoverStart = (result: ExtendedResult, value: ExtendedResultValue, immediate = false) => {
  if (!can('cells')) return
  if (_hoverTimeout) clearTimeout(_hoverTimeout)
  if (immediate) hovered.value = [result, value]
  else _hoverTimeout = setTimeout(() => { hovered.value = [result, value] }, 60)
}

const hoverStop = () => {
  if (!can('cells')) return
  if (_hoverTimeout) {
    clearTimeout(_hoverTimeout)
    _hoverTimeout = undefined
  }
  hovered.value = undefined
}

const hoveredHeader = ref<TableHeader>()

// Keyboard navigation between cells (RGAA 7.3): the table is a single Tab stop (roving
// tabindex), arrows move between cells, Enter/F2 reaches a cell's controls (Tab cycles
// them, Escape comes back). Row 0 is the header row; in pagination mode rows are local
// to the page.
const activeCell = ref<CellPosition>({ row: 1, col: 0 })
const rowResults = computed(() => pagination ? paginatedResults.value : results.value)
// new results (a filter added or removed from a cell) replace the hovered line object while
// the focus or the pointer stays on the same cell, which then loses its buttons: show them
// again, for the focused cell first
watch(rowResults, async () => {
  await nextTick()
  const root = tableRoot.value?.$el as HTMLElement | undefined
  if (!root) return
  const active = document.activeElement as HTMLElement | null
  if (active && active !== root && root.contains(active) && active.closest('[data-row]')) {
    active.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    active.dispatchEvent(new FocusEvent('focus'))
    return
  }
  root.querySelector('tbody td:hover')?.dispatchEvent(new MouseEvent('mouseenter'))
})
const gridBounds = computed<GridBounds>(() => ({
  rows: rowResults.value.length + 1,
  cols: headers.value?.length ?? 0,
  pageRows: Math.max(1, Math.floor((height - (showToolbar.value ? 48 : 0) - theadHeight) / lineHeight.value))
}))
// the tab stop stays on an existing cell when the results shrink (search, sort)
const tabbableCell = computed(() => ({
  row: Math.max(0, Math.min(activeCell.value.row, gridBounds.value.rows - 1)),
  col: Math.max(0, Math.min(activeCell.value.col, gridBounds.value.cols - 1))
}))
const isTabbableCell = (row: number, col: number) => tabbableCell.value.row === row && tabbableCell.value.col === col

const cellPosition = (cell: HTMLElement): CellPosition => ({ row: Number(cell.dataset.row), col: Number(cell.dataset.col) })
const cellControls = (cell: HTMLElement) => [...cell.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input, [tabindex]:not(.dataset-table-chips)')]
  .filter(el => el !== cell && el.getClientRects().length > 0)

const focusCell = async (pos: CellPosition) => {
  activeCell.value = pos
  const root = tableRoot.value?.$el as HTMLElement | undefined
  if (!root) return
  const selector = `[data-row="${pos.row}"][data-col="${pos.col}"]`
  let cell = root.querySelector<HTMLElement>(selector)
  if (!cell && !pagination && pos.row > 0) {
    // the row is outside the rendered range of the virtual scroll
    virtualScroll.value?.scrollToIndex(pos.row - 1)
    for (let i = 0; i < 10 && !cell; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      cell = root.querySelector<HTMLElement>(selector)
    }
  }
  if (!cell) return
  cell.focus()
  // focus() does not account for the sticky header: bring a cell hidden under it back
  // into view (a scroll-padding on the wrapper did it, but disturbed wheel scrolling)
  if (pos.row > 0) {
    const headBottom = thead.value?.getBoundingClientRect().bottom
    const wrapper = root.querySelector<HTMLElement>('.v-table__wrapper')
    const top = cell.getBoundingClientRect().top
    if (wrapper && headBottom !== undefined && top < headBottom) wrapper.scrollTop -= headBottom - top
  }
}

// The keys acting on an item of the navigation (a cell, a card's field) or on its controls,
// before the arrows. Returns true when the key is used.
const onItemKeys = (event: KeyboardEvent, item: HTMLElement) => {
  const target = event.target as HTMLElement
  if (target !== item) {
    // focus is on a control inside the item
    if (event.key === 'Escape') {
      // an open menu (header) handles its own Escape and gives focus back to its button
      if (target.getAttribute('aria-expanded') === 'true') return true
      event.preventDefault()
      item.focus()
      return true
    }
    if (event.key === 'Tab') {
      const controls = cellControls(item)
      if (!controls.length) return true
      event.preventDefault()
      const index = controls.indexOf(target)
      controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length].focus()
      return true
    }
    return target.matches('input, textarea')
  }
  if (event.key !== 'Enter' && event.key !== 'F2') return false
  // a card's field opens its column menu on Enter, as on a click
  if (event.key === 'Enter' && item.getAttribute('aria-haspopup') === 'menu') {
    event.preventDefault()
    item.click()
    return true
  }
  const controls = cellControls(item)
  if (!controls.length) return true
  event.preventDefault()
  // Enter activates a single control directly (a header's menu, a value's filter button,
  // a link); F2, or Enter on several controls, reaches them first (Tab cycles them)
  if (event.key === 'Enter' && controls.length === 1) controls[0].click()
  else controls[0].focus()
  return true
}

const onTableKeydown = (event: KeyboardEvent) => {
  const cell = (event.target as HTMLElement).closest<HTMLElement>('[data-row]')
  if (!cell || onItemKeys(event, cell)) return
  const next = nextPosition(cellPosition(cell), event, gridBounds.value)
  if (!next) return
  event.preventDefault()
  focusCell(next)
}

// The card list display gets the same keyboard navigation: a single Tab stop, the arrows
// move between the fields of the cards (see nextCardPosition), Enter opens a field's
// column menu, F2 reaches its controls.
const cardsList = ref<HTMLElement | null>(null)
const activeCardField = ref<CardPosition>({ card: 0, field: 0 })
const tabbableCardField = computed(() => ({
  card: Math.max(0, Math.min(activeCardField.value.card, rowResults.value.length - 1)),
  field: activeCardField.value.field
}))
const onCardsKeydown = (event: KeyboardEvent) => {
  const field = (event.target as HTMLElement).closest<HTMLElement>('[data-card]')
  const list = cardsList.value
  if (!field || !list || onItemKeys(event, field)) return
  const cards = [...list.querySelectorAll<HTMLElement>('.dataset-table-card')]
  // the cards per row follow the breakpoints of the v-col around them
  const top = cards[0]?.getBoundingClientRect().top
  const perRow = Math.max(1, cards.filter(c => c.getBoundingClientRect().top === top).length)
  const fields = cards[0]?.querySelectorAll('[data-field]').length ?? 0
  const pos = { card: Number(field.dataset.card), field: Number(field.dataset.field) }
  const next = nextCardPosition(pos, event, { cards: cards.length, fields, perRow })
  if (!next) return
  event.preventDefault()
  list.querySelector<HTMLElement>(`[data-card="${next.card}"][data-field="${next.field}"]`)?.focus()
}
// unlike the table's, the tab stop follows the focus (a click focuses a field), only the 2 cards
// concerned render again
const syncCardField = (el: Element | null) => {
  const field = el?.closest<HTMLElement>('[data-card]')
  if (!field || !cardsList.value?.contains(field)) return false
  activeCardField.value = { card: Number(field.dataset.card), field: Number(field.dataset.field) }
  return true
}
// the focus lost to nowhere, by the removal of the focused card for instance
let cardsLostFocus = false
const onCardsFocusin = (event: FocusEvent) => { syncCardField(event.target as HTMLElement) }
const onCardsFocusout = (event: FocusEvent) => {
  if (cardsList.value?.contains(event.relatedTarget as Node | null)) return
  cardsLostFocus = !event.relatedTarget
  hovered.value = undefined
}
// new results (a sort, a filter from a field's menu) move the focused card, or remove it
watch(rowResults, async () => {
  if (displayMode.value !== 'list') return
  // read before the cards render again: only Chromium fires focusout when the focused card is
  // removed, Firefox and Safari silently leave the focus on the body
  const hadFocus = !!cardsList.value?.contains(document.activeElement)
  await nextTick()
  if (syncCardField(document.activeElement)) return
  if ((hadFocus || cardsLostFocus) && document.activeElement === document.body) {
    cardsList.value?.querySelector<HTMLElement>('[data-card][tabindex="0"]')?.focus()
  }
})

// leaving the table by keyboard hides the buttons the focused cell was showing
const onTableFocusout = (event: FocusEvent) => {
  const root = tableRoot.value?.$el as HTMLElement | undefined
  if (root?.contains(event.relatedTarget as Node | null)) return
  hovered.value = undefined
  hoveredHeader.value = undefined
}

// The tab stop moves with keyboard navigation only (focusCell): updating it on every
// focus, a click included, re-rendered the whole table template each time (measured
// with the ui-table harness, header-menu scenario). The cells show their hover buttons
// on focus themselves (dataset-table-cell, @focusin).
const onTableFocusin = (event: FocusEvent) => {
  const cell = (event.target as HTMLElement).closest<HTMLElement>('[data-row]')
  if (!cell) return
  const pos = cellPosition(cell)
  const header = headers.value?.[pos.col]
  if (pos.row === 0 && header && showHeaderMenu(header)) hoveredHeader.value = header
}

const mapHeight = computed(() => {
  return Math.max(400, Math.min(700, height * 0.8))
})
const showMapPreview = ref<string>()
let lastMapPreviewSelect = 0
const selectMapPreview = (id?: string) => {
  lastMapPreviewSelect = Date.now()
  showMapPreview.value = id
}
const closeMapPreview = () => {
  if (Date.now() - lastMapPreviewSelect < 100) return
  showMapPreview.value = undefined
}

const showDetailDialog = ref<{ result: ExtendedResult, property?: SchemaProperty }>()

const showEditDialog = ref<ExtendedResult>()
// The line whose data is in the form. Not editedLine._id: the form's v-model
// rewrites editedLine with the schema's keys only.
const loadedLineId = ref<string>()
watch(showEditDialog, async () => {
  editedLine.value = undefined
  loadedLineId.value = undefined
  if (!showEditDialog.value) return
  const lineId = showEditDialog.value._id
  const readBase = linesOwner.value ? `datasets/${datasetId}/own/${linesOwner.value}` : `datasets/${datasetId}`
  editedLine.value = await $fetch(`${readBase}/lines/${lineId}`, { params: { arrays: true } })
  loadedLineId.value = lineId
  file.value = undefined
})
const editLineValid = ref(false)
const editLineForm = ref<VForm>()
const editedLine = ref<DatasetLine>()
const file = ref<File>()
// Keep the shared dialog state in step with this dialog, so the assistant can be
// told the Save button is live instead of asserting it. `editedLine` rather than
// `showEditDialog` so it flips only once the row has actually loaded into the form.
watch([editedLine, editLineValid], () => {
  if (!editedLine.value) {
    if (lineDialog.value?.mode === 'edit') lineDialog.value = null
    return
  }
  lineDialog.value = { mode: 'edit', valid: editLineValid.value }
}, { immediate: true })
const editLine = useAsyncAction(async () => {
  await editLineForm.value?.validate()
  if (!editLineValid.value) return
  await saveLine({ _id: showEditDialog.value?._id, ...editedLine.value }, file.value)
  showEditDialog.value = undefined
})

const onEnterSubmit = (e: KeyboardEvent) => {
  const target = e.target as HTMLElement | null
  if (target?.tagName !== 'INPUT' || e.isComposing) return
  e.preventDefault()
  editLine.execute()
}

const showDeleteDialog = ref<ExtendedResult>()
const deleteLine = useAsyncAction(async () => {
  if (!showDeleteDialog.value) return
  await removeLine(showDeleteDialog.value._id)
  showDeleteDialog.value = undefined
})
</script>

<style>
.dataset-table th {
  z-index: 2;
}
.dataset-table .dataset-table-th-button {
  background: transparent;
  border: 0;
  padding-top: 0;
  padding-bottom: 0;
  padding-left: 0;
  margin: 0;
  font: inherit;
  color: inherit;
  text-align: inherit;
  cursor: pointer;
  display: block;
  width: 100%;
}
.dataset-table .dataset-table-th-button:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: -2px;
}
.dataset-table [data-row]:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: -2px;
}

.dataset-table .header-wrapper {
  position: relative;
  width: 100%;
}
.dataset-table .header-wrapper .action-icon {
  position: absolute;
  right: -14px;
  top: 50%;
  transform: translateY(-50%);
}
.dataset-table th.sticky {
  position: sticky;
  left: 0;
  z-index: 3;
}
.dataset-table th.sticky .action-icon {
  right: -4px;
}
.two-lines {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.dataset-table th.selectable-header {
  cursor: text !important;
}
.dataset-table th.selectable-header .two-lines {
  user-select: text;
  cursor: text;
  display: block;
  -webkit-line-clamp: unset;
  overflow: visible;
  white-space: normal;
  word-break: break-all;
}
</style>

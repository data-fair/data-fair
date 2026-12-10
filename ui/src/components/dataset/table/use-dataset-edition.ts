import type { RestActionsSummary } from '#api/types'
import type { ExtendedResult } from '~/composables/dataset/lines'
import { emitAgentEvent } from '@data-fair/lib-vue-agents'

export type DatasetEdition = ReturnType<typeof createDatasetEdition>
const datasetEditionKey = Symbol('dataset-edition')

const createDatasetEdition = (baseFetchUrl: Ref<string | null>, indexedAt: Ref<string | undefined>, linesOwner?: Ref<string | undefined>) => {
  const { id, dataset, can } = useDatasetStore()
  const selectedResults = ref<ExtendedResult[]>([])

  watch(baseFetchUrl, () => {
    selectedResults.value = []
  })

  // own-lines mode: writes go through own/{owner}/* and are gated on the *OwnLine permission classes,
  // so a holder of manageOwnLines edits only their own lines. The route base and the capability checks
  // both switch on the presence of an owner — resolved here so every action component stays agnostic.
  const ownLines = computed(() => !!linesOwner?.value)
  const routeBase = computed(() => ownLines.value ? `datasets/${id}/own/${linesOwner!.value}` : `datasets/${id}`)
  const canCreate = computed(() => ownLines.value
    ? !!(can('createOwnLine').value || can('postOwnLine').value)
    : !!(can('createLine').value || can('postLine').value))
  const canUpdate = computed(() => !!can(ownLines.value ? 'updateOwnLine' : 'updateLine').value)
  const canDelete = computed(() => !!can(ownLines.value ? 'deleteOwnLine' : 'deleteLine').value)
  const canBulk = computed(() => !!can(ownLines.value ? 'bulkOwnLines' : 'bulkLines').value)

  const addLineTrigger = ref(false)
  // Which line dialog is open and whether its form validates. The two dialogs live
  // in two components (add in the header actions, edit in the table) but only one
  // can be open at a time, so the assistant gets one answer — published as keyed
  // host state by dataset-table.vue, which owns the line tools.
  const lineDialog = ref<{ mode: 'add' | 'edit', valid: boolean } | null>(null)
  const saving = ref(false)
  // performs a _bulk_lines request and returns the operations summary.
  // per-line failures are reported in the summary (summary.nbErrors / summary.errors), not thrown — it
  // is up to the caller to display them (see dataset-rest-actions-summary). Genuine request errors
  // (permissions, malformed request, oversize+mandatory-extension…) are still thrown.
  const bulkLines = async (body: any): Promise<RestActionsSummary> => {
    saving.value = true
    try {
      let summary: RestActionsSummary
      try {
        summary = await $fetch(`${routeBase.value}/_bulk_lines`, { method: 'POST', body })
      } catch (err: any) {
        // when every operation fails the endpoint answers 400 with the summary object as the body
        if (err?.data && typeof err.data === 'object' && Array.isArray(err.data.errors)) summary = err.data
        else throw err
      }
      if (summary?.indexedAt) indexedAt.value = summary.indexedAt
      return summary
    } finally {
      saving.value = false
    }
  }

  const saveLine = async (line: any, file?: File) => {
    if (!dataset.value?.schema) return
    saving.value = true
    try {
      const formData = new FormData()
      if (file) formData.append('attachment', file)
      const body: Record<string, any> = { }
      dataset.value.schema.filter(f => !f['x-calculated'] && !f['x-extension']).forEach(f => {
        if (line[f.key] !== null && line[f.key] !== undefined) body[f.key] = line[f.key]
      })
      // both line dialogs show the owner field outside own-lines mode, an absent value (vjsf drops nulls) clears it
      if (!ownLines.value && dataset.value.rest?.lineOwnership) body._owner = line._owner || null

      if (line._id) {
        body._id = line._id
        body._action = 'update'
      } else {
        body._action = 'create'
      }
      formData.append('_body', JSON.stringify(body))
      const res = await $fetch(`${routeBase.value}/lines`, { method: 'POST', body: formData })
      // an unchanged line answers 304 with no body
      if (res) indexedAt.value = res._updatedAt
      // The transition a declared wait_for_user_action resolves on. Emitted here
      // rather than in either dialog because both go through this one call, and
      // only a save that really landed reaches this line. Before it, the assistant
      // had to end its turn asking the person to report their own click back.
      emitAgentEvent('dataset-line-saved', { id, action: body._action, lineId: res?._id ?? body._id })
    } finally {
      saving.value = false
    }
  }

  // single-line deletion uses the dedicated endpoint (matching the deleteLine permission the
  // delete buttons are gated on) — it returns 204 on success and a plain-text error otherwise,
  // so a failure naturally bubbles up through $fetch
  const removeLine = async (lineId: string) => {
    saving.value = true
    try {
      await $fetch(`${routeBase.value}/lines/${lineId}`, { method: 'DELETE' })
      indexedAt.value = new Date().toISOString()
    } finally {
      saving.value = false
    }
  }

  return {
    selectedResults,
    addLineTrigger,
    lineDialog,
    saving,
    bulkLines,
    saveLine,
    removeLine,
    ownLines,
    routeBase,
    canCreate,
    canUpdate,
    canDelete,
    canBulk
  }
}

export const provideDatasetEdition = (baseFetchUrl: Ref<string | null>, indexedAt: Ref<string | undefined>, linesOwner?: Ref<string | undefined>) => {
  const store = createDatasetEdition(baseFetchUrl, indexedAt, linesOwner)
  provide(datasetEditionKey, store)
  return store
}

export const useDatasetEdition = () => {
  const store = inject(datasetEditionKey) as DatasetEdition | undefined
  if (!store) throw new Error('dataset edition was not initialized')
  return store
}

export default useDatasetEdition

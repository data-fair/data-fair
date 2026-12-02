// data-fair's own useEditFetch, grown from https://github.com/data-fair/lib/blob/main/packages/vue/edit-fetch.ts
import { ref, watch, computed, type Ref, type ComputedRef } from 'vue'
import { ofetch } from 'ofetch'
import { useFetch, type UseFetchOptions } from '@data-fair/lib-vue/fetch.js'
import useAsyncAction, { type AsyncActionOptions } from '@data-fair/lib-vue/async-action.js'
import equal from 'fast-deep-equal'
import clone from '@data-fair/lib-utils/clone.js'

export type UseEditFetchOptions = UseFetchOptions & {
  patch?: boolean
  saveOptions?: AsyncActionOptions
  fetchAfterSave?: boolean
  /** a refetch of the same document keeps the top-level keys edited since the last server state, instead of replacing them */
  keepLocalEdits?: boolean
  /** compares the local and server values of a top-level key, for every diff and for the patch (default: deep equality) */
  isEqual?: (a: unknown, b: unknown) => boolean
}

type OptionalUrl = string | null | undefined
type Doc = Record<string, any>
type SaveAction = ReturnType<typeof useAsyncAction<() => Promise<void>>>

export interface SubEdit<K extends string = string> {
  keys: readonly K[]
  hasDiff: ComputedRef<boolean>
  keyHasDiff: (key: K) => boolean
  save: SaveAction
  cancel: () => void
}

export function useEditFetch<T extends Record<string, any>> (url: OptionalUrl | Ref<OptionalUrl> | (() => OptionalUrl), options: UseEditFetchOptions = {}) {
  const fetch = useFetch<T>(url, options)
  const serverData = ref<T | null>(null) as Ref<T | null>
  const data = ref<T | null>(null) as Ref<T | null>
  const isEqual = options.isEqual ?? equal

  const setKey = (doc: Doc, key: string, source: Doc) => {
    if (key in source && source[key] !== undefined) doc[key] = clone(source[key])
    else delete doc[key]
  }

  let loadedUrl: string | null | undefined
  // sync: the document and the url it was loaded from never disagree, a save reads them right after a response
  watch(fetch.data, () => {
    const fresh: Doc | null = clone(fetch.data.value)
    const local: Doc | null = data.value
    const server: Doc | null = serverData.value
    const sameDocument = loadedUrl === fetch.fullUrl.value
    loadedUrl = fetch.fullUrl.value
    serverData.value = clone(fetch.data.value)
    if (options.keepLocalEdits && sameDocument && fresh && local && server) {
      for (const key of new Set([...Object.keys(local), ...Object.keys(server)])) {
        if (!isEqual(local[key], server[key])) setKey(fresh, key, local)
      }
    }
    data.value = fresh as T | null
  }, { flush: 'sync' })

  const keyHasDiff = (key: string) => !!data.value && !!serverData.value && !isEqual(data.value[key], serverData.value[key])
  const allKeys = () => [...new Set([...Object.keys(data.value ?? {}), ...Object.keys(serverData.value ?? {})])]
  const hasDiff = computed(() => allKeys().some(keyHasDiff))

  // the one save path: the root save sends every modified key (or the whole document with PUT), a sub edit sends its own
  const send = async (keys?: readonly string[]) => {
    const url = fetch.fullUrl.value
    if (!data.value || !serverData.value || !url || loadedUrl !== url) {
      throw new Error('cannot save data that has not been fetched yet')
    }
    const fetched = fetch.data.value
    const usePatch = !!keys || !!options.patch
    const before: Doc = {}
    if (usePatch) {
      for (const key of (keys ?? allKeys()).filter(keyHasDiff)) before[key] = clone(data.value[key]) ?? null
      if (!Object.keys(before).length) return
    } else {
      // TODO: add if-unmodified-since header ?
      Object.assign(before, clone(data.value))
    }
    const res: Doc | undefined = await ofetch(url, { method: usePatch ? 'PATCH' : 'PUT', body: before })

    // another document is on screen now
    if (fetch.fullUrl.value !== url || !data.value || !serverData.value) return

    if (options.fetchAfterSave || !res || fetch.loading.value || fetch.data.value !== fetched) {
      // what was sent is the server state now: a refetch started before the save is stale,
      // and with keepLocalEdits only what was typed during the request must survive the next one
      if (!usePatch) serverData.value = clone(before) as T
      else for (const key of Object.keys(before)) setKey(serverData.value, key, before[key] === null ? {} : before)
      await fetch.refresh()
      return
    }

    // the root save also takes the properties calculated by the server (updatedAt...)
    const syncKeys = keys ? Object.keys(before) : [...new Set([...allKeys(), ...Object.keys(res)])]
    // a new object: the pages watch serverData shallowly to follow the server state
    const server: Doc = { ...serverData.value }
    for (const key of syncKeys) {
      // a key edited during the request keeps its local value
      const untouched = equal(data.value[key] ?? null, (key in before ? before[key] : server[key]) ?? null)
      setKey(server, key, res)
      if (untouched) setKey(data.value, key, res)
    }
    serverData.value = server as T
  }

  const restore = (keys?: readonly string[]) => {
    if (!data.value || !serverData.value) return
    if (!keys) data.value = clone(serverData.value)
    else for (const key of keys) setKey(data.value, key, serverData.value)
  }

  const save: SaveAction = useAsyncAction(() => send(), options.saveOptions)

  /**
   * An editor of a subset of the keys, with its own hasDiff, save (a PATCH of its keys) and cancel:
   * several sections of a page edit the same document independently.
   * Call it during setup, like any composable.
   */
  function createSubEdit<K extends keyof T & string> (keys: K[], saveOptions?: AsyncActionOptions): SubEdit<K> {
    return {
      keys,
      hasDiff: computed(() => keys.some(keyHasDiff)),
      keyHasDiff,
      save: useAsyncAction(() => send(keys), saveOptions),
      cancel: () => restore(keys)
    }
  }

  return {
    fetch,
    data,
    serverData,
    hasDiff,
    save,
    cancel: () => restore(),
    createSubEdit
  }
}

export default useEditFetch

import type { PublicationSite } from '#api/types'
import { ref, watch, computed } from 'vue'

// shared by every card of a list: the account's publication sites (all departments) are fetched once, keyed "type:id"
const sitesById = ref<Record<string, PublicationSite>>({})
let loadedPath: string | null = null

export function usePublicationSitesById () {
  const session = useSession()
  const path = computed(() => {
    const a = session.account.value
    if (!a) return null
    const id = a.type === 'organization' ? `${a.id}:*` : a.id
    return `settings/${a.type}/${id}/publication-sites`
  })
  watch(path, async (p) => {
    if (!p) {
      loadedPath = null
      sitesById.value = {}
      return
    }
    if (p === loadedPath) return
    loadedPath = p
    sitesById.value = {}
    try {
      const sites = await $fetch<PublicationSite[]>(p)
      if (loadedPath === p) {
        sitesById.value = Object.fromEntries(sites.map(site => [`${site.type}:${site.id}`, site]))
      }
    } catch {
      // the cards only lose their site lines, retry on the next mount
      if (loadedPath === p) loadedPath = null
    }
  }, { immediate: true })
  return sitesById
}

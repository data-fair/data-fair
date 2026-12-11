import type { Ref } from 'vue'
import type { PublicationSite } from '#api/types'
import { $apiPath, $sdUrl } from '~/context'

type Owner = { type: string, id: string, department?: string }
export type ListedPublicationSite = PublicationSite & { canContributeAsDepartment?: boolean }

export function usePublicationSites (owner: Ref<Owner | undefined>) {
  const { account } = useSessionAuthenticated()

  // an account at the root of the owner organization may publish on the portals of every department
  const allDepartments = computed(() => !!owner.value && owner.value.type === 'organization' &&
    account.value.type === 'organization' && account.value.id === owner.value.id && !account.value.department)

  const sitesFetch = useFetch<ListedPublicationSite[]>(() => {
    if (!owner.value) return null
    let path = `${$apiPath}/settings/${owner.value.type}/${owner.value.id}`
    if (allDepartments.value) path += ':*'
    else if (owner.value.department) path += ':' + owner.value.department
    return path + '/publication-sites'
  })

  const orgFetch = useFetch<{ departments?: { id: string, name: string }[] }>(() => allDepartments.value ? `${$sdUrl}/api/organizations/${owner.value!.id}` : null)

  const departmentName = (department: string) => {
    if (department === account.value.department && account.value.departmentName) return account.value.departmentName
    return orgFetch.data.value?.departments?.find(d => d.id === department)?.name ?? department
  }

  // the owner's department first (and the root portals open to it), then the root, then the other departments by name
  const rank = (site: ListedPublicationSite) => {
    const ownerDepartment = owner.value?.department
    if (ownerDepartment && (site.department === ownerDepartment || site.canContributeAsDepartment)) return 0
    if (!site.department) return 1
    return 2
  }
  const sites = computed(() => [...sitesFetch.data.value ?? []].sort((s1, s2) => {
    const r = rank(s1) - rank(s2)
    if (r !== 0 || !s1.department || !s2.department) return r
    return departmentName(s1.department).localeCompare(departmentName(s2.department))
  }))

  return { sitesFetch, sites, departmentName }
}

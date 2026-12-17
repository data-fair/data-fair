import useApplicationStore, { type ApplicationStore } from './application-store'
import { compare as compareVersions, validate as validateVersion } from 'compare-versions'

export const useApplicationVersions = (storeOverride?: ApplicationStore) => {
  const { baseAppFetch, baseAppsFetch } = storeOverride ?? useApplicationStore()
  if (!baseAppFetch.initialized.value) baseAppFetch.refresh()
  if (!baseAppsFetch.initialized.value) baseAppsFetch.refresh()

  const availableVersions = computed(() => {
    const baseApps = baseAppsFetch.data.value?.results
    const baseApp = baseAppFetch.data.value
    if (!baseApps) return null
    if (!baseApp) return null
    let versions = [...baseApps]
    versions = versions.filter(a => validateVersion(a.version))
    versions.sort((a1, a2) => compareVersions(a2.version, a1.version, '<') ? 1 : -1)
    if (validateVersion(baseApp.version)) {
      versions = versions.filter(a => compareVersions(a.version, baseApp.version, '>'))
    }
    if (!versions.find(b => b.url === baseAppFetch.data.value?.url)) {
      versions.push(baseApp)
    }
    return versions
  })

  // the latest version of the live model, when it is not the live one
  const upgradeAvailable = computed(() => {
    const latest = availableVersions.value?.[0]
    const currentVersion = baseAppFetch.data.value?.version
    if (!latest || !currentVersion || latest.version === currentVersion) return null
    return latest
  })

  return { availableVersions, upgradeAvailable }
}

export default useApplicationVersions

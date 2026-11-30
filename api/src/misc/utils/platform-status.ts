// the platform ping: whether data diffusion works (client portals up), data-fair's reads plus
// the core services it relies on; each portals url that is not configured is not checked
import { runHealthChecks, type HealthCheck, type HealthStatus } from '@data-fair/lib-express'
import config from '#config'
import { diffusionChecks } from '../../admin/health.ts'
// the services of our own infrastructure (configured urls, not user input)
import { privateAxios } from './axios.ts'

const httpCheck = (name: string, url: string): HealthCheck => ({
  name,
  fn: async () => { await privateAxios.get(url, { timeout: 3000 }) }
})

export const siblingChecks = (urls: { directory: string, portalsManager?: string | null, portal?: string | null }): HealthCheck[] => {
  const checks = [httpCheck('simple-directory', urls.directory + '/api/ping')]
  if (urls.portalsManager) checks.push(httpCheck('portals', urls.portalsManager + '/api/ping'))
  if (urls.portal) checks.push(httpCheck('portal', urls.portal + '/ping'))
  return checks
}

// a burst of anonymous calls shares one evaluation
export const memoizeStatus = (getStatus: () => Promise<HealthStatus>, ttlMs = 10000) => {
  let memo: { at: number, promise: Promise<HealthStatus> } | undefined
  return () => {
    if (!memo || Date.now() - memo.at > ttlMs) memo = { at: Date.now(), promise: getStatus() }
    return memo.promise
  }
}

export const getPlatformStatus = memoizeStatus(() => runHealthChecks([
  ...diffusionChecks(),
  ...siblingChecks({
    directory: (config.privateDirectoryUrl || config.directoryUrl) as string,
    portalsManager: config.privatePortalsManagerUrl,
    portal: config.privatePortalUrl
  })
]))

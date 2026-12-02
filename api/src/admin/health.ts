// the health checks of data-fair's own dependencies, never another service of the platform
import type { HealthCheck, HealthCheckOutcome } from '@data-fair/lib-express'
import config from '#config'
import mongo from '#mongo'
import es from '#es'

const mongoCheck: HealthCheck = {
  name: 'mongodb',
  fn: async () => { await mongo.db.command({ ping: 1 }) }
}

// yellow: every primary shard is assigned (reads and writes work) but some replicas are not, the
// cluster lost redundancy (or runs on a single node): a warning, not an error
export const esHealthOutcome = (healthStatus: string | undefined): HealthCheckOutcome => {
  if (healthStatus === 'green') return
  if (healthStatus === 'yellow') return { warning: 'Health status is yellow (some replicas are not assigned)' }
  throw new Error('Health status is ' + healthStatus)
}

const esCheck: HealthCheck = {
  name: 'elasticsearch',
  fn: async () => esHealthOutcome((await (await es.client).cluster.health())?.status)
}

// files storage and clamav are imported on use: their module chain cannot load in the unit tests
// of the check lists
const dataDirCheck: HealthCheck = {
  name: 'data-dir',
  fn: async () => { await (await import('#files-storage')).default.checkAccess() }
}

const clamavCheck: HealthCheck = {
  name: 'clamav',
  fn: async () => { await (await import('../misc/utils/clamav.ts')).ping() }
}

// what data diffusion (reads) needs: the platform ping uses these
export const diffusionChecks = (): HealthCheck[] => [mongoCheck, esCheck, dataDirCheck]

// everything data-fair needs, writes included: its own ping and admin status
export const ownChecks = (): HealthCheck[] => config.clamav.active ? [...diffusionChecks(), clamavCheck] : diffusionChecks()

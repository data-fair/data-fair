// the health checks of data-fair's own dependencies, never another service of the platform
import type { HealthCheck } from '@data-fair/lib-express'
import config from '#config'
import mongo from '#mongo'
import es from '#es'

const mongoCheck: HealthCheck = {
  name: 'mongodb',
  fn: async () => { await mongo.db.command({ ping: 1 }) }
}

const esCheck: HealthCheck = {
  name: 'elasticsearch',
  fn: async () => {
    const health = await (await es.client).cluster.health()
    const healthStatus = health?.status
    if (healthStatus === 'green') return
    if (config.elasticsearch.acceptYellowStatus && healthStatus === 'yellow') return
    throw new Error('Health status is ' + healthStatus)
  }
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

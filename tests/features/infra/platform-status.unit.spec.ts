/**
 * The platform (diffusion) status: data-fair's checks except clamav, plus the pings of
 * simple-directory, the portals API and the portal server (the lib's ping handler shares one evaluation
 * for a burst of calls).
 */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createServer } from 'node:net'

process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')

const { siblingChecks, platformChecks } = await import('../../../api/src/misc/utils/platform-status.ts')
const { diffusionChecks, ownChecks, esHealthOutcome } = await import('../../../api/src/admin/health.ts')
const { runHealthChecks } = await import('@data-fair/lib-express')

const closedPortUrl = async () => {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, resolve))
  const port = (server.address() as { port: number }).port
  await new Promise(resolve => server.close(resolve))
  return `http://localhost:${port}`
}

test.describe('platform status', () => {
  test('clamav excluded from the diffusion checks', () => {
    assert.ok(ownChecks().some(c => c.name === 'clamav'), 'clamav is active in the development config')
    assert.deepEqual(diffusionChecks().map(c => c.name), ['mongodb', 'elasticsearch', 'data-dir'])
    assert.deepEqual(ownChecks().map(c => c.name), ['mongodb', 'elasticsearch', 'data-dir', 'clamav'])
  })

  test('elasticsearch yellow is a warning, red an error', () => {
    assert.equal(esHealthOutcome('green'), undefined)
    assert.deepEqual(esHealthOutcome('yellow'), { warning: 'Health status is yellow (some replicas are not assigned)' })
    assert.throws(() => esHealthOutcome('red'), /Health status is red/)
    assert.throws(() => esHealthOutcome(undefined), /Health status is undefined/)
  })

  test('platform ping without portals', () => {
    const checks = siblingChecks({ directory: 'http://sd.internal', portalsManager: null, portal: null })
    assert.deepEqual(checks.map(c => c.name), ['simple-directory'])
  })

  test('sibling checks target each service ping', () => {
    const checks = siblingChecks({ directory: 'http://sd', portalsManager: 'http://pm', portal: 'http://portal' })
    assert.deepEqual(checks.map(c => c.name), ['simple-directory', 'portals', 'portal'])
  })

  test('unreachable core service', async () => {
    const status = await runHealthChecks(siblingChecks({ directory: await closedPortUrl(), portalsManager: null, portal: null }))
    assert.equal(status.status, 'error')
    assert.equal(status.details[0].name, 'simple-directory')
    assert.equal(status.details[0].status, 'error')
  })

  test('the platform checks: the diffusion checks of data-fair and the core services', () => {
    const names = platformChecks().map(c => c.name)
    // no clamav (it only blocks writes); the portals checks depend on the urls of the deployment
    assert.deepEqual(names.slice(0, 4), ['mongodb', 'elasticsearch', 'data-dir', 'simple-directory'])
    assert.ok(names.slice(4).every(n => ['portals', 'portal'].includes(n)), names.join(', '))
  })
})

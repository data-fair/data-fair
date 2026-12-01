/**
 * The platform (diffusion) status: data-fair's checks except clamav, plus the pings of
 * simple-directory, the portals API and the portal server, memoized for a burst of calls.
 */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createServer } from 'node:net'

process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')

const { siblingChecks, memoizeStatus } = await import('../../../api/src/misc/utils/platform-status.ts')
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

  test('platform ping is memoized', async () => {
    let evaluations = 0
    const getStatus = memoizeStatus(async () => {
      evaluations++
      await new Promise(resolve => setTimeout(resolve, 20))
      return { status: 'ok' as const, message: 'Service is ok', details: [] }
    }, 200)
    await Promise.all([getStatus(), getStatus(), getStatus()])
    assert.equal(evaluations, 1, 'concurrent calls share one evaluation')
    await getStatus()
    assert.equal(evaluations, 1, 'a call within the memo time reuses the result')
    await new Promise(resolve => setTimeout(resolve, 250))
    await getStatus()
    assert.equal(evaluations, 2, 'a call after the memo time evaluates again')
  })
})

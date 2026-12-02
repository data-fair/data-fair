import { loginFixtures, type GoToWithAuth } from '@data-fair/lib-node/playwright-login.js'
import { test as base, expect } from './diagnostics.ts'

const baseUrl = `http://${process.env.DEV_HOST}:${process.env.NGINX_PORT}`

/**
 * The shared login of @data-fair/lib-node (API login cached per worker, no session keepalive):
 * - `goToWithAuth(url, user, opts?)`: lands on url logged in as user, with the organization /
 *   department of opts as active account, or in admin mode (super admins).
 * - `page` override: French, cache bypass, and no session keepalive.
 */
export const test = base.extend<{ goToWithAuth: GoToWithAuth }>({
  ...loginFixtures({ baseUrl, redirect: `${baseUrl}/data-fair/`, lang: 'fr' })
})

export { expect }

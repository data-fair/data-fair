import express from 'express'
import { createPingHandler } from '@data-fair/lib-express'
import { ownChecks } from '../../admin/health.ts'
import { platformChecks } from '../utils/platform-status.ts'
import apiDocs from '../../../contract/api-docs.ts'
import { readAgentSkill } from '../../../contract/agent-skills.ts'
import { getProjection, searchProjections } from '../../projections/registry.ts'
import * as settingsUtils from '../utils/settings.ts'
import * as ajv from '../utils/ajv.ts'
import config from '#config'
import { scopeDescriptions } from '../utils/scopes.ts'
import { reqSession, reqSessionAuthenticated, allowAnyScope } from '@data-fair/lib-express'
import { reqPublicBaseUrl } from '../utils/public-base-url.ts'
import { platformDoc, platformDocCacheControl, platformScopes, siteOrigin } from '../../platform-api-docs/service.ts'

const validateApi = ajv.compile('openapi-3.1')
const router = express.Router()

const remoteServices = config.remoteServices.map((s: any) => ({ ...s }))

// allowAnyScope: these routes only read the session for identity or serve public data, a scoped
// session reaches them whatever its scopes (POST /_check-api stays unmarked)
router.get('/ping', allowAnyScope, createPingHandler(ownChecks))

// the diffusion status of the platform (data-fair's reads, simple-directory, portals): the main
// monitor of the platform's availability (one evaluation shared for 5s, as every ping)
router.get('/platform/ping', allowAnyScope, createPingHandler(platformChecks))

router.get('/api-docs.json', allowAnyScope, (req, res) => {
  const session = reqSession(req)
  const authenticatedSession = session.user ? (session as Parameters<typeof apiDocs>[1]) : undefined
  res.json(apiDocs(reqPublicBaseUrl(req), authenticatedSession))
})

// The platform document: every service's API of this site in one document, the same for every caller.
router.get('/platform/api-docs.json', allowAnyScope, (req, res) => {
  res.set('Cache-Control', platformDocCacheControl())
  res.json(platformDoc(siteOrigin(reqPublicBaseUrl(req))))
})

// The platform's scope vocabulary simple-directory consumes (PLATFORM_SCOPES_URL): the scopes every
// service of the platform document declares, data-fair's own in the requested language; public, no
// session read.
router.get('/scopes.json', allowAnyScope, (req, res) => {
  res.set('Cache-Control', 'public, max-age=300')
  res.vary('Accept-Language')
  res.json({ scopes: { ...platformScopes(), ...scopeDescriptions(req.getLocale() === 'en' ? 'en' : 'fr') } })
})

// The bodies of the root document's skills, linked from its x-agent.skills; public like the document.
router.get('/agents/skills/:file', allowAnyScope, (req, res) => {
  const file = req.params.file
  const body = typeof file === 'string' && file.endsWith('.md') ? readAgentSkill(file.slice(0, -3)) : undefined
  if (!body) return res.status(404).send('unknown skill')
  res.set('Cache-Control', 'public, max-age=300')
  res.type('text/markdown').send(body)
})

router.get('/vocabulary', allowAnyScope, async (req, res) => {
  res.json(await settingsUtils.getFullOwnerVocabulary(reqSession(req).account, req.getLocale() as 'en' | 'fr'))
})

router.get('/projections', allowAnyScope, (req, res) => {
  reqSessionAuthenticated(req)
  const q = typeof req.query.q === 'string' ? req.query.q : ''
  const size = Math.min(Math.max(Math.floor(Number(req.query.size)) || 20, 1), 100)
  if (q) return res.json(searchProjections(q, size))
  res.json(config.defaultProjections.map(code => getProjection(code)).filter(p => !!p).map(p => ({ code: p.code, title: p.title })).slice(0, size))
})

// Check an Api documentation format
router.post('/_check-api', (req, res, next) => {
  reqSessionAuthenticated(req)
  validateApi(req.body)
  res.sendStatus(200)
})

router.get('/configurable-remote-services', allowAnyScope, (req, res) => {
  reqSessionAuthenticated(req)
  res.json(remoteServices)
})

router.get('/configurable-catalogs', allowAnyScope, (req, res) => {
  reqSessionAuthenticated(req)
  res.json(config.catalogs)
})

export default router

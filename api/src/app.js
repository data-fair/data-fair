import { notShelved } from './bin/operations.ts'
import * as metrics from './misc/utils/metrics.ts' // import early so that memoizee can be used in the following imports
import { resolve, parse as parsePath, join } from 'node:path'
import { trackEmbed } from './embed.js'
import express from 'express'
import { parsePath as parseUrlPath } from 'ufo'
import pathToRegexp from 'path-to-regexp'
import config from '#config'
import uiConfig from './ui-config.ts'
import mongo from '#mongo'
import es from '#es'
import * as wsServer from '@data-fair/lib-express/ws-server.js'
import * as wsEmitter from '@data-fair/lib-node/ws-emitter.js'
import locks from '@data-fair/lib-node/locks.js'
import * as observe from './misc/utils/observe.ts'
import catalogsPublicationQueue from './misc/utils/catalogs-publication-queue.ts'
import debug from 'debug'
import eventPromise from '@data-fair/lib-utils/event-promise.js'
import log from '@data-fair/lib-node/log.js'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import upgradeScripts from '@data-fair/lib-node/upgrade-scripts.js'
import { cleanTmp } from './datasets/utils/files.ts'
import eventsQueue from '@data-fair/lib-node/events-queue.js'
import { reqSiteUrl } from '@data-fair/lib-express/site.js'
import { memoizedGetPublicationSiteSettings } from './misc/utils/settings.ts'
import { assertDefaultProjections } from './projections/registry.ts'

const debugDomain = debug('domain')

let app, server, httpTerminator

// Run app and return it in a promise
export const run = async () => {
  // not in config.ts: the ui build bundles it and does not ship the registry
  assertDefaultProjections(config.defaultProjections)
  app = express()

  // a middleware for performance analysis
  app.use(observe.observeReqMiddleware)

  await eventsQueue.start({ eventsUrl: config.privateEventsUrl, eventsSecret: config.secretKeys.events, inactive: !config.privateEventsUrl })
  if (config.privateCatalogsUrl) {
    await catalogsPublicationQueue.start({ catalogsUrl: config.privateCatalogsUrl, catalogsSecret: config.secretKeys.catalogs })
  }

  if (config.mode.includes('server')) {
    const limits = await import('./limits/router.ts')
    const { session } = await import('@data-fair/lib-express/index.js')
    const { reqIsInternal, reqHost, createSiteMiddleware } = await import('@data-fair/lib-express/index.js')
    // scope-aware: a scope-restricted session (OAuth-style token scopes) is readable only by a route
    // that checked its scopes first (family gate below, or an explicit any-scope mark): deny by default
    session.init(config.privateDirectoryUrl || config.directoryUrl, undefined, undefined, { scopeAware: true })

    app.set('trust proxy', 1)
    // app.set('json spaces', 2)

    app.set('query parser', 'simple')
    app.use((req, res, next) => {
      for (const key of Object.keys(req.query)) {
        if (Array.isArray(req.query[key])) {
          if (req.url.includes('/compat-ods/')) {
            // prevent breaking compatibility
          } else {
            return res.status(400).send(`query parameter "${key}" is defined multiple times`)
          }
        }
      }
      next()
    })

    app.use((req, res, next) => {
      // We use custom "X-Private-If-Modified-Since" and "X-Private-If-None-Match" headers as
      // alternatives to "If-Modified-Since" and "If-None-Match"
      // this is because nginx does not transmit these headers when proxy cache is activated
      // but in the case of a "Private" cache-control proxy pass is not used but it still breaks
      // summary :
      // this is necessary for private cache revalidation when public cache revalication is activated in nginx
      if (req.headers['x-private-if-modified-since'] && !req.headers['if-modified-since']) {
        req.headers['if-modified-since'] = req.headers['x-private-if-modified-since']
      }
      if (req.headers['x-private-if-none-match'] && !req.headers['if-none-match']) {
        req.headers['if-none-match'] = req.headers['x-private-if-none-match']
      }
      next()
    })

    app.use((await import('cors')).default())

    const bodyParser = express.json({ limit: '1000kb' })
    app.use((req, res, next) => {
      // routes with _bulk are streamed, others are parsed as JSON
      const urlParts = req.url.split('/')
      if (urlParts[urlParts.length - 1].startsWith('_bulk')) return next()
      if (urlParts[urlParts.length - 2] === 'bulk-searchs') return next()
      bodyParser(req, res, next)
    })
    app.use(createSiteMiddleware('data-fair', { prefixOptional: true }))
    app.use((await import('cookie-parser')).default())
    app.use((await import('../i18n/utils.ts')).middleware)
    app.use(session.middleware())

    // TODO: we could make this better targetted but more verbose by adding it to all routes
    app.use((await import('./misc/utils/expect-type.ts')).default(['application/json', 'application/x-ndjson', 'multipart/form-data', 'text/csv', 'text/csv+gzip']))

    // set current baseUrl, i.e. the url of data-fair on the current user's domain
    // check for the matching publicationSite, etc
    const { setReqPublicBaseUrl, setReqPublicWsBaseUrl } = await import('./misc/utils/public-base-url.ts')
    const { setReqPublicationSite, setReqMainPublicationSite } = await import('./misc/utils/publication-sites.ts')
    const parsedPublicUrl = new URL(config.publicUrl)

    app.use('/', async (req, res, next) => {
      const mainDomain = reqIsInternal(req) || reqHost(req) === parsedPublicUrl.host
      const publicBaseUrl = mainDomain ? config.publicUrl : (reqSiteUrl(req) + '/data-fair')
      setReqPublicBaseUrl(req, publicBaseUrl)
      setReqPublicWsBaseUrl(req, publicBaseUrl.replace('http:', 'ws:').replace('https:', 'wss:') + '/')
      debugDomain('req.publicBaseUrl', publicBaseUrl)

      const siteUrl = mainDomain ? parsedPublicUrl.origin : reqSiteUrl(req)
      const settings = await memoizedGetPublicationSiteSettings(siteUrl, mainDomain && req.query.publicationSites, mongo.db)
      if (!settings && !mainDomain) {
        log.error('no publication site is associated to URL ' + siteUrl, { code: 'publication-site-unknown' })
        return res.status(404).send('publication site unknown')
      }
      if (settings) {
        const publicationSite = {
          owner: { type: settings.type, id: settings.id, department: settings.department, name: settings.name },
          ...settings.publicationSites[0]
        }
        if (mainDomain) {
          if (publicationSite.url === siteUrl) {
            setReqMainPublicationSite(req, publicationSite)
          }
          if (req.query.publicationSites === publicationSite.type + ':' + publicationSite.id) {
            setReqPublicationSite(req, publicationSite)
          }
        } else {
          setReqPublicationSite(req, publicationSite)
        }
      }
      next()
    })

    // Business routers
    const { middleware: apiKey } = await import('./misc/utils/api-key.ts')
    const { scopeFamilyGate } = await import('./misc/utils/scopes.ts')
    const { allowAnyScope } = await import('@data-fair/lib-express/index.js')
    // family gates: a scoped session without any scope of the family is refused before the router
    // (and before the rate limiter, which reads the session); the tier is checked per operation by
    // the permission core. Routers without a gate only accept scoped sessions on routes marked with
    // allowAnyScope (session reads for identity, UI shell, public data), everything else is 403.
    app.use('/api/v1', (await import('./misc/routers/root.ts')).default)
    app.use('/api/v1/remote-services', (await import('./remote-services/router.js')).router)
    app.use('/api/v1/remote-services-actions', (await import('./remote-services/router.js')).actionsRouter)
    app.use('/api/v1/catalog', scopeFamilyGate('datasets'), apiKey(['datasets', 'datasets-read']), (await import('./catalog/router.ts')).default)
    app.use('/api/v1/base-applications', (await import('./base-applications/router.ts')).router)
    app.use('/api/v1/applications', scopeFamilyGate('applications'), apiKey('applications'), (await import('./applications/router.ts')).default)
    // rate limiting is applied per-route inside the datasets router, after the api-key middleware, so that
    // requests authenticated with an api key are throttled at the `user` tier rather than as anonymous
    app.use('/api/v1/datasets', scopeFamilyGate('datasets'), (await import('./datasets/router.ts')).default)
    app.use('/api/v1/stats', apiKey('stats'), (await import('./stats/router.ts')).default)
    app.use('/api/v1/settings', (await import('./settings/router.ts')).default)
    app.use('/api/v1/bin', (await import('./bin/router.ts')).default)
    app.use('/api/v1/admin', (await import('./admin/router.ts')).default)
    app.use('/api/v1/identities', (await import('./identities/router.ts')).default(app))
    app.use('/api/v1/activity', (await import('./activity/router.ts')).default)
    app.use('/api/v1/limits', limits.router)
    if (config.compatODS) {
      app.use('/api/v1/compat-ods', scopeFamilyGate('datasets'), (await import('./api-compat/ods/index.ts')).default)
    }
    if (process.env.NODE_ENV === 'development') {
      app.use('/api/v1/test-env', (await import('./misc/routers/test-env.ts')).default)
    }

    app.use('/api/', (req, res) => {
      return res.status(404).send('unknown api endpoint')
    })

    // External applications proxy
    const serviceWorkers = await import('./misc/utils/service-workers.ts')
    const { reqApplicationOptional } = await import('./applications/middlewares.ts')
    app.get('/app-sw.js', allowAnyScope, (req, res) => {
      res.setHeader('Content-Type', 'application/javascript')
      res.send(serviceWorkers.sw(reqApplicationOptional(req)))
    })
    // applications are embedded by portals, never a destination of their own,
    // but their content may be indexed as part of the embedding page
    app.use('/app', scopeFamilyGate('applications'), (req, res, next) => {
      res.setHeader('X-Robots-Tag', 'noindex, indexifembedded')
      next()
    }, (await import('./applications/proxy.ts')).default)

    // self hosting of streamsaver man in the middle service worker
    // see https://github.com/jimmywarting/StreamSaver.js/issues/183
    const streamsaverPath = parsePath(new URL(import.meta.resolve('streamsaver')).pathname).dir
    app.use('/streamsaver/mitm.html', allowAnyScope, express.static(join(streamsaverPath, 'mitm.html')))
    app.use('/streamsaver/sw.js', allowAnyScope, express.static(join(streamsaverPath, 'sw.js')))

    const { createSpaMiddleware, defaultNonceCSPDirectives } = await import('@data-fair/lib-express/serve-spa.js')
    const { markScopeChecked } = await import('@data-fair/lib-express/index.js')

    const embedUnsafePaths = [
      '/embed/dataset/:id/table-edit',
      '/embed/dataset/:id/edit-own-lines',
      '/embed/dataset/:id/form',
      '/embed/application/:id/config',
      // the list too: it navigates to the configuration form inside the same document
      '/embed/user-visualisations',
      '/embed/user-visualisations/:id',
      '/embed/workflow/update-dataset',
      '/embed/settings/:type/:id/licenses',
      '/embed/settings/:type/:id/topics',
      '/embed/settings/:type/:id/webhooks',
      '/embed/settings/:type/:id/datasets-metadata',
    ].map(p => pathToRegexp.match(p))

    // the embed shell is a GET/HEAD page, same restriction as the SPA mark below
    app.use('/embed', (req, res, next) => (req.method === 'GET' || req.method === 'HEAD') ? allowAnyScope(req, res, next) : next(), trackEmbed)

    app.use('/next-ui', (req, res) => {
      // next-ui urls were a temporary alternate UI we redirect
      // them in case some are still in use somewhere
      res.redirect(reqSiteUrl(req) + '/data-fair' + req.url)
    })

    // same for the embeds, the back-office is never indexed
    app.use('/', (req, res, next) => {
      // the UI shell (index.html, static assets) is served whatever the scopes of the session
      if (req.method === 'GET' || req.method === 'HEAD') markScopeChecked(req)
      res.setHeader('X-Robots-Tag', req.path.startsWith('/embed/') ? 'noindex, indexifembedded' : 'noindex')
      next()
    }, await createSpaMiddleware(resolve(import.meta.dirname, '../../ui/dist'), uiConfig, {
      ignoreSitePath: true,
      noindex: false,
      csp: {
        nonce: true,
        header: (req) => {
          const urlPath = parseUrlPath(req.url).pathname
          const directives = { ...defaultNonceCSPDirectives }
          if (urlPath.startsWith('/embed')) {
            for (const p of embedUnsafePaths) {
              if (p(urlPath)) {
                directives['script-src'] = "'unsafe-eval' " + defaultNonceCSPDirectives['script-src']
                directives['connect-src'] = "'self' https:"
              }
            }
            // all embed pages allow cross domain iframe integration
            directives['frame-ancestors'] = "'self' http: https:"
          } else {
            // many back-office pages use vjsf
            directives['script-src'] = "'unsafe-eval' " + defaultNonceCSPDirectives['script-src']
            directives['connect-src'] = "'self' https:"
          }

          return directives
        }
      },
      // serveSpa's getSiteHashes fetches `${privateDirectoryUrl}/simple-directory/api/sites/_hashes`
      // to fill the {PUBLIC_SITE_INFO_HASH}/{THEME_CSS_HASH} placeholders in index.html.
      // In a dual-machine deployment (data-fair split from simple-directory) privateDirectoryUrl
      // is unset, so this fetch hit `null/...` and the SPA shipped the unresolved placeholders
      // (the session util then throws "vuetifySessionOptions requires fetching site info").
      // Fall back to the origin of the public directoryUrl — which the reverse proxy routes to
      // simple-directory — mirroring the directoryUrl fallback already used by session.init and
      // the jwks status check.
      privateDirectoryUrl: config.privateDirectoryUrl || new URL(config.directoryUrl).origin
    }))

    server = (await import('http')).createServer(app)
    const { createHttpTerminator } = await import('http-terminator')
    // wait up for in-flight requests to finish on shutdown before forcibly closing sockets
    httpTerminator = createHttpTerminator({ server, gracefulTerminationTimeout: 5000 })
    // cf https://connectreport.com/blog/tuning-http-keep-alive-in-node-js/
    // timeout is often 60s on the reverse proxy, better to a have a longer one here
    // so that interruption is managed downstream instead of here
    server.keepAliveTimeout = (60 * 1000) + 1000
    server.headersTimeout = (60 * 1000) + 2000
    server.requestTimeout = (15 * 60 * 1000)
  }

  await mongo.init()
  const { db } = mongo

  await locks.start(db)
  if (config.mode.includes('worker')) {
    await cleanTmp()
    await upgradeScripts(db, locks, resolve(import.meta.dirname, '..'))
  }

  await es.init()
  app.set('es', await es.client)

  await wsEmitter.init(db)

  if (config.mode.includes('worker')) {
    const workers = await import('./workers/index.ts')
    await workers.init()
    workers.loop().catch(error => {
      // never rethrow: an unhandled rejection here would take the whole process down
      log.error('workers loop failed', { code: 'workers-loop-error', err: error })
    })
    const apiKeysExpirationWorker = await import('./settings/api-keys-expiration-worker.ts')
    apiKeysExpirationWorker.start()
    ;(await import('./bin/purge-worker.ts')).start()
    const orphanIndicesWorker = await import('./datasets/es/orphan-indices-worker.ts')
    orphanIndicesWorker.start()
    if (config.integrity?.active) {
      const integrityChecker = await import('./integrity/checker.ts')
      integrityChecker.start()
    }
  }

  if (config.mode.includes('server')) {
    const errorHandler = (await import('@data-fair/lib-express/error-handler.js')).default

    // Error management, an i18n error gets the message of the request's language
    app.use((await import('./misc/utils/i18n-errors.ts')).translateErrors)
    app.use(errorHandler)

    const permissions = await import('./misc/utils/permissions.ts')
    const { familyScopes } = await import('./misc/utils/scopes.ts')
    // a scoped session only subscribes to the channels of its families (checked by lib-express
    // before canSubscribe, which applies the tier through permissions.can)
    /** @param {string} channel */
    const channelScopes = (channel) => {
      const type = channel.split('/')[0]
      if (type === 'datasets' || type === 'applications') return familyScopes(type)
      return undefined
    }
    const { readApiKey } = await import('./misc/utils/api-key.ts')
    const { resolveApplicationContextBypass } = await import('./misc/utils/application-key.ts')
    await Promise.all([
      (await import('./misc/utils/cache.ts')).init(),
      (await import('./remote-services/service.ts')).init(),
      (await import('./base-applications/router.ts')).init(),
      (await import('./platform-api-docs/service.ts')).init(),
      wsServer.start(server, db, async (channel, sessionState, message) => {
        if (process.env.NODE_ENV === 'development') {
          // TODO: remove this ugly exception, this code should be tested
          return true
        }
        const [type, id, subject] = channel.split('/')
        if (type !== 'datasets' && type !== 'applications') throw httpError(404, `Unknown resource ${type}/${id}.`)
        const resource = await db.collection(type).findOne({ id, ...notShelved })
        if (!resource) throw httpError(404, `Unknown resource ${type}/${id}.`)
        // TODO: readApiKey is called without the request here, so the "only from inside the infrastructure"
        // check of adminMode api keys (assertReqInternal) is skipped for websocket subscriptions.
        // lib-express wsServer should pass the upgrade request to this callback so it can be applied.
        if (message.apiKey) sessionState = await readApiKey(message.apiKey, type, message.account)
        // browsers send no Referer on a websocket handshake, so the HTTP application-key path
        // cannot apply here; resolve the same bypass from the key passed in the subscribe message
        let bypassPermissions
        if (type === 'datasets' && (message.applicationKey || message.appId)) {
          // re-read through the typed collection (db.collection(type) above yields an untyped doc)
          const dataset = await mongo.datasets.findOne({ id, ...notShelved })
          if (dataset) {
            const match = await resolveApplicationContextBypass(message.applicationKey ?? null, dataset, message.appId, sessionState)
            bypassPermissions = match?.bypassPermissions
          }
        }
        return permissions.can(type, resource, `realtime-${subject}`, sessionState, bypassPermissions)
      }, { channelScopes })
    ])

    // at this stage the server is fully ready to respond to requests, we can open the port
    // deep accept backlog: a single thread does both accept() and request work, so any event-loop hitch
    // pauses accepting and connections queue in the kernel. The default 511 overflowed in production
    // (TcpExt ListenOverflows) under connection bursts, dropping SYNs incl. the liveness probe's.
    // Requires net.core.somaxconn >= 4096 on the node (checked: 4096), the kernel clamps silently otherwise.
    server.listen({ port: config.port, backlog: 4096 })
    await eventPromise(server, 'listening')
  }

  if (config.observer.active) {
    const { startObserver } = await import('@data-fair/lib-node/observer.js')
    await metrics.init(db)
    if (config.mode.includes('server')) {
      await import('./misc/utils/metrics-api.ts')
    }
    await startObserver(config.observer.port)
  }

  return app
}

export const stop = async () => {
  if (config.mode.includes('server')) {
    await wsServer.stop()
    await (await import('./platform-api-docs/service.ts')).stop()
    if (httpTerminator) await httpTerminator.terminate()
  }

  if (config.mode.includes('worker')) {
    await (await import('./workers/index.ts')).stop()
    await (await import('./settings/api-keys-expiration-worker.ts')).stop()
    await (await import('./bin/purge-worker.ts')).stop()
    await (await import('./datasets/es/orphan-indices-worker.ts')).stop()
    if (config.integrity?.active) {
      await (await import('./integrity/checker.ts')).stop()
    }
  }

  // bounded wait for integrity admin actions finishing in the background (202 running): a rolling
  // deploy otherwise deletes the dataset lock (locks.stop) under a running repair
  if (config.mode.includes('server') && config.integrity?.active) {
    await (await import('./integrity/service.ts')).drainAdminBackgroundWork(60000)
  }

  await locks.stop()

  if (config.observer.active) {
    const { stopObserver } = await import('@data-fair/lib-node/observer.js')
    await stopObserver()
  }

  // this timeout is because we can have a few small pending operations after worker and server were closed
  await new Promise(resolve => setTimeout(resolve, 1000))
  await Promise.all([
    mongo.client.close(),
    es.client.close()
  ])
}

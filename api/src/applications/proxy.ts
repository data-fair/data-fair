import log from '@data-fair/lib-node/log.js'
import express from 'express'
import config from '#config'
import fs from 'fs'
import path from 'path'
import https from 'https'
import http from 'http'
import * as parse5 from 'parse5'
import pump from '../misc/utils/pipe.ts'
import CacheableLookup from 'cacheable-lookup'
import * as permissions from '../misc/utils/permissions.ts'
import * as serviceWorkers from '../misc/utils/service-workers.ts'
import { refreshConfigDatasetsRefs } from './utils.ts'
import { buildManifest, buildLoginHtml, matchSiteResource, siteResourceHref } from './operations.ts'
import { setProxyResource, reqApplication, reqMatchingApplicationKey } from './middlewares.ts'
import { unavailableDatasets, markDatasetUnavailable, clearDatasetUnavailable, unavailablePage } from './user-visualisations.ts'
import { getManifestBaseApp, getProxyBaseAppAndLimits, fetchHTML, getHtmlCache, getSiteHashes } from './proxy-service.ts'
import Debug from 'debug'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import { reqSession, reqSiteUrl, reqUserAuthenticated, getThemeParams } from '@data-fair/lib-express'
import { reqPublicBaseUrl, reqPublicWsBaseUrl } from '../misc/utils/public-base-url.ts'
import { applyPrivateMapping } from '../misc/utils/private-mapping.ts'
import { joinProxyPath } from '../misc/utils/proxy-path.ts'
import { httpAgent, httpsAgent, privateHttpAgent, privateHttpsAgent } from '../misc/utils/http-agents.ts'
import type { Application, Request } from '#types'

// the proxy enriches the loaded application with request-time fields that are not part of the
// Application JSON schema (exposedUrl from setResourceLinks, plus apiUrl/captureUrl/wsUrl/applicationKey
// injected for the embedded app). Precise cast surface, not `any` — mirrors utils.ts clean enrichments.
type ProxyApplication = Application & {
  exposedUrl: string
  apiUrl?: string
  captureUrl?: string
  wsUrl?: string
  applicationKey?: string
}

const debugIframeRedirect = Debug('iframe-redirect')

const router = express.Router()
export default router

const cacheableLookup = new CacheableLookup()

const loginHtml = fs.readFileSync(path.resolve(import.meta.dirname, './resources/login.html'), 'utf8')

const brandEmbed = config.brand.embed && parse5.parseFragment(config.brand.embed)

router.get('/:applicationId/manifest.json', setProxyResource, async (req, res) => {
  if (!permissions.can('applications', reqApplication(req), 'readConfig', reqSession(req)) && !reqMatchingApplicationKey(req)) {
    return res.status(403).type('text/plain').send()
  }
  const baseApp = await getManifestBaseApp(reqApplication(req).url)
  if (!baseApp) return res.status(404).send(req.__('errors.missingBaseApp'))
  res.setHeader('Content-Type', 'application/manifest+json')
  // exposedUrl is a request-time enrichment added by setResourceLinks (same gap as utils.ts clean); precise cast, not `any`
  res.send(buildManifest(reqApplication(req) as ProxyApplication, baseApp, reqPublicBaseUrl(req)))
})

// Login is a special small UI page on /app/appId/login
// this is so that we expose a minimalist password based auth in the scope of the current application
// prevents opening a browser if the app is installed standalone
router.get('/:applicationId/login', setProxyResource, (req, res) => {
  if (typeof req.params.applicationId !== 'string') throw httpError(400, 'invalid path parameters')
  res.setHeader('Content-Type', 'text/html')
  res.send(buildLoginHtml(loginHtml, {
    siteUrl: reqSiteUrl(req),
    application: reqApplication(req),
    applicationId: req.params.applicationId,
    error: req.query.error as string | undefined
  }))
})

// for debug only
router.get('/_htmlcache', (req, res, next) => {
  const user = reqUserAuthenticated(req)
  if (!user.adminMode) return res.status(403)
  return res.send(getHtmlCache())
})

// Proxy for applications
const iframeRedirectSrc = `
function inIframe () {
  try {
    return window.self !== window.top;
  } catch (e) {
    return true;
  }
}
if (inIframe()) {
  ${debugIframeRedirect.enabled ? 'console.log("redirect iframe to include referer", window.location.href, "__IFRAME_REDIRECT__")' : ''}
  if (window.history && window.history.replaceState) window.history.replaceState(null, '', "__IFRAME_REDIRECT__");
  else if (window.location.replace) window.location.replace("__IFRAME_REDIRECT__");
  else window.location.href = "__IFRAME_REDIRECT__";
}
`

let minifiedIframeRedirectSrc: string
router.all(['/:applicationId/*extraPath', '/:applicationId'], setProxyResource, async (req, res, next) => {
  const application = reqApplication(req) as ProxyApplication

  if (!permissions.can('applications', application, 'readConfig', reqSession(req)) && !reqMatchingApplicationKey(req)) {
    return res.redirect(`${reqPublicBaseUrl(req)}/app/${req.params.applicationId}/login`)
  }

  delete application.permissions
  application.apiUrl = reqPublicBaseUrl(req) + '/api/v1'
  // TODO: captureUrl should be on same domain too ?
  application.captureUrl = config.captureUrl
  application.wsUrl = reqPublicWsBaseUrl(req)
  const matchingKey = reqMatchingApplicationKey(req)
  if (matchingKey) application.applicationKey = matchingKey

  const draft = req.query.draft === 'true'
  if (draft) {
    application.configuration = application.configurationDraft || application.configuration
  }
  delete application.configurationDraft
  const applicationUrl = (req.query.draft === 'true' ? (application.urlDraft || application.url) : application.url)
  // Remove trailing slash for more homogeneous rules afterward
  const cleanApplicationUrl = applicationUrl.replace(/\/$/, '')

  // check that the user can access the base appli
  const accessFilter = [
    { public: true },
    { privateAccess: { $elemMatch: { type: application.owner.type, id: application.owner.id } } }
  ]

  if (application.originSite) {
    const unavailable = await unavailableDatasets(application, application.configuration)
    // the status follows the published configuration, not the draft its author is previewing
    if (unavailable.length) {
      if (!draft) await markDatasetUnavailable(application, unavailable)
      res.setHeader('X-Robots-Tag', 'noindex')
      return res.status(200).type('html').send(unavailablePage(unavailable))
    }
    if (!draft) await clearDatasetUnavailable(application)
  }
  await refreshConfigDatasetsRefs(req as Request, application, draft)

  const [limits, baseApp] = await getProxyBaseAppAndLimits(application, applicationUrl, accessFilter)
  if (!baseApp) return res.status(404).send(req.__('errors.missingBaseApp'))

  // merge incoming an target URL elements
  const incomingUrl = new URL('http://host' + req.url)
  // a mapped url is served by our own infrastructure (private agents), any other one is fetched as a public url
  const privateApplicationUrl = applyPrivateMapping(cleanApplicationUrl, config.applicationsPrivateMapping)
  const isPrivate = !!privateApplicationUrl
  const targetUrl = new URL(privateApplicationUrl ?? cleanApplicationUrl)
  const extraPathParts = req.params.extraPath ? [...req.params.extraPath] : []
  if (!req.params.extraPath || incomingUrl.pathname.endsWith('/')) extraPathParts.push('index.html')
  const targetPath = joinProxyPath(targetUrl.pathname, extraPathParts)
  if (targetPath === null) return res.status(400).send('invalid path')
  targetUrl.pathname = targetPath
  targetUrl.search = incomingUrl.searchParams.toString()

  if (extraPathParts.length !== 1 || extraPathParts[0] !== 'index.html') {
    // TODO: check the logs in production, if this line never appears then we can cleanup the code
    log.warn('serving anything other than /index.html from application-proxy is deprecated', { code: 'application-proxy-deprecated', url: targetUrl.href })
    await deprecatedProxy(cleanApplicationUrl, targetUrl, isPrivate, req, res)
    return
  }
  res.setHeader('x-resource', JSON.stringify({ type: permissions.reqResourceType(req), id: permissions.reqResource(req).id, title: encodeURIComponent(permissions.reqResource(req).title) }))
  res.setHeader('x-operation', JSON.stringify({ class: 'read', id: 'openApplication', track: 'openApplication' }))
  // a user visualisation is not validated by the portal owner
  if (reqApplication(req).originSite) res.setHeader('X-Robots-Tag', 'noindex')
  const ownerHeader: { type: string, id: string, department?: string } = { type: permissions.reqResource(req).owner.type, id: permissions.reqResource(req).owner.id }
  if (permissions.reqResource(req).owner.department) ownerHeader.department = permissions.reqResource(req).owner.department
  res.setHeader('x-owner', JSON.stringify(ownerHeader))
  const rawHtml = await fetchHTML(cleanApplicationUrl, targetUrl, isPrivate)

  // anchored on the assignment the contract defines, so that an application merely naming the
  // placeholder elsewhere does not consume the substitution (app-calendar 1.3.0 names it in a
  // comment above the script). Function replacement: the JSON is data, not a $-pattern.
  // < and > are escaped so no title or label can close the script (`</script>`) or the comment
  // an application may have wrapped the assignment in (`-->`); the escapes re-parse identically.
  const applicationJson = JSON.stringify(application).replace(/</g, '\\u003C').replace(/>/g, '\\u003E')
  const document = parse5.parse(rawHtml.replace(/window\.APPLICATION\s*=\s*%APPLICATION%/g, () => `window.APPLICATION=${applicationJson}`))
  const html = document.childNodes.find((c: any) => c.tagName === 'html') as any
  if (!html) throw new Error(req.__('errors.brokenHTML'))

  // data-fair owns the language of the served document: applications are not expected to
  // declare one, and any value they do declare is replaced here, so the attribute always
  // matches the locale actually served. Without it the document has no language at all,
  // which is a WCAG 3.1.1 / RGAA 8.3 failure — and it stays its own document when embedded
  // in a portal iframe, so it cannot inherit the language of the embedding page.
  html.attrs = (html.attrs ?? []).filter((attr: any) => attr.name !== 'lang')
  html.attrs.push({ name: 'lang', value: req.getLocale() })

  const head = html.childNodes.find((c: any) => c.tagName === 'head')
  const body = html.childNodes.find((c: any) => c.tagName === 'body')
  if (!head || !body) throw new Error(req.__('errors.brokenHTML'))

  const pushHeadNode = (node: any, text?: string, prepend = false) => {
    node.parentNode = head
    node.namespaceURI = 'http://www.w3.org/1999/xhtml'
    if (text) {
      const textNode = {
        nodeName: '#text',
        value: text,
        parentNode: node
      }
      node.childNodes = [textNode]
    }
    if (prepend) head.childNodes.unshift(node)
    else head.childNodes.push(node)
  }

  // data-fair owns the title of the served document, for the same reason it owns lang: the
  // <title> an application declares is the name of its model in the catalog — that document
  // is fetched directly from the base application URL when importing it, never through this
  // proxy — not the name of the visualization being served. Leaving it in place titles every
  // page after its model ("Charts" for a chart of sports facilities), which fails WCAG 2.4.2 /
  // RGAA 8.6 as soon as the application is opened on its own instead of embedded in a portal.
  // Every declared title is dropped, not just the first: some applications declare several,
  // one per language (base-applications/service.ts picks between them at import time), and
  // leaving the extras would keep the model name in the document behind the browser's pick.
  head.childNodes = head.childNodes.filter((c: any) => c.tagName !== 'title')
  pushHeadNode({ nodeName: 'title', tagName: 'title', attrs: [] }, application.title)

  // Data-fair generates a manifest per app
  const manifestUrl = new URL(application.exposedUrl).pathname + '/manifest.json'
  const manifest = head.childNodes.find((c: any) => c.attrs && c.attrs.find((a: any) => a.name === 'rel' && a.value === 'manifest'))
  if (manifest) {
    manifest.attrs.find((a: any) => a.name === 'href').value = manifestUrl
  } else {
    pushHeadNode({
      nodeName: 'link',
      tagName: 'link',
      attrs: [
        { name: 'rel', value: 'manifest' },
        { name: 'crossorigin', value: 'use-credentials' },
        { name: 'href', value: manifestUrl }
      ]
    })
  }

  // The theme of the site is loaded by the application from simple-directory (_theme.css and
  // _public.js). data-fair points these references to the hashed and immutable resources, or
  // passes the _t_* parameters of the request through to apply a local override of the theme
  // (other colors for an embedding in an external site, etc.) without the application knowing.
  const themeParams = getThemeParams(req.query)
  const hashes = themeParams.size ? undefined : await getSiteHashes(reqSiteUrl(req))
  let hasPublicInfoScript = false
  for (const node of head.childNodes as any[]) {
    const attrName = node.tagName === 'link' ? 'href' : node.tagName === 'script' ? 'src' : undefined
    const attr = attrName && node.attrs?.find((a: any) => a.name === attrName)
    const resource = matchSiteResource(attr?.value)
    if (!resource) continue
    attr.value = siteResourceHref(resource, hashes, themeParams)
    if (resource === '_public.js') hasPublicInfoScript = true
  }
  // an application that still fetches the site info itself (deprecated siteInfo option of the
  // session) gives precedence to window.__PUBLIC_SITE_INFO, so the override reaches it too
  if (themeParams.size && !hasPublicInfoScript) {
    pushHeadNode({
      nodeName: 'script',
      tagName: 'script',
      attrs: [{ name: 'src', value: siteResourceHref('_public.js', undefined, themeParams) }],
      childNodes: []
    })
  }

  // make sure the referer is available when calling APIs and remote services from inside applications
  pushHeadNode({
    nodeName: 'meta',
    tagName: 'meta',
    attrs: [
      { name: 'name', value: 'referrer' },
      { name: 'content', value: 'same-origin' }
    ]
  })

  // Data-fair manages tracking of original referer
  const referer = req.headers.referer || req.headers.referrer
  let iframeRedirect
  if (referer) {
    const refererUrl = new URL(referer as string)
    const refererDomain = refererUrl.hostname
    const iframeRedirectUrl = new URL(`${reqPublicBaseUrl(req)}${req.originalUrl}`)
    if (refererDomain !== 'localhost' && refererDomain !== iframeRedirectUrl.hostname && refererDomain !== iframeRedirectUrl.searchParams.get('referer')) {
      iframeRedirectUrl.searchParams.set('referer', refererDomain)
      iframeRedirect = iframeRedirectUrl.href
      const { minify } = await import('terser')
      minifiedIframeRedirectSrc = minifiedIframeRedirectSrc || (await minify(iframeRedirectSrc, { toplevel: true, compress: true, mangle: true })).code as string
      const scriptNode = {
        nodeName: 'script',
        tagName: 'script',
        attrs: [{ name: 'type', value: 'text/javascript' }]
      }
      if (req.query['iframe-redirect'] === 'false' || refererUrl.searchParams.get('iframe-redirect') === 'false') {
        debugIframeRedirect('manually disabled iframe redirect', iframeRedirect)
      } else if (req.query['iframe-redirect'] === 'prepend' || refererUrl.searchParams.get('iframe-redirect') === 'prepend') {
        debugIframeRedirect('force prepending iframe redirect script', iframeRedirect)
        pushHeadNode(scriptNode, minifiedIframeRedirectSrc.replaceAll('__IFRAME_REDIRECT__', iframeRedirect), true)
      } else {
        debugIframeRedirect('iframe redirect to include referer domain', iframeRedirect)
        pushHeadNode(scriptNode, minifiedIframeRedirectSrc.replaceAll('__IFRAME_REDIRECT__', iframeRedirect))
      }
    }
  }

  // Data-fair also generates a basic service-workers configuration per app
  pushHeadNode({
    nodeName: 'script',
    tagName: 'script',
    attrs: [{ name: 'type', value: 'text/javascript' }]
  }, await serviceWorkers.register())

  if (req.query['d-frame'] === 'true') {
    if (baseApp.meta['df:sync-state'] === 'true' || baseApp.meta['df:overflow'] === 'true') {
      body.childNodes.push({
        nodeName: 'script',
        tagName: 'script',
        attrs: [
          { name: 'type', value: 'text/javascript' },
          { name: 'src', value: 'https://cdn.jsdelivr.net/npm/@data-fair/frame@0.18/dist/v-iframe-compat/d-frame-content.min.js' }
        ],
        parentNode: body
      })
    }
  } else {
    // add @koumoul/v-iframe/content-window.min.js to support state sync with portals, etc.
    if (baseApp.meta['df:sync-state'] === 'true') {
      body.childNodes.push({
        nodeName: 'script',
        tagName: 'script',
        attrs: [
          { name: 'type', value: 'text/javascript' },
          { name: 'src', value: 'https://cdn.jsdelivr.net/npm/@koumoul/v-iframe@1/content-window.min.js' }
        ],
        parentNode: body
      })
    }

    // add iframe-resizer/js/iframeResizer.contentWindow.min.js to support dynamic resizing of the iframe in portals, etc
    if (baseApp.meta['df:overflow'] === 'true') {
      body.childNodes.push({
        nodeName: 'script',
        tagName: 'script',
        attrs: [
          { name: 'type', value: 'text/javascript' },
          { name: 'src', value: 'https://cdn.jsdelivr.net/npm/iframe-resizer@4/js/iframeResizer.contentWindow.min.js' }
        ]
      })
    }
  }

  // add a brand logo somewhere over the applications
  const hideBrand = (limits && limits.hide_brand && limits.hide_brand.limit) || config.defaultLimits.hideBrand
  if (brandEmbed && !hideBrand) {
    for (const childNode of brandEmbed.childNodes) {
      body.childNodes.push(childNode)
    }
  }

  res.set('cache-control', 'private, max-age=0, must-revalidate')
  res.set('pragma', 'no-cache')
  res.send(parse5.serialize(document))
})

const deprecatedProxy = async (cleanApplicationUrl: string, targetUrl: URL, isPrivate: boolean, req: express.Request, res: express.Response) => {
  // cacheable-lookup's lookup signature is structurally compatible at runtime but its overloads
  // don't unify with Node's LookupFunction type; cast the options to RequestOptions to bridge it
  const options: https.RequestOptions = {
    hostname: targetUrl.hostname,
    port: targetUrl.port,
    protocol: targetUrl.protocol,
    path: targetUrl.pathname + targetUrl.hash + targetUrl.search,
    timeout: config.remoteTimeout,
    lookup: cacheableLookup.lookup as unknown as https.RequestOptions['lookup'],
    // the public agents refuse non public addresses (SSRF protection)
    agent: targetUrl.protocol === 'http:' ? (isPrivate ? privateHttpAgent : httpAgent) : (isPrivate ? privateHttpsAgent : httpsAgent)
  }
  await new Promise<void>((resolve, reject) => {
    const cacheAppReq = (targetUrl.protocol === 'http:' ? http.request : https.request)(options, async (appRes) => {
      try {
        if (appRes.statusCode === 301 || appRes.statusCode === 302) {
          const exposedUrl = (reqApplication(req) as ProxyApplication).exposedUrl
          const location = appRes.headers.location!
            .replace(cleanApplicationUrl, exposedUrl)
            .replace(cleanApplicationUrl.replace('https://', 'http://'), exposedUrl)
            .replace(cleanApplicationUrl.replace('https:', ''), exposedUrl) // for gitlab pages
          res.redirect(location)
          await pump(appRes, res)
          return resolve()
        }

        let contentType = appRes.headers['content-type']
        // force HTML content type as CDN might not respect it
        if (!contentType || targetUrl.pathname.endsWith('.html')) {
          contentType = 'text/html; charset=utf-8'
        }
        res.set('content-type', contentType)

        for (const header of ['content-type', 'content-length', 'pragma', 'cache-control', 'expires', 'last-modified']) {
          if (appRes.headers[header]) res.set(header, appRes.headers[header])
        }
        res.status(appRes.statusCode!)
        await pump(appRes, res)
        return resolve()
      } catch (err) {
        reject(err)
      }
    })
    cacheAppReq.on('error', err => {
      reject(err)
    })
    cacheAppReq.on('error', err => reject(err))
    cacheAppReq.end()
  })
}

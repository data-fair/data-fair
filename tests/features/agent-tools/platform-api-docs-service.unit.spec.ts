/**
 * The fragment cache behind the platform document: conditional GETs, the last good fragment kept
 * through failures, services that never answered listed as errors, and the per-site origin.
 */
import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import path from 'node:path'

process.env.NODE_CONFIG_DIR ??= path.resolve(import.meta.dirname, '../../../api/config')

const { cacheControl, createFragmentCache, platformServices, siteOrigin } = await import('../../../api/src/platform-api-docs/service.ts')
const { mergePlatformDoc } = await import('../../../api/contract/platform-api-docs.ts')

const sdService = { id: 'sd', title: 'Simple Directory', mountPath: '/simple-directory', docPath: '/simple-directory/api/api-docs.json' } as const
const sdUrl = 'http://sd.internal/api/api-docs.json'

const sdDoc = {
  openapi: '3.0.0',
  paths: { '/api/users': { get: { operationId: 'listUsers', security: [], responses: { 200: { description: 'ok' } } } } }
}

type Answer = { status: number, body?: string, etag?: string } | 'network'

/** a fetch answering from a queue, recording the request headers */
const stubFetch = (answers: Answer[]) => {
  const requests: { url: string, headers: Record<string, string> }[] = []
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) })
    const answer = answers.shift()
    if (!answer) throw new Error('no answer left')
    if (answer === 'network') throw new TypeError('fetch failed')
    return new Response(answer.status === 304 ? null : answer.body ?? '', {
      status: answer.status,
      headers: answer.etag ? { etag: answer.etag } : {}
    })
  }) as typeof fetch
  return { fetchFn, requests }
}

let clock = 0
const now = () => new Date(Date.UTC(2026, 9, 19, 12, 0, clock++))

const sdCache = (answers: Answer[]) => {
  const { fetchFn, requests } = stubFetch(answers)
  const cache = createFragmentCache({ services: [{ service: sdService, url: sdUrl }], local: () => undefined, fetch: fetchFn, now })
  return { cache, requests, sd: () => cache.states()[0] }
}

test.describe('platform document fragment cache', () => {
  test('a 304 keeps the prepared fragment', async () => {
    const { cache, requests, sd } = sdCache([{ status: 200, body: JSON.stringify(sdDoc), etag: 'W/"1"' }, { status: 304 }])
    await cache.refresh()
    const first = sd()
    assert.equal(first.status, 'ok')
    assert.ok(first.fragment?.paths['/simple-directory/api/users'])
    await cache.refresh()
    assert.equal(requests[1].headers['if-none-match'], 'W/"1"')
    assert.equal(sd().status, 'ok')
    assert.equal(sd().fragment, first.fragment)
    assert.ok(sd().fetchedAt! > first.fetchedAt!, 'a 304 refreshes fetchedAt')
  })

  test('a failure after a success is stale and keeps the fragment', async () => {
    const { cache, sd } = sdCache([
      { status: 200, body: JSON.stringify(sdDoc), etag: 'W/"1"' },
      { status: 502, body: 'bad gateway' },
      'network',
      { status: 200, body: 'not json' }
    ])
    await cache.refresh()
    const fragment = sd().fragment
    for (let i = 0; i < 3; i++) {
      await cache.refresh()
      assert.equal(sd().status, 'stale')
      assert.ok(sd().error)
      assert.equal(sd().fragment, fragment)
    }
  })

  test('a service that never answered is error and absent from paths', async () => {
    const { cache, sd } = sdCache(['network'])
    await cache.refresh()
    assert.equal(sd().status, 'error')
    assert.ok(sd().error)
    assert.equal(sd().fragment, undefined)
    const doc = mergePlatformDoc('https://site.test', cache.states(), { version: '1', oauth2Description: '' })
    assert.deepEqual(Object.keys(doc.paths), [])
    assert.equal(doc['x-platform'].services[0].status, 'error')
  })

  test('a later success adds it', async () => {
    const { cache, sd } = sdCache([{ status: 500 }, { status: 200, body: JSON.stringify(sdDoc) }])
    await cache.refresh()
    assert.equal(sd().status, 'error')
    await cache.refresh()
    assert.equal(sd().status, 'ok')
    assert.equal(sd().error, undefined)
    const doc = mergePlatformDoc('https://site.test', cache.states(), { version: '1', oauth2Description: '' })
    assert.ok(doc.paths['/simple-directory/api/users'])
  })

  test('a refused document is refused with no fragment, even after a good one', async () => {
    const refused = { ...sdDoc, components: { securitySchemes: { apiKey: { type: 'apiKey', in: 'query', name: 'key' } } } }
    const { cache, sd } = sdCache([{ status: 200, body: JSON.stringify(sdDoc) }, { status: 200, body: JSON.stringify(refused) }])
    await cache.refresh()
    await cache.refresh()
    assert.equal(sd().status, 'refused')
    assert.match(sd().error!, /apiKey/)
    assert.equal(sd().fragment, undefined)
  })

  test('a document that fails to prepare is stale and its ETag is not kept', async () => {
    // valid JSON nested deeper than the copy made while preparing can follow
    const broken = JSON.stringify(sdDoc).replace(/}$/, `,"deep":${'['.repeat(200000)}${']'.repeat(200000)}}`)
    const { cache, requests, sd } = sdCache([
      { status: 200, body: JSON.stringify(sdDoc), etag: 'W/"1"' },
      { status: 200, body: broken, etag: 'W/"2"' },
      { status: 200, body: JSON.stringify(sdDoc), etag: 'W/"1"' }
    ])
    await cache.refresh()
    await cache.refresh()
    assert.equal(sd().status, 'stale')
    assert.ok(sd().error)
    await cache.refresh()
    assert.equal(requests[2].headers['if-none-match'], 'W/"1"', 'the version that failed is not the one asked about')
    assert.equal(sd().status, 'ok')
  })

  test('the in-process document does not wait on a slow service', async () => {
    const datafair = { id: 'datafair', title: 'Data Fair', mountPath: '/data-fair/api/v1', docPath: '/data-fair/api/v1/api-docs.json' } as const
    let answer!: (res: Response) => void
    const fetchFn = (() => new Promise<Response>(resolve => { answer = resolve })) as typeof fetch
    const cache = createFragmentCache({
      services: [{ service: datafair }, { service: sdService, url: sdUrl }],
      local: () => ({ openapi: '3.1.0', paths: { '/ping': { get: { responses: {} } } } }),
      fetch: fetchFn,
      now
    })
    const refreshing = cache.refresh()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(cache.states().map(s => s.status), ['ok', 'error'])
    assert.equal(cacheControl(cache.states()), 'no-store', 'a document missing a service that never answered is not cached')
    answer(new Response(JSON.stringify(sdDoc)))
    await refreshing
    assert.deepEqual(cache.states().map(s => s.status), ['ok', 'ok'])
    assert.equal(cacheControl(cache.states()), 'public, max-age=300')
  })

  test('a service that answered before keeps the document cacheable while it fails', async () => {
    const { cache } = sdCache([{ status: 200, body: JSON.stringify(sdDoc) }, 'network'])
    await cache.refresh()
    await cache.refresh()
    assert.equal(cache.states()[0].status, 'stale')
    assert.equal(cacheControl(cache.states()), 'public, max-age=300')
  })

  test('the in-process document is prepared without fetching', async () => {
    const datafair = { id: 'datafair', title: 'Data Fair', mountPath: '/data-fair/api/v1', docPath: '/data-fair/api/v1/api-docs.json' } as const
    const fetchFn = (async () => { throw new Error('no fetch for the local document') }) as typeof fetch
    const cache = createFragmentCache({ services: [{ service: datafair }], local: () => ({ openapi: '3.1.0', paths: { '/ping': { get: { responses: {} } } } }), fetch: fetchFn, now })
    await cache.refresh()
    assert.equal(cache.states()[0].status, 'ok')
    assert.ok(cache.states()[0].fragment?.paths['/data-fair/api/v1/ping'])
  })

  test('the site origin of another site puts the token URL on that site', () => {
    const origin = siteOrigin('https://other.test/data-fair')
    assert.equal(origin, 'https://other.test')
    assert.equal(siteOrigin('https://main.test/data-fair'), 'https://main.test')
    assert.equal(siteOrigin('https://host.test/sub/data-fair'), 'https://host.test', 'an origin, even below a prefix')
    const doc = mergePlatformDoc(origin, [], { version: '1', oauth2Description: '' })
    assert.equal(doc.components.securitySchemes.oauth2.flows.clientCredentials.tokenUrl, 'https://other.test/simple-directory/api/auth/nhi-token')
    assert.equal(doc.servers[0].url, 'https://other.test')
  })

  test('platformServices', () => {
    const services = platformServices({ publicUrl: 'https://main.test/data-fair', directoryUrl: 'https://main.test/simple-directory', privateDirectoryUrl: null, privateMetricsUrl: null })
    assert.deepEqual(services.map(s => s.service.id), ['datafair', 'sd'])
    assert.equal(services[0].url, undefined)
    assert.equal(services[0].service.mountPath, '/data-fair/api/v1')
    assert.equal(services[0].service.docPath, '/data-fair/api/v1/api-docs.json')
    assert.equal(services[1].url, 'https://main.test/simple-directory/api/api-docs.json')
    assert.equal(services[1].service.mountPath, '/simple-directory')

    const internal = platformServices({ publicUrl: 'https://main.test/data-fair', directoryUrl: 'https://main.test/simple-directory', privateDirectoryUrl: 'http://sd:8080', privateMetricsUrl: 'http://metrics:8080', privateEventsUrl: 'http://events:8080' })
    assert.deepEqual(internal.map(s => s.service.id), ['datafair', 'sd', 'metrics', 'events'])
    assert.equal(internal[1].url, 'http://sd:8080/api/api-docs.json')
    assert.equal(internal[2].url, 'http://metrics:8080/api/api-docs.json')
    assert.equal(internal[2].service.mountPath, '/metrics/api')
    assert.equal(internal[2].service.docPath, '/metrics/api/api-docs.json')
    assert.equal(internal[3].url, 'http://events:8080/api/api-docs.json')
    assert.equal(internal[3].service.mountPath, '/events/api')

    const withRegistry = platformServices({ publicUrl: 'https://main.test/data-fair', directoryUrl: 'https://main.test/simple-directory', privateRegistryUrl: 'http://registry:8080' })
    assert.deepEqual(withRegistry.map(s => s.service.id), ['datafair', 'sd', 'registry'])
    assert.equal(withRegistry[2].url, 'http://registry:8080/api/v1/api-docs.json')
    assert.equal(withRegistry[2].service.mountPath, '/registry/api/v1')
    assert.equal(withRegistry[2].service.docPath, '/registry/api/v1/api-docs.json')

    const withPortals = platformServices({ publicUrl: 'https://main.test/data-fair', directoryUrl: 'https://main.test/simple-directory', privatePortalsManagerUrl: 'http://portals-manager:8080' })
    assert.deepEqual(withPortals.map(s => s.service.id), ['datafair', 'sd', 'portals'])
    assert.equal(withPortals[2].url, 'http://portals-manager:8080/api/api-docs.json')
    assert.equal(withPortals[2].service.mountPath, '/portals-manager/api')
    assert.equal(withPortals[2].service.docPath, '/portals-manager/api/api-docs.json')

    const withProcessings = platformServices({ publicUrl: 'https://main.test/data-fair', directoryUrl: 'https://main.test/simple-directory', privateProcessingsUrl: 'http://processings:8080' })
    assert.deepEqual(withProcessings.map(s => s.service.id), ['datafair', 'sd', 'processings'])
    assert.equal(withProcessings[2].url, 'http://processings:8080/api/v1/api-docs.json')
    assert.equal(withProcessings[2].service.mountPath, '/processings/api/v1')
    assert.equal(withProcessings[2].service.docPath, '/processings/api/v1/api-docs.json')

    const withCatalogs = platformServices({ publicUrl: 'https://main.test/data-fair', directoryUrl: 'https://main.test/simple-directory', privateCatalogsUrl: 'http://catalogs:8080' })
    assert.deepEqual(withCatalogs.map(s => s.service.id), ['datafair', 'sd', 'catalogs'])
    assert.deepEqual(withCatalogs[2], {
      service: { id: 'catalogs', title: 'Catalogs', mountPath: '/catalogs/api', docPath: '/catalogs/api/api-docs.json' },
      url: 'http://catalogs:8080/api/api-docs.json'
    })
  })

  test('platformServices adds the extra API docs after the services of the platform', () => {
    const cfg = { publicUrl: 'https://main.test/data-fair', directoryUrl: 'https://main.test/simple-directory', privateEventsUrl: 'http://events:8080' }
    const extra = { id: 'helpdesk', title: 'Helpdesk', mountPath: '/helpdesk/api', url: 'http://helpdesk:8080/helpdesk/api/api-docs.json' }
    const services = platformServices({ ...cfg, extraApiDocs: [extra] })
    assert.deepEqual(services.map(s => s.service.id), ['datafair', 'sd', 'events', 'helpdesk'])
    assert.deepEqual(services[3], {
      service: { id: 'helpdesk', title: 'Helpdesk', mountPath: '/helpdesk/api', docPath: '/helpdesk/api/api-docs.json' },
      url: 'http://helpdesk:8080/helpdesk/api/api-docs.json'
    })

    assert.throws(() => platformServices({ ...cfg, extraApiDocs: [{ ...extra, id: 'events' }] }), /extraApiDocs.*"events"/)
    assert.throws(() => platformServices({ ...cfg, extraApiDocs: [extra, extra] }), /extraApiDocs.*"helpdesk"/)
  })
})

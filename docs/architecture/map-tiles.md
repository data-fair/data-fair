# Map base layer & tileserver

## Where the base map comes from

Dataset maps (UI map components under `ui/src/components/dataset/map/`)
render a MapLibre base layer whose style URL comes from the `map.style`
config key (`api/config/default.mjs`), shipped to the SPA through
`api/src/ui-config.ts` as `$uiConfig.map`.

- A value starting with `./` is resolved against the **site root**:
  `useMapStyle()` (`ui/src/components/dataset/map/use-map-style.ts`) rewrites
  it to `${$siteUrl}/...`. The default is
  `./tileserver/styles/klokantech-basic/style.json`.
- An absolute URL is used as is.

**Convention:** every environment that needs mapping capabilities runs the
`data-fair/tileserver` service (a full member of the stack, fed by the
`data-fair/registry`) and exposes it at the same-origin `/tileserver` path on
every mapped domain. data-fair itself has no tileserver URL configuration.

`map.beforeLayer` names the style layer before which data layers are
inserted (default `poi_label`).

## Legacy compatibility redirect

Historically the tileserver was consumed as a *remote service*
(`tileserver-koumoul`, seeded from config, pointing at
`https://koumoul.com/s/tileserver`) through the generic remote-service proxy.
Older deployed map applications (e.g. infos-territoires) still build
`{apiUrl}/remote-services/tileserver-koumoul/proxy/styles/<name>/style.json`
from their stored configurations.

A dedicated route in `api/src/remote-services/router.js` answers
`GET /api/v1/remote-services/tileserver-koumoul/proxy/*` with a **302** to
`{sitePath}/tileserver/*` — the publication site's path prefix (empty on
domain-rooted sites) followed by the tileserver path, query string
preserved, `Cache-Control: public, max-age=3600` — consistent with the UI
resolving `map.style` against the site root. It is registered before the
generic proxy handler, needs no Mongo document, and skips rate limiting. The
`remote-services` documents themselves were deleted by the
`api/upgrade/6.16.1/remove-tileserver-remote-service.ts` upgrade script, and
`init()` no longer supports config entries without an OpenAPI `url`.

**When can the redirect be removed?** Once stored application configurations
no longer produce `/remote-services/tileserver-koumoul/proxy/...` URLs — i.e.
when legacy map applications have been updated to target `/tileserver`
directly and their deployed configs re-saved, or when traffic logs show the
redirect is no longer hit.

## The MapLibre worker (build coupling)

From MapLibre 6 the library no longer inlines its web worker. It resolves the
worker from its own `import.meta.url`, expecting `maplibre-gl-worker.mjs` as a
sibling — under a bundler that resolves next to *our* chunk, where the file is
not, so the URL must be set explicitly. Two pieces make that work, and both are
load-bearing:

- `ui/src/components/dataset/map/maplibre-worker.ts` calls `setWorkerUrl()` with
  a `?worker&url` import. The `worker` part (not a plain `?url`) is what makes
  Vite bundle the worker together with the `maplibre-gl-shared` chunk it
  imports. Import this module for its side effect wherever a `Map` is
  constructed — currently `use-map.ts` and `dataset-map-bounds.vue`.
- `worker: { format: 'es' }` in `ui/vite.config.ts`. Vite's default worker
  format is iife, which serves MapLibre's ESM worker as a classic script;
  MapLibre starts it with `new Worker(url, { type: 'module' })`, and the
  mismatch fails with `Cannot use import statement outside a module`.

The failure mode in both cases is the same and easy to misread: the map canvas
appears, the base style renders, and **no vector tiles ever load** — tile
parsing happens in the worker. Check the browser console, not the network tab.

The CSP allows this via `worker-src 'self' blob:` (from
`@data-fair/lib-express`). The worker URL is same-origin, so the `blob:` part is
no longer needed by data-fair itself; MapLibre 5 needed it for the inline worker
blob it used to create, which is also why `config.CSP_NONCE` used to be set.

## Category coloring & legend (`?category=`)

The map previews (`/dataset/{id}/map` and `/embed/dataset/{id}/map`) accept a
`category=<field key>` query param: the field's values are fetched from
`GET /datasets/{id}/values-labels/{field}` (alphabetical, capped at 12 + an
"Other" bucket), each value gets a color from a theme-derived palette
(`ui/src/components/dataset/map/category.ts` — hue rotation from the theme
primary + 3:1 contrast alignment), the field is added to the vector-tile
`select` so it lands in tile feature properties, and the layers switch to
MapLibre `['match', …]` paint expressions. A legend overlay lists the values;
clicking an entry toggles a `<field>_in` filter through the standard URL-synced
filter params. Ineligible fields (dates, multivalued, geometry, calculated,
`x-cardinality` > 50) degrade to the uncategorized map plus a warning chip.

This is the first of the "simple preview params" family (flat, documented
query params usable from portal iframes and AI-agent links — no JSON configs).

## Density and prepared tiles

A vector tile reads at most `elasticsearch.maxPageSize` (10,000) features. With `neighbors` sampling,
the default, a tile over `maxPageSize / 20` features also counts its 8 neighbours (9 counts) and is
thinned out in proportion to the densest of them, so it can be sampled under 10,000 features too. These
dense tiles cost the most Elasticsearch time: they drain the anonymous compute budget
(`load-management.md` §4) and lead to 429s on dense maps. Tiles prepared at index time (`vtPrepare`
capability of a geometry column, zoom ≤ `tiles.vtPrepareMaxZoom`) use `max` sampling: no counts, up
to 10,000 features a tile (fuller, not always complete), and a tile reads the small pieces cut at
indexing instead of whole geometries, a gain on heavy geometries whatever the density. The density
and the vertices of each dataset say which datasets would gain from them.

**Density** (`_geoDensity`, internal, never in API responses). One Elasticsearch request, a
`geotile_grid` on `_geopoint` per zoom of `[6, 8, 10, 12]` (`api/src/datasets/utils/geo-density.ts`).
Per zoom: `maxCount`, the features of the densest tile, and `saturatedTiles`, the tiles over
`maxPageSize`. At most `count / maxPageSize` tiles can be saturated, so the aggregation asks for that
many buckets only. `rank` (saturated tiles at zoom ≤ 10, plus the densest zoom 10 tile as a fraction)
and `rankAll` (every zoom) are the sort keys of the admin view. Approximations, fine for a ranking: a
polygon counts once, in the tile of its point; tile counts merged from shards can be slightly low.

- **When**: at finalize, after the bbox, best effort (a failure keeps the previous value). A partial
  REST finalize skips it while the stored density is fresh: computed less than a day ago, on a line
  count within 10% of the current one (`densityIsFresh`).
- **Cost** (measured on 2M clustered points, 1 shard, idle ES 8.19): about 0.1 s per zoom, 0.4 s for
  the four, i.e. about 0.2 s of ES time per million documents; one dense tile as served today took
  0.15 s on the same index. Bounded by a 10 s timeout, partial results allowed.
- **Backfill**: the upgrade script `api/upgrade/6.24.2/flag-geo-density.ts` flags the finalized
  geolocated datasets without density (`_needsGeoDensity`). The drain task `computeGeoDensity`
  computes them, `maxConcurrency: 1` per worker process, and clears the flag even on failure (the
  contract of the search index drain).

**Vertices** (`_geoVertices`: avg, max). Counted on `_geoshape` by `IndexStream` during a full indexing
only (a fresh index). The lines of a REST dataset are partial updates of its index: a REST dataset
gets them at its next reindex.

**Admin view**: the "Density of vector tiles" section of `/admin/elasticsearch`
(`listGeoDensity`, `api/src/admin/service.ts`):

- *candidates*: a geometry column without `vtPrepare`, and saturated tiles at zoom ≤ 10 (fuller tiles)
  or an average of `HEAVY_GEOMETRY_VERTICES` (100) vertices or more (lighter geometries, whatever the
  line count), by `rank` then average vertices. Activate the capability on the geometry column, then
  reindex. Vertices are known after a full indexing only, so a REST dataset is a heavy-geometry
  candidate after its next reindex.
- *not helped*: saturated tiles that prepared tiles would not fill, by `rankAll`: lat/lon points (no
  geometry column to prepare), or saturation above zoom 10 only. This list sizes the need preparation
  leaves open.
- the number of datasets still waiting for the backfill.

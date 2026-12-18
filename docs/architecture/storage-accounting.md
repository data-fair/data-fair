# Storage accounting

A dataset's storage consumption is tracked as **two independent metrics**, each backing its own
quota (`config.defaultLimits.totalStorage` / `totalIndexed`, checked in
`api/src/datasets/utils/storage.ts` `checkStorage`, enforced account-wide via the `store_bytes` /
`indexed_bytes` limit keys — `api/src/limits/service.ts`, `api/src/limits/router.ts`):

- **`store_bytes`** — physical footprint: every byte data-fair actually stores for the dataset.
  Sum of the data-file sizes (original/normalized/full-file — `dataFiles(dataset)`), the REST
  collection's `$collStats` storage size (+ its revisions collection, if history is enabled), the
  attachments directory, and the metadata-attachments directory.
- **`indexed_bytes`** — a **CSV-export-equivalent** size of the data that actually lands in
  Elasticsearch: "if you exported this dataset to CSV right now, how many bytes would that be."
  It is not a physical size (nothing is stored in that shape) — it exists so datasets are billed
  for what they make queryable, independent of the physical encoding (BSON/mongo overhead for
  REST, extended-file JSON/geometry overhead for extensions, etc.).

Both live on `Dataset.storage` (`{ size, indexed: { size, parts }, attachments, … }`, computed by
`storage()` in `api/src/datasets/utils/storage.ts`) and are re-aggregated per-owner into the
`store_bytes` / `indexed_bytes` limit consumption by `updateTotalStorage` (`storage.ts` ≈ line
190).

## The CSV-equivalent formula

`_bytes` is **defined as the byte length of the row the default CSV export emits for the line** —
`/lines?format=csv` with no `select`, `,` delimiter, `\n` newline — header row and BOM excluded.
So for a whole dataset, `indexed_bytes` = size of the full CSV download minus its 3-byte BOM and
its header line (`tests/features/datasets/storage-line-bytes.api.spec.ts` asserts exactly that
against a real export).

Rather than re-implementing the serializer's rules, the stamp **runs the export's own code**
(`api/src/datasets/es/operations.ts`):

- `lineBytesSpec(dataset)` — once per `IndexStream`: compiles the export's row serializer
  (`getCsvSerializer` from `csv-jit.ts`, same column selection as `compileForRequest` in
  `outputs.ts`: every schema property without `x-calculated`, so `_i`, `_updatedAt`, `_geopoint`,
  `_rand`, `_attachment_url`, `_ext_x.error` and friends are excluded; extension output columns are
  included) with `header: false, bom: false`, plus the export's flatten helper (`getFlattenNoCache`,
  which moves nested extension values such as `_ext_geo.lat` to flat keys and joins `separator`
  arrays). Both are compiled **without their memo caches**: those are keyed on
  `(id, finalizedAt)`, and at index time the schema being indexed can differ from the one a
  previous read or reindex cached under the same key.
- `lineBytes(item, spec)` — per line: `Buffer.byteLength(spec.row(spec.flatten({ ...item })))`.
  The shallow copy matters: flatten mutates its input, and the item goes on to Elasticsearch as-is.
  When the schema has no nested key and no separator column, flatten would be the identity
  (`isFlattenIdentity` in `flatten.ts`, derived from the same statement generator as the compiled
  flatten), so `spec.flatten` is `null` and the line is serialized directly, copy skipped.

The consequences of "same serializer" are exactly the CSV conventions: strings are always quoted
(`+2` bytes) with embedded `"` doubled, booleans are `1`/`0`, numbers are `String(v)`, null or
missing values are empty cells, multi-valued columns are joined with their separator then quoted,
object values are `JSON.stringify`ed then quoted if needed, `\0` characters are stripped, and each
line ends with one newline.

```
schema: name (string), nb (integer), flag (boolean), tags (string, separator ';'),
        _ext_geo.lat / _ext_geo.lon (number), _i / _updatedAt / _ext_geo.error (x-calculated)
lineBytes({ name: 'a"b', nb: 12, flag: true, tags: ['x', 'y'], _ext_geo: { lat: 1.5, lon: 48, error: 'boom' }, _i: 4 })
  = byteLength('"a""b",12,1,"x;y",1.5,48\n') = 25
```

(worked examples, including multi-byte UTF-8 and the no-mutation guarantee, in
`tests/features/datasets/es/line-bytes.unit.spec.ts`).

**Where it's stamped.** `api/src/datasets/es/index-stream.ts` (`IndexStream.transformPromise`,
the plain-insert branch — not the `updateMode` `doc`-patch branch, not the delete branch) computes
`item._bytes = lineBytes(item, this.lineBytesSpec)` **after** `applyCalculations(item)`, so
extension/calculated fields already present at insert time are reflected. This path is exercised
both by the batch reindex worker and by `commitLines` (`api/src/datasets/utils/rest.ts`, the
real-time single-line REST write-then-read-after-write path).

**Only into an index that maps it** (`stampBytes` option of `IndexStream`, mandatory so every
caller decides). Index mappings are `dynamic: strict`: a document carrying `_bytes` is rejected
whole by an index built before the field existed. A full reindex always targets a fresh index and
stamps; a partial REST sync (worker `_needsIndexing` pass, `commitLines`) targets the existing
index and stamps **iff the dataset is marked `_esLineBytes`** — exactly the datasets whose current
index was built by stamping code (see below), and the only ones whose sum is read anyway. This
gating is what 6.18.0 lacked: it stamped unconditionally, every single-line write into a
pre-6.18.0 REST index was rejected, and the bulk stream then swallowed the rejection (HTTP 200,
line marked as indexed in mongo, stale or missing in `/lines`; the lines lost that way are only
recovered by a full reindex of the dataset, which is the manual remedy chosen over an upgrade
script — the Elasticsearch admin page lists the REST datasets still on such an index, section
`restDatasetsWithoutLineBytes` of `/api/v1/admin/elasticsearch/diagnose`, with a reindex button). `IndexStream` no longer re-emits a rejected line — its `_needsIndexing` flag survives and
`commitLines` answers 500 + journal error instead of 200 (see
`tests/features/datasets/rest/rest-datasets-legacy-index.api.spec.ts`).

`_bytes` is mapped in `buildIndexMappings` (`operations.ts` ≈ line 542) as
`{ type: 'integer', index: false }` — aggregatable via doc_values, never searched.

## Why a per-doc `_bytes` + sum, not a maintained counter

The obvious alternative — keep a running `indexed_bytes` counter on the dataset, incremented by
each write's delta — was rejected because the REST→ES sync is **at-least-once**, not
exactly-once:

- REST writes flag the affected Mongo line with `_needsIndexing: true`
  (`api/src/datasets/utils/rest.ts` `applyTransactions` ≈ line 463); the batch indexing worker
  (`api/src/workers/batch-processor/index-lines.ts`) selects docs by that flag
  (`restDatasetsUtils.readStreams(dataset, { _needsIndexing: true }, …)`) and only clears it
  (`MarkIndexedStream`, `rest.ts` ≈ lines 1438-1492) once the ES bulk response confirms the doc
  was indexed — and only if the doc's `_updatedAt` hasn't changed since (an optimistic check; a
  concurrent edit just leaves `_needsIndexing` set for the next pass).
- The worker loop itself is a Mongo status-field poll, not an acked queue
  (`api/src/workers/index.ts`): a crash or a shutdown mid-task marks the task `'interrupted'` and
  simply returns — no rollback, the dataset is picked up again on the next cycle.
- **Re-indexing the same doc is idempotent**: the ES bulk op is `index` (full replace) on the
  Mongo doc's own stable `_id` (`index-stream.ts` ≈ line 87), so writing it twice converges to the
  same `_source`/`_bytes`. **A re-applied byte-delta is not** — replaying "add N bytes" after a
  crash double-counts, and there is no cheap way to make a delta idempotent against an
  at-least-once delivery without per-line bookkeeping that costs more than just re-summing.

Instead `esUtils.sumBytes` (`api/src/datasets/es/sum-bytes.ts`) sums `_bytes` with a `sum`
aggregation over the dataset's live index/alias (`size: 0, aggs: { bytes: { sum: { field:
'_bytes' } } } }`, bounded by `config.elasticsearch.searchTimeout` and
`allow_partial_search_results: false`). The sum is trusted **optimistically**: once
`_esLineBytes` is on, whatever the aggregation returns is the indexed size — there is no
per-doc coverage verification (see the rolling-deploy caveat below for the accepted
consequence). `sumBytes` returns `null` (caller keeps its legacy-computed value) only when
the sum cannot be computed at all, **without exception-based control flow**: a missing
index/alias — e.g. the transient window mid-rebuild — is searched with
`ignore_unavailable: true` and detected as `_shards.total === 0` (an existing index has ≥ 1 shard
even when empty, so a legitimate empty sum of 0 is not confused with "no index"). Contexts that
have no ES client at all don't reach `sumBytes` in the first place: the files-processor worker
pool (Mongo only, never ES — its analyze-csv / analyze-geojson / normalize tasks all call
`updateStorage`) declares this explicitly by passing `esUnavailable: true` in
`UpdateStorageOptions`, and `storage()` then skips the sum and keeps the legacy computation. The
remaining `try/catch` is only a last-resort guarantee that storage accounting never crashes on
an ES anomaly; anything it catches — including a forgotten `esUnavailable` in some future
ES-less context — is unexpected and reported via `log.error`. The sum is a **pure function
of current index state**: it is automatically correct after any sequence of
writes/crashes/retries, self-healing on the next reindex with no reconciliation logic needed.

## The organic `_esLineBytes` transition

Summing `_bytes` is only trustworthy once **every** doc in the index carries it — which is only
guaranteed right after a full index rebuild done by code that stamps it. So the CSV-equivalent
metric is adopted per-dataset, not globally:

- `api/src/workers/batch-processor/index-lines.ts` sets `result._esLineBytes = true`
  **only** in the full-reindex branch — i.e. when `partialUpdate` (`dataset._partialRestStatus ===
  'updated' | 'extended'`, ≈ line 48) is false, right after the whole index has been rebuilt
  through `IndexStream` and the alias switched. The REST partial-update branch (existing index,
  only `_needsIndexing` docs re-synced) never sets it — those docs already get accurate `_bytes`
  from the same `IndexStream`, but older docs in that same index might predate the feature, so the
  *sum* isn't trustworthy until the next full rebuild.
- `_esLineBytes` is a private marker on `DatasetInternal` (`api/types/dataset/index.ts` ≈ line
  52), stripped from every public dataset payload by `clean()`
  (`api/src/datasets/utils/index.ts` ≈ line 208) alongside the other `_es*` housekeeping flags.
- `storage()` (`api/src/datasets/utils/storage.ts` ≈ lines 136-145) branches on it: if
  `dataset._esLineBytes` and the dataset isn't virtual, `storage.indexed = { size:
  await esUtils.sumBytes(dataset), parts: ['lines'] }` — replacing whatever the legacy computation
  above it set (data-file size for file datasets, `$collStats` size for REST collections). If the
  sum comes back `null` (index unavailable) — or the calling context
  declared `esUnavailable` (see above) — this run **keeps the legacy-computed value** instead of
  failing the whole storage update.
- Until a dataset's first full reindex under the new code, it silently keeps the legacy
  proxy (physical file size, or REST collection storage size) as its `indexed` figure. Every
  dataset converges to the CSV-equivalent metric on its next natural full reindex (schema change,
  republish, source-file replacement, …) — no migration script, no backfill.
- **Rolling-deploy caveat**: during a rollout, a worker replica still running the pre-feature
  image can complete a full reindex without stamping `_bytes` and without setting
  `_esLineBytes` (that code doesn't exist in its binary) on a dataset that wasn't marked yet. This
  is harmless and self-corrects: the dataset simply stays on the legacy `indexed` value until *its*
  next full reindex, whenever that is triggered — accepted as a transient, unbounded-but-rare
  delay, not a correctness bug.
- **Rolling-deploy caveat, marker-set-at-creation windows**: some paths set `_esLineBytes` directly
  instead of waiting for a stamping full reindex, because the index is trivially fully stamped at
  the moment the marker is set (e.g. `api/src/datasets/routes/write.ts` sets it on REST dataset
  creation, and `deleteAllLines` in `api/src/datasets/utils/rest.ts` on its fresh index, right after
  the API pod builds the index empty — vacuously true with zero docs). During a rollout this marker can outlive its invariant: a REST dataset created by a new
  API pod gets `_esLineBytes = true` on its empty index, but the *first* batch of lines is then
  indexed by an old worker replica (`api/src/workers/batch-processor/index-lines.ts`) that doesn't
  stamp `_bytes`; symmetrically, a draft fully rebuilt by an old worker and then validated
  (`datasetService.validateDraft`) onto an already-marked dataset promotes an unstamped index under
  a marker that says it's stamped. Either way the symptom would be the same: `sumBytes` summing an
  index where some docs carry `_bytes` and others don't, under-counting `indexed_bytes`.
  This is **accepted**: pod version mismatches during a rolling deploy are not managed here (or
  anywhere else in the app) — a per-request coverage verification would tax every storage update
  forever to guard an ephemeral deploy window. The exposure is bounded to datasets whose index
  was (re)built during the deploy itself, and any full reindex of an affected dataset converges
  and repairs it, since a full reindex re-stamps every doc through the same `IndexStream` path.
  Since the stamp is gated on the marker, the same window has a second, louder face: an index
  rebuilt by an old worker under a marker that says it's stamped does not *map* `_bytes`, so
  single-line writes into it are rejected (500 + journal error, line kept flagged) until that
  full reindex.
- Virtual datasets never take this path (`storage()` guards `!isVirtualDataset(dataset)`): they
  have no index of their own lines, so their `indexed` size stays the existing
  proportional-to-descendants `master-data` computation.

`'lines'` was added to the `storage.indexed.parts` enum (`api/types/dataset/schema.js` ≈ line
325, alongside `collection`/`original-file`/`normalized-file`/`full-file`/`attachments`/
`master-data`) and labelled in the UI (`ui/src/components/storage/storage-details.vue`: fr
*"lignes indexées (équivalent CSV)"*, en *"indexed lines (CSV equivalent)"*).

The attachments contribution (`storage.indexed.size += attachments.size`, `parts.push
('attachments')`) is computed **after** this branch and applies in both regimes — legacy or
CSV-equivalent, a dataset with an indexed `DigitalDocument` column always adds its attachments'
physical size on top.

## Not a sizing input for shards

`indexed_bytes` is a billing metric, not the weight of the index: on geo datasets the physical
index (`_geoshape`, `_vt_prepared`, ...) can weigh much more than its CSV equivalent (2.4x on the
RPG). The reverse also happens: attachments count at their file size, far above what the index keeps
of them. Shard counts therefore take the larger of `storage.indexed.size` (the only figure on a first
indexing) and the physical `pri.store.size`. `initDatasetIndex` and the `ShardingRecommended`
diagnostic share this formula (`recommendedNbShards`), otherwise the warning would survive every
reindex. The price is that a dataset replaced by a much smaller file keeps the old shard count until
the warning's reindex, since the previous index still counts in the rebuild. The same care applies to
`_cat/indices` segment counts: `segments.count` includes replicas, `pri.segments.count` does not.

## Consequences

- **Indexed values shrink** for REST datasets (CSV-equivalent line size vs. raw MongoDB/BSON
  storage size, which carries index and storage-engine overhead) and for extended datasets
  (CSV-equivalent size of only the counted, non-calculated columns vs. the full extended-file
  size, which includes every calculated/internal column and the source encoding's overhead). Both
  regimes still add attachments on top identically, so that part of `indexed_bytes` is unchanged.
- **Eventual consistency**: `indexed_bytes` for a given dataset can lag behind its true
  CSV-equivalent size until the next full reindex (pre-`_esLineBytes` datasets), and even once
  converged, the sum reflects whatever `_bytes` values are currently in the index — a delta
  between "line just written to Mongo" and "line indexed and `_bytes` computed" always exists,
  the same latency the rest of the read/index pipeline already has.
- No dataset is ever double-counted or under-quota-enforced by this: on any read of the sum-based
  value, the underlying data is what's actually in Elasticsearch right now.

## Virtual datasets

A virtual dataset stores nothing: `store_bytes` is 0 and it counts 1 in `nb_datasets` like any
dataset. Its `indexed_bytes` bills the data of other accounts it exposes, computed by `storage()`
from the physical descendants resolved by `descendants()` (`api/src/datasets/utils/virtual.ts`):

| Physical descendant of the virtual dataset | Indexed volume counted |
|---|---|
| Owned by the same account (`owner.type` + `owner.id`, departments ignored) | 0 |
| Owned by another account whose grant to the virtual dataset's owner says `all` | 0 |
| Owned by another account whose grant lists it, or a virtual dataset on the path to it | 0 |
| Otherwise | the exposed part of its indexed size |

- Grants live in the root settings of the giving account, `freeVirtualDatasets: [{ id, name, all, datasets }]`,
  one item per receiving organization, written by a superadmin only. The grant read is the one of the
  owner of the physical descendant: a grant of an intermediate account does not cover the data of a
  third account it exposes.
- The exposed part is `indexed.size * exposed lines / lines of the descendant`, the exposed lines
  being counted in ES with the filters of the virtual dataset and of the intermediate virtual
  datasets on the billed paths (union of the paths). A descendant without `count` (never indexed,
  or empty) bills 0.
- The "Virtual datasets creation" box (`masterData.virtualDatasets.active`) is only enforced when a
  child of another account is added (`assertAddedChildrenOpen`): unchecking it later keeps the
  existing virtual datasets working and billed. It does not change the billing.
- The sources selectors (`GET /datasets?masterData=virtualDatasets|standardSchema`) list the
  datasets with the box of the owner account, of the organizations in `masterData.shareOrgs`, and
  those a superadmin made `masterData.visibleToAll`. The list does not restrict what the API
  accepts: a readable dataset with the box outside of it can still be used, and is billed. A grant
  does not make datasets visible.
- A change of a grant sets every virtual dataset of the receiving organization back to `indexed`:
  their finalization recomputes the storage and cascades to their own parents.
- `api/scripts/virtual-datasets-storage.ts` recomputes every virtual dataset (dry run by default)
  and lists the direct children of another account without the box.

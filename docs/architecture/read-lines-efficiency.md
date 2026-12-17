# `/lines` read efficiency — the choices and why

The dataset `/lines` endpoint is the API's hottest path — its main consumers are pure API clients reading
our clients' datasets (embedded apps and maps come on top). This document records the design choices that
keep it efficient, including what was **rejected**, so none of it gets re-litigated. Raw measurements live
in `benchmark/results/streaming-*.md` and `benchmark/results/compiled-serializer.md`.

**The problem being solved:** the historical path parsed the whole ES `_search` response into objects, ran
a per-hit transform into a second object graph, then serialized everything — peak ≈ 4–5× the payload, with
the transient graph promoted to old-gen. Production symptom: high RSS + GC at ~19% of CPU. The symptom is
**peak memory and GC**, not throughput — V8's `JSON.parse`/`JSON.stringify` is near-optimal on total bytes
(the parser bake-off and a Rust prototype both lost to it, see the table below); the win comes from never
holding all N objects at once.

## The central choice: stream the source, not the response

Streaming the HTTP *output* (`res.write`, headers first) was rejected: it cannot carry the `Link: next`
header (the `search_after` cursor is the last hit's `sort` — CSV's only pagination signal, used by the UI
download loop) nor a content-derived ETag (ours is weak-format, `W/"…"` — see BodyAccumulator). Instead the **source and the processing stream, and the fully-determined
body is then written out sequentially**:

- ES is read with `asStream` + an incremental hits splitter, so the raw response is never held whole;
- each row is serialized on the fly and the transformed object discarded — only the serialized bytes
  accumulate (flat allocations that die young, no old-gen graph);
- the complete body is determined before the first byte: every HTTP semantic (`Link` + body `next`, the
  weak content-derived ETag, `Content-Length`, `304`, HEAD, exact key order) is preserved with **zero
  observable change**.

The assemble-then-send contract needs the body fully *determined*, not *contiguous* — so the accumulated
~64 KB parts are never `Buffer.concat`'d (except tiny bodies: at or below one flush threshold the parts
collapse to a single part, one write on the dominant small page — the exact pre-refactor profile).
`BodyAccumulator.finish()` returns `{ parts, length, etag }` (the sha1 was fed incrementally per part;
`Content-Length` is the sum; the parts array is consumed destructively by the send — ownership moves) and
`sendPreparedParts` (`lines-pipeline.ts`) hands the parts to `res.endParts` (installed by
`res.throttleEnd`, `rate-limiting.ts`), which pipes a `Readable` over a shifting generator through the
SAME `res.throttle()` bandwidth Transform the raw-download routes use — no bespoke write loop: the pipe
provides the backpressure, `res.throttle` the token bucket + send-slot queue-full teardown, the streams'
high-water marks bound read-ahead to ~1 MB, and the generator's `shift()` releases each part as the pipe
pulls it. Together they keep the whole pre-refactor wire contract: the charset suffix `res.send(string)`
used to append, `req.fresh` → 304 (delegated back to express's `res.send` with an empty chunk), HEAD,
explicit `Content-Length`, and — previously the wrapped `res.end`'s job, not `res.send`'s — the
bandwidth throttling. The old 2×-body concat transient is gone **and memory decreases during the send**
instead of pinning ~1× body for the duration of a slow-client throttled download (the prod heap
profile's "transient assemble-then-send body/Buffer" spike, ~1.2 GB external).

One teardown subtlety (a post-release prod incident): the client can disconnect while the body is still
being *assembled*, so `res` may already be destroyed when `res.endParts` runs — and on node ≥ 24
`pipeline()` into a closed stream throws `ERR_STREAM_UNABLE_TO_PIPE` *synchronously*, bypassing its
callback. Unhandled, that both surfaced as internal errors and permanently leaked the send slot
`res.throttle()` had just acquired (the Throttle is never wired, so the `'close'` that releases the slot
never fires) — after `maxPendingSends` aborted requests the client's bucket was saturated and the
queue-full guard tore down every later response. `res.endParts` therefore drops the parts up front when
`res` is already destroyed/closed/ended, and wraps the `pipeline()` call to destroy the throttle (freeing
the slot) on any residual synchronous throw (e.g. the queue-full teardown returns an already-destroyed
stream). Pinned by `rate-limiting-end-parts.unit.spec.ts`, which drives the real middleware.

Peak drops to ~1× the payload at assembly time, decaying during the send. Going lower would require true
output streaming, i.e. giving up the response contract — the deliberate trade is to stop at ~1×. That ~1×
is not left to `maxPageSize` alone: the ES bytes of the pages in progress are counted against a per-process
budget (see "The bytes budget" below), so the sum over concurrent requests is bounded too. The budget counts
the **ES response bytes read** (what the hits cost on the wire, the unit the chunks are planned in), not the
heap those bytes become once parsed and serialized, nor the assembled output parts: it is a proportional
guard calibrated against the process memory, not an exact accounting.

Because the buffered↔streamed choice cannot change any client-visible output, it was first shipped behind a
flag (`experimental.streamReadLines`, with a non-prod `?_stream=true` opt-in for tests) so the rollout could
be a staging memory/GC measurement rather than a behavior gate. That measurement passed and the flag was
retired (2026-07): eligible formats now always read the streamed source. There is **no size threshold** —
the splitter overhead is negligible for small responses, so eligible requests always stream.

## The streamed source

- **Splitter** (`es/hits-splitter.ts`, the only custom-parsing surface, its scan native in
  `native-utils/src/hits.rs`): slices the byte stream into a prefix (through `"hits":[` — located with a
  string/depth-aware scan; an unexpected envelope fails loudly), the hits, and a tail. **The envelope is
  never parsed incrementally**: prefix ends `[`, tail starts `]`, so `JSON.parse(prefix + tail)` at end of
  consumption recovers the whole skeleton (`hits.total`, `aggregations`, …) with an empty hits array.
  The Rust `HitScanner` writes the boundaries it finds in each part (where the hits array opens and
  closes, hit starts and ends) into an `Int32Array` the JS side reuses: no copy in, no allocation out.
  Its state (inside a string, after a backslash, brace depth, partial `hits` key) carries across parts.
  String contents are skipped with an inline look at their first 16 bytes, then `memchr`; the gaps
  between strings the same way. **No hit byte is copied**: each hit reaches the consumer as pieces,
  views on the parts read from the socket (a hit spanning parts comes as one piece per part, the last
  flagged complete). On 16 MiB chunks in 64 KB parts (`benchmark/src/micro/raw-chunk-scan.bench.ts`):
  1.2 ms with 25 KB rows, 2.7 ms with 6 KB rows, 11 ms with narrow 1.3 KB rows, about 2.4× faster than
  the JS splitter it replaced (which also copied every hit spanning two parts). Strings are most of the
  bytes, and skipping them is where the speed comes from: a byte-by-byte state machine in Rust measured
  slower than the JS version that skipped strings with `Buffer.indexOf`.
- **Batched parse** (`es/hits-stream.ts`): complete hit slices accumulate to ~20 KB, then one
  `Buffer.concat` + one `JSON.parse` yields the batch as a bulk — amortizes per-parse overhead (CPU flat
  ~4–100 KB, degrades past ~256 KB per the threshold sweep) while keeping peak at one batch of bytes.
- **Nothing is consumed at creation and nothing needs `total` before the hits are drained** — the
  `LinesSource` interface is just `{ hits: AsyncIterable<bulk>, tail(), destroy?() }` and consumers read
  `total` from `tail().hits.total?.value`. This matters: `after=` pages and `count=false` set
  `track_total_hits:false`, so ES omits `hits.total`; any "wait until total is known" step would silently
  buffer those responses whole (a first iteration did exactly that).
- **Hot-loop discipline**: bulks (not per-hit async steps — thousands of microtasks saved per page),
  synchronous per-row serializers inside one shared `consumeHits` loop (500-row `setImmediate` yield),
  byte-assembly in the config-free `lines-body.ts` so the output contract is unit-testable without config.

Both sources flow through the **same single pipeline per format** — the source is the only difference, so
byte-parity holds by construction (the buffered source still backs an unrecognized `format` value, which
falls through to json output as it always did). Parity is enforced by a 120-seed fuzz
(`lines-stream-parity.unit.spec.ts`), and a live api suite (`stream-read-lines.api.spec.ts`) pins the
streamed path's full response contract, including `count=false`/`after=` pages and the error path. During
the flag-gated rollout, a `FORCE_STREAM=1` harness pushed every api suite through the streamed source; it
caught a real bug static review missed — `_attachment_url` must be rewritten at the **top** of
`prepareResultItem`, before derived fields (thumbnails) consume it — and was removed with the flag once
streaming became the only mode.

## Hidden pagination

A page of 10000 rows of a wide dataset can weigh hundreds of MB as one ES response, held by the
coordinating node, the transport and the process at once, and a few such concurrent requests were enough to
saturate memory. The API still serves one page per request (same `Link`, `next`, ETag: the contract above is
untouched), but reads it from ES in **chunks of bounded byte size** chained behind the scenes
(`es/chunked-source.ts`, planning in the config-free `es/chunk-plan.ts`):

- **The chunk rule.** The first chunk is sized from an estimate of a hit's weight (`estimateHitBytes`): the
  dataset's stored indexed bytes per row (a csv-equivalent count, [storage accounting](storage-accounting.md)),
  plus the hit envelope and, per selected key, the key and its punctuation, the whole doubled. It holds as
  many rows as fit in `chunkBytes` by that estimate, never fewer than 1000 (also the first chunk when
  nothing is stored, and for virtual datasets), so a page of 1000 rows or fewer is always one request, and
  a page of small rows (a dense vector tile, `size=10000` of a narrow table) usually is too. The estimate
  errs on the small side: a selection narrower than the whole row, or an average above the rows read, only
  costs an extra chunk; rows read much wider than the dataset's average make a larger first response, never
  larger than the unchunked page would have been. Each next chunk is sized from the bytes
  per row measured on the previous one, to weigh about `elasticsearch.chunkBytes` (`ES_CHUNK_BYTES`, 16 MiB
  by default), never fewer than 100 rows nor more than the rows left. Chunks chain with `search_after` (the
  last hit's `sort`). They stop when the page is complete or a chunk returns fewer rows than asked.
- **Only the first chunk carries the envelope.** Later chunks are sent with `track_total_hits: false` and
  without `aggs`; `total`, aggregations and the rest of the envelope come from the first one.
- **Collapse is the exception.** ES 7.17 refuses `collapse` with `search_after` unless the sort is the
  collapse field alone ("Cannot use [collapse] in conjunction with [search_after] unless the search is sorted
  on the same field"), and `/lines` always adds a tie-breaker to the sort. A collapsed query therefore chains
  by offset from the start of the page (`from = pageFrom + rowsRead`), which stays within `maxPageSize`
  because `from + size` already does for the page.
- **One deadline per page.** `searchTimeout` bounds the whole page, not each chunk: a timer aborts the chunk
  in progress (its response stream is destroyed, body read included), and each chunk request gets what
  remains of the deadline as its ES `timeout` and `requestTimeout`. Requests queued behind the connection
  cap (load-management.md §5) spend that same deadline. An expired deadline is a `504`, like a slow
  single request. A chunk keeps the client's retries (connection errors, 502/503/504, never a timeout),
  within the same deadline.
- **Errors.** The first chunk is opened before the source is returned, so its failure is an ordinary error
  of the call, mapped by `manageESError`. Later chunks of a streamed source fail while the pipeline consumes
  hits, outside that mapping, so the source maps them itself (`mapError`). The raw chunk reads
  (`searchRawChunks`) are read whole before the call returns: every failure of theirs rejects the call and
  goes through the route's single `manageESError`. Either way an ES error keeps its status, the deadline is
  a `504` (a `TimeoutError`), a client abort a quiet `499` (an `AbortError`). A refusal of the budget stops
  the chain and is rethrown as is, never mapped. As
  everywhere on this path, nothing is written before the body is complete, so the client sees a clean
  error, never a truncated page.
- **Consistency without a point-in-time.** Each chunk sees the index as it is when it runs, exactly like a
  client following `next` today: a write between two chunks can shift rows (one shown twice or missed).
  Accepted rather than holding a point-in-time search context per request.
- **The workers get chunk lists, as the parts read.** The formats rendered by a worker from raw bytes
  (tiles, shp, wkt, xlsx/ods) read through `searchRawChunks`, which returns one decoded response per
  chunk, as the parts the socket handed over (`Buffer[][]`). The main thread only feeds them to the
  splitter for the chunk's stats (hits counted, the last hit's pieces kept for its `sort`); each part is
  transferred as is and the worker assembles each response and concatenates their hits
  (`parseRawEsResponses`). The first response is kept whole for `hits.total`, aggregations and the
  pagination values, the next ones contribute only their hits. Nothing is concatenated on the main
  thread, whose CPU on a large xlsx page is back at the single-read level. One full GC of the main heap
  per chunk remains during the read (external memory, short pauses, about +0.6 s of GC helper CPU per
  250 MB page): its trigger is per ES request, not identified (`benchmark/INVESTIGATIONS.md` §18).
- **Other readers.** `iterHits` (`es/iter-hits.ts`) and the ODS export loop, which page through ES with
  `search_after` themselves, size each request the same way (`iterRequestSize`: the first at their maximum,
  then from the previous response's bytes per row) through `searchBuffered` `iterHits` bills each request to the compute
  budget (`timedEsCall`), the ODS export does not (load-management.md §4).

The slow-query hint of `/lines` (`buildQueryHints`, from `esSearchDurationMs`) measures the time until the
source is returned, so for a chunked page it covers **the opening of the first chunk only**, not the whole
read: a page slow on its later chunks does not trigger the hint.

### The bytes budget

`es/read-budget.ts` holds one counter per process: the ES bytes read by the pages in progress, added chunk
by chunk and released when the response closes (sent, failed or abandoned). It never waits; it refuses
(with `READ_BYTES_BLOCKING=true`, see below for the default):

- over the **process budget** (`readBytesBudget`, `READ_BYTES_BUDGET`): `503` with `Retry-After: 10` and its
  message as body (an exposed error: a 5xx body is otherwise empty in production). The
  check runs at admission, before the first chunk (a saturated process opens no ES request), and again as
  each chunk is counted;
- over the **per-page cap** (`readBytesMaxPage`, `READ_BYTES_MAX_PAGE`, half the budget by default): `400`,
  since a retry of the same request would fail identically; the message tells the client to ask fewer
  lines or fewer columns.

An xlsx or ods page builds its whole workbook in memory, about 18 times its ES bytes (`SHEET_WEIGHT`: a
250 MB page took the process to about 4.6 GB). One workbook is built at a time per process (the
results2sheet worker has one thread): a sheet page waiting for it holds only its raw bytes, counted once
in the budget. Its own cap leaves room for one workbook in the half of the memory outside the default
budget: memory / 2 / 18, about 100 MB of ES bytes on a 3.5 GiB pod. It depends on the memory only, not on
`READ_BYTES_*`. Its `400` also points to the csv format. A streamed workbook writer would remove this cap.

Two gauges, reset at each scrape, keep the spikes between scrapes: `df_read_bytes_held_peak` and
`df_read_bytes_page_peak{kind="lines"|"sheet"}` (the largest page).

By default (`readBytesBlocking: false`) the two limits refuse nothing: they keep their real thresholds
but serve the pages. A page that would be refused is counted in `df_read_bytes_refused_total` with
`enforced="false"`, and its bytes leave the budget as a refused page's would, so the counts and the held
bytes follow what enforcement would do. `READ_BYTES_BLOCKING=true` enforces them, once those counts show
the thresholds fit the deployment. The sheet cap always refuses: past it, the workbook risks the process.

By default the budget is half of the memory the process may use: the cgroup limit when there is one, else the
host's memory (`process.constrainedMemory()` reports 0 or a huge value when unconstrained, so it is capped by
`os.totalmem()`). The refusals are not ES errors: they are marked `readBudget`, bypass `manageESError` and
are counted by `df_read_bytes_refused_total{reason="budget"|"page"}`, not by `df_es_errors_total`. The right
values for a deployment come from its capacity model, not from this document.

## Doc values for narrow reads

For a narrow select, the ES fetch phase dominates a page: each hit's stored fields (`_id`, `_source`) are
loaded from a compressed block, about 9 µs per hit whatever the select (a 10,000-row page of two columns:
~95 ms of ES time, the same with `_source: false` as long as `_id` is loaded). The doc values, column
oriented, answer the same values about ten times faster. A streamed compact-json or csv page whose columns
allow it is read with `stored_fields: "_none_"` + `docvalue_fields` (`es/doc-values.ts`, decided in
`chunkedSearchSource`), and `prepareResultItem` builds its row from `hit.fields`, each value unwrapped from
its array.

Measured on ES 7.17, 10,000-row page, median ES time: 97 → 9 ms (2 columns, sorted on a keyword), 104 →
14 ms (6 columns), 137 → 74 ms (30 columns: the gain shrinks as the `"k":[v]` response grows, the total
time is then about even). Through the API, a 2-column page went from 2.25 s to 0.85 s on a dev stack.

The rows must not change, and doc values give the same value as `_source` only for some columns (checked
on every row of two indices, 53 columns):

- **same**: long, double, boolean, a keyword under `ignore_above`, a `format: date` column (stored as
  `YYYY-MM-DD`) read with the format `yyyy-MM-dd`;
- **different, so the read keeps `_source`**: a date-time (doc values are UTC epochs: the offset kept in
  `_source` is lost), a keyword with values over `ignore_above` (no doc value: an empty cell), a
  multi-valued column (sorted and deduplicated), text-only, geo and wildcard columns (`_attachment_url`),
  `_id`, a column without doc values (`values: false`).

A keyword column qualifies only from the `_esIgnoredKeywordFields` of the last finalize, on a `finalized`
dataset that is not editable: a line write can add a long value at any time, and the flag waits for the next
finalize (plus the 30 s of the memoized dataset in each process). A file dataset keeps a smaller window: its
new index is live at finalize, and a process may read it with the previous flag for up to 30 s. That only
matters if the new file brings values over 200 characters to a column that had none.
Derived fields that need more than the doc values (`thumbnail`, `highlight`, `html`, `wkt`, a geo
distance) and virtual datasets (their children's mappings may differ) keep `_source`.

**Only compact-json and csv**: the keys of `hit.fields` follow the request, those of `_source` the stored
line, and json writes each row object as is (`JSON.stringify(item)`), so its key order, and with it its bytes,
would change. compact-json (`rowValues(columns, item)`) and csv (the compiled serializer) place values
by column. The 120-seed parity fuzz has a doc values arm (`lines-stream-parity.unit.spec.ts`: same bytes
from `fields` hits in request order as from `_source` hits), and `stream-read-lines.api.spec.ts` compares
compact-json and csv with json on a live index. `df_lines_docvalues_reads_total` counts the pages read this way.

## Per-format routing

- **json / compact-json / csv / geojson → streamed source** (always on). Each hit maps independently to output; geojson's
  `bbox` is a separate `bboxAgg` that runs concurrently with hit consumption; csv rows go through the same
  compiled serializer as the buffered export.
- **pbf tiles, shp, wkt, xlsx / ods → zero-copy raw-buffer-to-worker** (always
  on, byte-identical). These render/serialize whole pages, so the main thread used to parse ES and either
  run the serialization itself (wkt: one monolithic `geojsonToWKT`, ~220ms at 10k polygons) or
  structured-clone a big object graph across the thread boundary (tiles/shp: the geojson; sheets: the
  prepared rows array, 38–234ms at 10k rows). Now `searchRawChunks` keeps the raw bytes (the parts of each chunk's response, see below) and
  transfers each part's own ArrayBuffer (`utils/worker-transfer.ts`; copy only for parts sharing theirs),
  and the worker assembles the transferred bytes — the main thread does no parse, no per-row prep and no
  clone. Two flavors of the `_attachment_url` question: shp/tiles are *gated off* requests selecting it
  (their geojson build can't rewrite it → buffered fallback), while the sheet worker runs the full
  `prepareResultItem` with `ctx.rewriteAttachmentUrl = true` — the same shared-function contract the
  streamed json/csv/geojson modes rely on (pinned by `sheet-zero-copy.unit.spec.ts` /
  `wkt-zero-copy.unit.spec.ts`). Workers that report page pagination (wkt, sheets) return
  `count + lastHitSort` so read.ts emits the exact `Link` header the buffered path produced.
- **Tiles: what their read adds** (`TileRead` in `es/search-stream.ts`). Every tile goes through the raw
  chunks, but for the two cases above that stay buffered (a collapse, a select of `_attachment_url`: one
  page, rendered from the geometries).
  - *`sampling=max`* (the default of a dataset with prepared tiles) fills the tile from up to 4 pages of
    `size` rows. The chain reads them as one page of 4 × `size` rows in which no request asks for more
    than `size` (elasticsearch refuses a request past its result window). The bytes are counted in the
    read budget like any page; the former cap of 10 MB of hits between two pages is gone.
  - *Prepared tiles* (`vtPrepare`, up to `tiles.vtPrepareMaxZoom`): each hit comes with the tile prepared
    for its line at index time, and the worker puts them together without rendering
    (`encodePreparedTile`). `utils/prepared-tiles.ts` holds the whole contract: how the tiles are written
    with a line, asked for and read back. Two layouts of `_vt_prepared`, by generation of the index
    (`_indexShape.vtPreparedByKey`, stamped when an index is built): by key, an object that is not indexed
    and from which source filtering returns the one key asked for; and the legacy list, from which a
    script picks the tile, which makes elasticsearch build each stored line in memory. In both, the query
    also keeps only the lines that have the tile asked for (a `term` on its key): a geometry too small
    for a zoom has no tile there, and without the filter a tile at such a zoom read pages of lines to
    find nothing in them. A legacy index is
    never rebuilt for it: it keeps being written and read in its layout until its next full indexing
    (the writers of lines pass the shape of the index they write to, like `stampBytes`). A virtual dataset
    is by key only when all its children are; otherwise both ways are asked for and each hit answers in
    its own. Measures: `benchmark/INVESTIGATIONS.md` §20.

## compact-json

The format's contract (the numbered rules a consumer relies on, compatibility, how the
tests enforce it): [compact-json.md](compact-json.md). This section is about the send path.

`format=compact-json` is one JSON document, line-oriented: line 1 opens the envelope (`{`, plus `"total":N,`
when ES counted exactly) and ends with `"columns":`, line 2 is `[…],"rows":[` (`columns`: the plain field keys
of the row positions, from `utils/compact-json.ts`, on their own line so they line up with the values); then one compact array row per line; then a last line that closes the rows and carries the
keys known only at the end (`next`, an estimated `total` with `meta.totalMarginPct`, `totalCollapse`,
`meta`). Bodies are about half the size of `json` (keys are not repeated per row).

Send path (`streamCompactJson` in `routes/lines-pipeline.ts`): the source, the per-hit `prepareResultItem`
and the ~64 KB part batching (`PartBatcher`, shared with `BodyAccumulator`) are those of `streamJson`; only
the end differs. Lines 1 and 2 are written once the first hit is in hand (the exact `total` comes from the first ES
chunk's prefix, `LinesSource.head`). The response starts with the first complete part (status 200, headers,
`res.streamParts()`, which takes the send slot then, not at the first hit), or at the end for a page smaller
than one part; then each part goes to `res.streamParts()` as soon as it is complete:
same bandwidth token bucket and send-slot queue as `res.endParts`, but the producer is never slowed, so ES
is still consumed at its own speed. There is no hash pass, no `Content-Length`, no `Link` header and no
content-derived ETag; the pre-query `finalizedAt` 304 and the `?finalizedAt=` caching still apply. A
throttled client still holds about 1× its page in the send queue (the page is smaller); without those
headers, moving the pacing out of this process later makes data-fair's memory independent of the page
size, which is why the contract does not promise them.

Errors: before the first part is sent, a clean HTTP error as for the other formats (the rows batched so far
are dropped). After it, the error is logged (`compact-json-interrupted`, counted in `df_internal_error`,
whatever its status) since the error handler never sees it, and the response is destroyed without its last
line nor final chunk: nothing is written about the error, the body is not valid JSON and a consumer treats
it as a 500. Through nginx the truncation reaches the client (the transfer ends without the last chunk)
and a truncated response is not stored in the cache. A browser then rejects the read of the body
(`TypeError: network error`). `agent_text=true` is refused (400).
Metrics: mode `streamed-output`, bytes from `res.locals.streamedBytes` since there is no `Content-Length`.

### Reading recipes

The reader and the in-memory shapes of the rows live in the shared lib,
`@data-fair/lib-utils/compact-json/*`: its
[README](https://github.com/data-fair/lib/blob/main/packages/utils/compact-json/README.md) describes the
streamed reader `readCompactJson`, the whole-text `iterateCompactJson`, and the shapes a
client can hold the rows in (row arrays, row arrays behind an accessor class), with the measured memory and time of
the alternatives studied (columnar, interned strings). The format is a convenience, never a requirement: it reads with any JSON parser.

What is specific to data-fair's UI:

- The large CSV export (`dataset-download-results.vue`) does not use compact-json: it chains the
  `format=csv` pages by their `Link` header and writes their bytes. CSV is already the densest format, a
  client-side serializer pays only for a format the server cannot chain (a GeoJSON export, capped at
  10,000 rows today, would be built from compact-json pages).
- The dataset table (`composables/dataset/lines.ts`) reads its small pages (40 rows) with
  `res.json()`: a page is used only once complete, and the stream's fixed
  per-page cost (decoder pipe, async reads, one `JSON.parse` per row) showed in the table's search time
  under CPU throttling. It holds each row array behind the lib's accessor class (`rowClass`, one class per
  page) as `raw`: objects rebuilt from the arrays retained about twice the memory of `format=json` objects.
  `raw` has no own keys: code that enumerates or copies a row calls `rowToObject(raw)`
  (`composables/dataset/compact-rows.ts`). A page whose columns the accessor class refuses (a column named
  `toJSON`) falls back to plain objects for that page, decided once per page. A cut body rejects
  the read: the page fails like any failed request.
- The table does not use the lazy recipe (the page's text and its line offsets, a row parsed when shown:
  the lib's README, shapes section): its pages are small and every row of a page is rendered.

Measured and not recommended: a hand-written scanner (no faster than `JSON.parse`, no less memory),
batched `JSON.parse` of several lines (slower).

## Errors and limits

Everything resolves **before the first byte is written** (compact-json aside, see above): an ES non-200, a transform throw, or a
mid-stream read error becomes a clean HTTP error with no partial body. Any error while iterating destroys the source stream
(`LinesSource.destroy`) so the ES transport connection is released; client abort destroys it via the
`esAbortContext` signal. Bandwidth throttling (`res.throttleEnd()`) and all caching layers (pre-query
`finalizedAt` 304, `?finalizedAt=` cache, ETag 304) apply identically to both sources. Gzip from ES is
piped through `createGunzip` (asStream bypasses auto-decompression).

## Rejected and shelved (measured — do not re-litigate)

| Idea | Verdict | Why (record) |
|---|---|---|
| Stream the HTTP response | **Rejected** | Loses `Link: next` + the content-derived ETag — the response contract is worth more than the last ~1× of peak. This rejection is about streaming *while consuming ES* (headers before the body is known); writing the assembled parts sequentially **after** the body is fully determined (`sendPreparedParts`, 2026-07) keeps every header byte-identical and does not contradict it — it refines it. The rejection protects the existing contract of json/csv/geojson: `format=compact-json` (2026-12) streams its response, but as a separate contract a client opts into, designed without those headers from the start (see [compact-json](#compact-json)). |
| Streaming/SIMD JSON parsers (`@streamparser/json`, `jsonparse`, `stream-json`, `simdjson`) | **Negative** | V8 allocates least and is fastest on total bytes — `benchmark/results/streaming-parse-bakeoff.md`. Total-bytes was the wrong axis; peak-live was the right one (same code, opposite conclusion). |
| Rust napi hot path | **Negative** | v1 ~2.3× slower; `serde_json::Value` can't beat V8. Rust pays where it returns offsets, not objects: the hit scanner (`native-utils`) does. |
| Compiled fused `(hit)→jsonString` serializer | **Shelved** | ~1.41× on the plain slice only; rich requests are dominated by `marked`/`sanitize-html` — `benchmark/results/compiled-serializer.md`. |
| Size threshold for streaming (500 KB content-length gate, `streamReadLinesMinBytes`) | **Dropped** | The gate was designed for the earlier streamed-*output* model, where streaming a response also changed its HTTP semantics — small responses were spared that plus streaming's *relative* CPU tax (~1.0–1.3× fat rows … ~2.7–4× tiny rows, `benchmark/results/streaming-threshold-sweep.md`). The assemble-then-send pivot removed the semantics difference entirely, and the only responses a threshold can exempt are small ones — where the absolute overhead is negligible. The relative tax on *large* tiny-row responses exists with or without a gate (it's the memory-for-CPU trade itself; CPU was watched in the staging measurement). No gate also means one single code path per format now that the flag is retired. |
| Synthetic pre-query ETag (skip ES on `If-None-Match`) | **Shelved** | The pre-query `finalizedAt`/`Last-Modified` 304 already covers most of it. |
| xlsx zero-copy worker | **Done (2026-07)** | Un-shelved by the stall audit: the rows-array clone measured 38–234ms of main-thread stall per export. Shipped as raw-buffer + in-worker `prepareResultItem` (not `aoa`-transfer): the worker parses the transferred ES bytes and preps rows itself, so the per-row cost leaves the loop too. |
| pbf `max`/vtPrepared zero-copy | **Done (2026-12)** | Rejected in 2026-07 because the `after` pagination needed the parsed last hit of each page. The chunked read has since read that hit's `sort` from the raw bytes (the splitter), so these tiles take the same path as the others. |

## Key modules

`es/hits-splitter.ts` · `es/hits-stream.ts` · `es/search-stream.ts` (`openEsSearch`, the one low-level opener, shared by
`chunkedSearchSource`, `searchRawChunks` and `iterHits`'s `searchBuffered`) · `es/chunked-source.ts` ·
`es/chunk-plan.ts` · `es/read-budget.ts` · `es/iter-hits.ts` · `es/metrics.ts` · `es/pool-metrics.ts` · `routes/lines-source.ts` · `routes/lines-pipeline.ts` ·
`routes/lines-body.ts` · `utils/worker-transfer.ts` · `routes/read.ts` (`readLines` mode selection) ·
`native-utils/src/hits.rs` (the scan of the splitter).

## Monitoring

Two Prometheus metrics (`misc/utils/observe.ts`), plus the chunk and budget signals listed after them and in load-management.md §7, track detailed `/lines` usage — how much traffic actually
goes through an optimized path, per format, in requests and in bytes:

- `df_read_lines_total{format, mode, status}` — request counter. `format` is normalized to a bounded set
  (`json`/`csv`/`geojson`/`xlsx`/`ods`/`wkt`/`shp`/`pbf`/`other`); `mode` is the **outcome** of mode
  selection: `streamed` (asStream source), `raw-worker` (zero-copy tile/shp), `cache` (vt-cache hit, no ES
  query), `buffered` (the non-optimized baseline); `status` is the class (`2xx`…`5xx`).
- `df_lines_chunks` — histogram of the number of ES chunks read per chunked page (1 for any page of 1000 rows
  or fewer, observed when the chain completes), the direct view of how many pages are actually large.
- `df_read_lines_bytes{format, mode}` — histogram of successful response body sizes (Content-Length set by
  `res.send`), buckets 10 KB → 50 MB with a 500 KB edge (the once-considered streaming threshold), so the
  share of large reads — the population the streamed source exists for — is directly visible.

Durations per format remain on `df_req_step_seconds{routeName="…/lines?format=…", step}`. Grafana: row
« Lectures de données (/lines) » in the koumoul dashboard (`infrastructure/manifests/misc/grafana-koumoul.yaml`).

## Rollout (done)

The streamed source shipped behind `experimental.streamReadLines` (default off). Staging then ran with the
flag on: RSS / heap / GC overhead / event-loop lag were measured under representative large responses
(`/cpu-profile`, `/heap-profile`) and improved without a latency regression — the `df_read_lines_*` metrics
above gave the before/after view per mode. The flag was retired (2026-07): json/csv/geojson always stream;
the buffered search remains only for the ineligible formats listed in the per-format routing above.

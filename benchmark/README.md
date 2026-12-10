# data-fair benchmark

An Elasticsearch query evaluation harness for data-fair. Measures per-query ES cost on
large, realistically-shaped datasets and runs A/B comparisons of query variants.

See [`INVESTIGATIONS.md`](./INVESTIGATIONS.md) for the follow-up backlog.

## Setup

From the repository root, in separate terminals:

    npm run test-deps      # mongo, elasticsearch, simple-directory, ...
    npm run dev-benchmark  # API server + worker, benchmark config (relaxed limits)

The harness auto-discovers the dev environment from the repo `.env` (`DEV_HOST`,
`NGINX_PORT`, `ES_PORT`). Override with the `BENCHMARK_URL`, `BENCHMARK_DIRECTORY_URL`
and `BENCHMARK_ES_NODES` environment variables if needed.

## Commands

    # Seed datasets (idempotent; first multi-million-row seed is slow)
    npm run benchmark -- seed --preset=small
    npm run benchmark -- seed --preset=tall --rows=5000000
    npm run benchmark -- seed --preset=wide-text --shards=3

    # Raw-ES A/B experiments (--rows runs against a smaller seeding)
    npm run benchmark -- experiment --name=track-total-hits --profile
    npm run benchmark -- experiment --name=search-catchall:wide-q --cold
    npm run benchmark -- experiment --name=all --runs=20

    # End-to-end data-fair API query
    npm run benchmark -- query --dataset=bench-tall --params="q=analyse&size=20" --runs=10

    # Autocannon throughput test
    npm run benchmark -- throughput --duration=30 --connections=20

Presets: `small` (1k rows), `tall` (2M, for track_total_hits), `wide-text` (300k, ~40
text columns), `mixed` (500k, all types). Experiments: `track-total-hits:*`,
`search-catchall:wide-q`, `min-should-match:wide-q`, `complete-ranking:*` (self-built
index — runs with `--no-seed`, no API needed), and more — see `src/experiments.ts`.

## `_msearch` parity

Every data-fair read is a `_msearch` of one search (`api/src/datasets/es/msearch.ts`). `src/es-msearch-parity.ts`
checks on a real node that it behaves as the direct `_search`: results, errors, timeouts, cancellation on client
disconnect, request cache, retries, tasks and latency. It seeds and deletes its own `parity-*` indices; the
command to start an ES 7.17 node is in its header.

    node --experimental-strip-types src/es-msearch-parity.ts --node=http://localhost:19217

Exits with 1 when a result or an error differs. On 7.17.28 (2026-12-10): no difference; a 503 is tried 4 times
directly and once through `_msearch`; latency within 0.03 ms at p50.

## UI table harness

A/B of the dataset table UI (`ui/src/components/dataset/table/`) between a base ref and
the working tree. Both are production builds served on the running dev stack. In the
browser, a Playwright route answers the build's files from disk and lets API and config
requests through, so only the bundle differs. `ui/dist` is never written.

Prerequisites:
- the dev stack is up (`npm run dev`);
- a finalized dataset to measure, passed with `--dataset=<id>`. Results are only comparable
  between runs on the same data. The scenarios expect a wide and long table that stresses the
  rendering, for example:
  - about 50 columns, mixing the kinds the table renders differently: short and long strings
    (several hundred characters), low-cardinality strings, integers, decimals, dates,
    date-times, booleans, URLs and multi-valued strings (with a separator);
  - about 10,000 rows, so the scroll scenario keeps fetching pages;
  - a search word (`--search`, default `Rennes`) present in a minority of the rows (a few
    percent), so a search narrows the results.
- an account that can read it, passed with `--email`, `--password` and optionally `--org`
  (the active organization). The harness signs in with it in each browser context. Without
  `--email` the dataset is read anonymously and must be public. Keep a dev dataset private:
  the test suites run against the same API and count every dataset a user can read.

Open `/data-fair/embed/dataset/<id>/table` in a dev session for a manual look at the same table.

    npm run benchmark -- ui-table --dataset=<id> --email=<account> --password=<pwd> --org=<org> --base=master   # all scenarios, ~10 minutes
    npm run benchmark -- ui-table --dataset=<id> --email=<account> --password=<pwd> --scenarios=hover,search --runs=3   # targeted, a few minutes

Scenarios:
- `load`: navigation until the first rows are drawn;
- `scroll`: about 400 rows in 40 wheel steps, settling after each one;
- `search`;
- `header-menu`: open and close 10 column menus;
- `hover`: a 10×10 block of cells.

The browser is headless Chromium at 1920×1080, with the CPU slowed 4× (`--no-throttle`
disables it). Each variant gets 5 runs (`--runs`), alternated with the other variant, each
in a fresh context. `--headed` shows the browser.

Reading the report: one table per scenario, with absolute values for both variants.
- Timing values (`*Ms`, `heapMB`) are flagged `slower` or `faster` only when the two
  min–max ranges don't overlap and the medians differ by more than 10%. `heapMB` is read
  after a forced garbage collection.
- Structural values (`domNodes`, `renderedRows`, `linesRequests`) are flagged `changed`
  on any difference, and `unstable` when they vary within one variant. That points to
  nondeterminism, in the table or in a scenario.

Read the absolute values even when nothing is flagged. A structural `changed` can also
reveal a functional change: losing the hover buttons shows up as fewer `domNodes` in
`hover`.

Limits:
- Both variants run with the stack's `uiConfig`, which comes from the current tree.
- The base build is cached by commit SHA in `benchmark/.cache/`. It runs `npm ci` in a
  temporary worktree when the base lockfile differs from the current one.
- `taskMs` (all main-thread work) is much larger than script + layout + style on this
  table, so paint and rasterisation probably dominate. These run in software in headless
  Chromium, so treat paint-heavy differences with care.

## Large pages

Measures how many concurrent 10,000-row pages a coordinating-only Elasticsearch node with a 1 GB heap
holds, on ES 7.17 and 8.19, with a page read in one request (`single`) or in `search_after` chunks
(`chunks-500`, `chunks-1000`, `chunks-2000`, `chunks-bytes`). It runs its own two-node clusters
(containers `bench-lp-*`, network `bench-lp-net`), independent of the dev stack.

    npm --prefix benchmark run large-pages -- up --es=8.19 [--data-heap=8g]
    npm --prefix benchmark run large-pages -- load --es=8.19 [--row-bytes=6000,25000] [--rows=50000]
    npm --prefix benchmark run large-pages -- run --es=8.19 [--row-bytes=...] [--variants=single,chunks-1000] [--concurrency=1,2,4,8,16] [--runs=3]
    npm --prefix benchmark run large-pages -- down --es=8.19

- One ES version up at a time (ports 29271 for 7.17, 29281 for 8.19). Always finish with `down`:
  it removes the containers; nothing else is touched.
- The data node needs `--data-heap` of RAM (default 8g, `up` only: `up` records it and a reset of the cluster by `run` reuses it); use a smaller one on a small host.
- Time: the full matrix on ES 8.19 takes about 45 minutes on a laptop, ES 7.17 longer (more failed levels and cluster resets).
- RAM: the data heap (default 8 GB) + 1 GB of coordinating heap + container overhead + the client; about 11 GB free is recommended with the defaults.
- Each line of the console log is timestamped (UTC); a run lost to a dead or hung node records the container state and whether its logs show an `OutOfMemoryError` (the `notes` of the report).
- `load` stores the measured size per document in `results/.large-pages-state.json` (ignored by git),
  which `run` reads back. `run` recreates and reloads the cluster after an out-of-memory, and a
  variant's ladder stops after its first failed level.
- Results are appended to `results/large-pages-<date>.md`.

### End to end

The same pages read through data-fair itself (hidden pagination, connection cap, bytes budget): a
dedicated data-fair process (`NODE_ENV=benchmark`, its own mongo db, its own api and observer ports)
pointed at the benchmark cluster with `ES_NODES=["http://localhost:29271"]`, `ES_OPTIONS` (the
connection cap), `ES_CHUNK_BYTES` and `READ_BYTES_BUDGET`. Start it with `npm run dev-benchmark-prof`
(no nodemon) next to the dev environment, which keeps running; it is ready when `/api/v1/ping` answers.

    BENCHMARK_URL=http://<DEV_HOST>:<api port> npm --prefix benchmark run large-pages -- e2e-seed --es=7.17 --row-bytes=25000 --rows=20000
    BENCHMARK_URL=http://<DEV_HOST>:<api port> E2E_OBSERVER_URL=http://localhost:<observer port> \
      npm --prefix benchmark run large-pages -- e2e-run --es=7.17 --row-bytes=25000 --concurrency=16,32,64,128 --runs=3 \
      [--size=10000] [--format=json] --label=<connections> --budget=<READ_BYTES_BUDGET>

- `e2e-seed` creates the REST datasets `lp-e2e-<size>` (history off) from the same rows, without their
  `_` keys; it skips a dataset that already has its rows indexed.
- Each run scrapes the process's `/metrics` just before and just after (nothing else may scrape it:
  `df_es_pool_peak` resets on collect), samples the coordination node, reads N identical pages, then
  checks both containers and the process. Outcomes: `ok`, `timeouts` (504), `shed` (503, the bytes
  budget), `refusals` (429), `errors`, `OOM` (coordination node), `data-node` (the data node died),
  `df-oom` (the process stopped answering). The ladder stops after `OOM`, `data-node` or `df-oom`; after
  an `OOM`, recreate the cluster (`down`, `up`) and seed again; after `data-node`, `docker start` the data
  container (its indexes are kept).
- RAM: the cluster's (above) plus the process's baseline (~1 GB) plus `READ_BYTES_BUDGET`.
- Results are appended to `results/large-pages-e2e-<date>.md`, and the raw cells to `.jsonl` beside it.

## Results

Experiment and throughput results print to the console and are saved as JSON in
`benchmark/results/`, tagged with the git commit.

## Tests

    npm -w benchmark test  # pure-unit tests (generator, metrics, presets, runner, ...)

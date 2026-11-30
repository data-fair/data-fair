# Test Suite

## Overview

The test suite uses **Playwright** as test runner with three sub-projects: `unit`, `api`, and `e2e`. Tests are organized by feature under `tests/features/`.


The test suite is very long — when iterating on changes always run only the related test cases. See [Quality gates](#quality-gates) for what runs on commit, push, pull request and nightly.

## Running Tests

```bash
# Run all tests
npm test

# Run a specific sub-project
npm run test-unit
npm run test-api
npm run test-api-fast      # stops at the first failure, to iterate
npm run test-e2e

# Run a specific test file
npx playwright test tests/features/datasets/bulk.api.spec.ts

# Run a specific test by name
npx playwright test tests/features/datasets/bulk.api.spec.ts -g "test name"

# Run the smoke set
npx playwright test --project=api --project=e2e --grep @smoke
```

Every run writes per-test durations to `dev/logs/test-timings.json` (Playwright's json
reporter, next to the `dot` one). It holds the last run only.

### Scope tests and the local simple-directory image

The scope API tests (`tests/features/scopes/`) need a simple-directory that issues scoped NHI tokens: it keeps a separate scoped key set, published at `/.well-known/scoped-jwks.json`. Until simple-directory `master` ships it, build the image from the oidc-provider worktree of the simple-directory checkout:

```bash
docker build -t simple-directory:oidc-provider <path to simple-directory checkout>
```

Point the dev `sd` service at it with `SD_IMAGE` (the compose file falls back to `ghcr.io/data-fair/simple-directory:master` when it is unset), then restart the `sd` service so it picks the image up:

```bash
SD_IMAGE=simple-directory:oidc-provider docker compose up -d sd
```

Check that the scoped key set is served:

```bash
curl -s http://localhost:$SD_PORT/.well-known/scoped-jwks.json
```

The test NHI `test_datafair_org1_scope_nhi` (key in `tests/resources/nhi/`, helper `tests/support/nhi.ts`) is one of the test accounts of `tests/support/sd-fixtures.ts`, seeded again by every test run.

## Test accounts: the `test_datafair_` sub-space

simple-directory stores its accounts in mongo. The accounts of this suite all start with `test_datafair_` (ids and emails), defined in `tests/support/sd-fixtures.ts`:

- `tests/global-setup.ts` cleans the sub-space in simple-directory (`DELETE /api/test-env?prefix=test_datafair_`) and seeds it (`POST /api/test-env/seed`), before playwright loads the spec files (many log in at import). The suite needs a simple-directory image with the prefixed test API (run `docker compose pull simple-directory`, or set `SD_IMAGE`); an older image is detected at the seed.
- `clean()` (`tests/support/axios.ts`) calls `DELETE /api/v1/test-env?prefix=test_datafair_` on data-fair: it deletes what the sub-space owns (datasets and their indices and collections, applications, journals, settings, limits, application keys, data files) and the shared documents keyed by the sub-space (locks, integrity collections, remote services, base applications), and clears the in-memory caches. It leaves the tmp dir to `cleanTmp`, which ages its files out. Only the clean of this suite's own prefix (`test_datafair_` exactly) also resets the process-wide test state its specs rely on: the worker ping start date, the extensions and thumbnails caches (not keyed by owner) and the listeners of the test events stream. A clean under any other prefix leaves them alone, so it does not disturb another context running on the same data-fair. A prefix that is not `test_<a-z0-9 words>_` is refused (400).
- Other contexts sharing the same data-fair and simple-directory (dev data, other suites) use other prefixes: the suite's cleanups never touch them.

## File Naming Convention

| Suffix | Type | Dependencies |
|--------|------|-------------|
| `*.unit.spec.ts` | Pure unit tests | No server needed |
| `*.api.spec.ts` | API tests (HTTP-only) | Depends on `state-setup` project |
| `*.e2e.spec.ts` | End-to-end browser tests | Depends on `e2e-warmup` (itself on `state-setup`), uses Desktop Chrome |

## Directory Structure

```
tests/
├── features/          # Test specs organized by feature
│   ├── datasets/      #   dataset-related tests
│   ├── auth/          #   authentication tests
│   ├── remote-services/
│   └── ...
├── support/           # Shared utilities (axios, events, workers)
├── fixtures/          # Playwright fixtures
├── resources/         # Test data files
├── state-setup.ts     # Global state setup (runs before api/e2e tests)
└── e2e-warmup.ts      # Visits the main UI routes once so the dev UI transforms them before the e2e tests
```

## Conventions

- `api` specs import `test` from `tests/fixtures/diagnostics.ts`, `e2e` specs import `test` and `expect`
  from `tests/fixtures/login.ts` (which extends it), `unit` specs from `@playwright/test`
- In `e2e` tests use `expect`, in `unit` and `api` tests use standard Node.js asserts
- 30 s per test, **hooks included** (`clean()` in `beforeEach`, `checkPendingTasks()` in `afterEach`).
  A spec chaining dataset finalizations calls `test.slow()` in its `beforeEach` (x3) instead of
  raising a timeout, so slowness stays visible
- `clean()` fails, listing the tasks still running, when the worker is not idle after 20 s: the
  test before it leaked work. `checkPendingTasks()` in `afterEach` has a 10 s budget
- `setConfig()` changes the config of the API process only: the worker tasks run in piscina threads
  (`api/src/workers/tasks.ts`) with their own copy, so it cannot change how a task like `indexLines`
  behaves. To make a worker task fail, give it data it refuses (a unique constraint, a broken file)
- `goToWithAuth(url, user, { org, dep, adminMode })` logs in through simple-directory's API, once per
  user and account per worker (again after 10 min, the id_token lasts 15). Pages never send the
  session keepalive (a future `sd-keepalive` in localStorage), so the single-use exchange token is
  never rotated and every test can share the session

### On a failure

Each failed api or e2e test gets attachments in its trace (`npx playwright show-trace
test-results/<test>/trace.zip`): the last lines of `dev/logs/api.log` and `dev/logs/mock.log`, the worker's pending tasks, and, when the
API restarted during the test (nodemon reacting to an edit in the checkout), an attachment named
"the API restarted during this test, re-run it: not a regression", printed under the failure.
- Tests interact with the API via HTTP (no direct DB access from tests)
- Import utilities from `tests/support/`
- The agent surface golden (`tests/fixtures/agent-surface.json`, checked by
  `tests/features/agent-tools/api-docs-agent-surface.unit.spec.ts`) also holds the schemas of
  `api/types/**/schema.js`: editing a property description there fails the unit project. Run the
  whole `--project=unit` suite after such an edit, and if only the golden differs, regenerate it with
  `UPDATE_GOLDEN=1` and check the diff is just that text
- Dev and tests run with `filesStorage: 'fs'` (`api/config/development.mjs`), so code that reads
  an uploaded file from the local disk passes every test and fails in production on S3. On a file
  update, `_handleFile` (`api/src/datasets/utils/upload.ts`) streams the upload straight into the
  storage backend with no local copy (only a dataset creation goes through a local tmp file): compute
  what you need while the upload streams (like its `md5Tee`) or read back through `filesStorage`.
  The specs exercising S3 are in `tests/features/infra/` (`files-storage-s3.api.spec.ts`,
  `s3-*.spec.ts`) and `tests/features/integrity/`

## Quality gates

The full suite takes about 22 minutes on one worker (measured 2026-10: unit 7 s, api 12.8 min,
e2e 8 min) and must stay single-worker inside an environment (tests share the dev env
state), so it does not run on every push. The pre-push gate takes about a minute (type
ratchet ~10 s, unit ~18 s, smoke set ~40 s) plus whatever spec files the push changed. Each layer
runs what is worth its cost there:

| When | Where | What |
|---|---|---|
| commit | `.husky/pre-commit` | `npm run lint`, with the eslint cache (a few seconds warm) |
| push | `.husky/pre-push` → `dev/pre-push.sh` | type ratchet, all unit tests, the `@smoke` api/e2e set, and the api/e2e spec files changed since `origin/master` |
| push | `commits.yml` | docker build + staging deploy only, no quality checks |
| pull request | `pull-requests.yml` → `reuse-quality.yml` | the full gate: lint, type ratchet, builds, UI types, audit, and the whole unit/api/e2e suite (unit in the static job, api and two e2e shards in three parallel jobs) |
| draft or `staging` pull request | `pull-requests.yml` → `reuse-quality.yml` (`smoke: true`) | builds + the `@smoke` api/e2e set in one job, no static job; the full gate runs once the pull request is ready for review and no longer labeled `staging` |
| release tag | `releases.yml` → `reuse-quality.yml` | the full gate, before building the image |
| nightly | `nightly.yml` → `reuse-quality.yml` | the full gate on master without retries, its e2e tests on one browser engine per night (chromium, firefox, webkit in turn; pull requests stay on chromium), skipped when this master commit already passed a night on that engine |

`npm run quality` still runs the whole gate locally, for when you want the certainty before
pushing.

**Why changed spec files and not `--only-changed`.** Playwright's `--only-changed` follows
the import graph of test files. api and e2e tests reach the code over HTTP, so a change in
`api/src` or `ui/src` never shows up in their imports; only the spec files themselves can
be selected reliably.

**CI jobs.** A build job compiles the types, the UI and `parquet-writer` once (the Rust build is
cached by Swatinem/rust-cache) and shares them as an artifact. The static job runs lint, type
checks, audit and the unit tests. The api project and two `--shard` halves of the e2e project run
in three parallel jobs, each a fresh runner with every docker service, a dev API and a dev UI;
only the Playwright browser binaries are cached between runs. The jobs split by project first:
`--shard` over the whole suite follows the file order, and its 3 shards came out at 16 s /
2.6 min / 23.9 min. e2e alone (~15-20 min against ~12 for api) is then halved. On a failure a job uploads `test-results/` and `dev/logs/` as
an artifact. A new push on a pull request cancels its running checks, as does a switch between
the smoke set and the full gate (marked ready for review, `staging` label added or removed).

**Map tests expected to fail on Firefox in CI.** The embed map tests that need the map to
render (`dataset-map.e2e.spec.ts` legend test, `dataset-map-popup.e2e.spec.ts`) are marked
`test.fail()` when `TEST_BROWSER=firefox` runs in CI. MapLibre 6 requires WebGL2, and the
headless Firefox of the GPU-less GitHub runner has none: the map shows "WebGL2 is required
to display this map" and its error toast covers the page. Chromium (built-in software
renderer) and WebKit pass there, and Firefox passes locally on a machine with a GPU, so the
maps do work in Firefox; only that runner cannot render them. Forcing the
`webgl.force-enabled` pref was tried and is not enough (2026-11).
The tests still run: their failure is reported as expected and keeps the nightly green. If
they start passing (a runner with WebGL2), Playwright fails them with "expected to fail, but
passed": then remove the `test.fail()` lines and this paragraph. They are not marked outside
CI: run them locally with `TEST_BROWSER=firefox` when touching the map.

### The smoke set

Tests tagged `@smoke` (`test('...', { tag: '@smoke' }, ...)`) cover the core flows end to
end — a broken one means the product is broken for most users, not one feature. Keep the
set small: the whole point is that it runs on every push. Tag a test only if it is fast
(check `dev/logs/test-timings.json`) and exercises a path many features depend on. A
feature-specific regression is what the pull request and nightly gates are for.

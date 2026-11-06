# Notifications

Data Fair emits three different kinds of events on resource lifecycle. They look superficially similar but serve different consumers, travel through different infrastructure, and have different retention guarantees. This document focuses on the **notifications** layer — the user-facing topic bus that powers in-app alerts, e-mail digests and external integrations subscribed via the `events` service — and explicitly delimits it from the two adjacent concerns (journals, webhooks).

## 1. Three layers, one event

For most resource changes, Data Fair produces:

```
                +-----------------+
                |  Source event   |  (e.g. PATCH /datasets/:id changed schema)
                +--------+--------+
                         |
       +-----------------+-----------------+----------------------+
       |                 |                 |                      |
       v                 v                 v                      v
  journals.log    sendResourceEvent    webhooks dispatch    test buffer
  (audit + WS)    (notifications)      (external HTTP)     (dev only)
       |                 |                 |
       v                 v                 v
   mongo:journals   events service     POST <user URL>
   ws-emitter       (subscriptions,
                    e-mail, devices)
```

- **Journals** (`api/src/misc/utils/journals.ts`) — append-only audit trail kept in MongoDB and pushed to the back-office over websocket via `@data-fair/lib-node/ws-emitter`. Granular and high-volume; consumed by the dataset detail "journal" tab and the WS-driven progress UI. Not user-subscribable. `journals.log` opportunistically calls `sendResourceEvent` for the `error` event type only; `validation-error` is emitted explicitly by its callers through `sendResourceEvent('validation-error', …)`. Both reach the canonical `dataset-error` topic through the **error umbrella fan-out** in `sendResourceEvent` (see §7) so a single subscription covers every flavour of failure — hard worker crash, soft validation reject, on a regular dataset, on a draft. `error-retry` is intentionally not bridged (transient, would be noisy). Every other notification is emitted explicitly to keep tight control on the topic surface.
- **Notifications** (`api/src/misc/utils/notifications.ts`) — user-facing alerts. Pushed to the external `events` micro-service via `@data-fair/lib-node/events-queue`, where users (and the data-fair owners themselves) subscribe to topic keys. Delivery channels (in-app device, e-mail, etc.) are owned by the events service. This is the layer this document is about.
- **Webhooks** (`api/src/misc/utils/webhooks.ts`, configured via `api/types/settings/schema.js`) — owner-configured outbound HTTP. Triggered from the same source events but with a separate event allow-list defined on the settings document. Independent retries and observability.

The three layers are deliberately separate: a journal can be very chatty without spamming users, the same payload can drive different external integrations through webhooks, and notifications can be added or removed without re-triggering webhook deliveries.

## 2. Module map

| File | Responsibility |
|---|---|
| `api/src/misc/utils/notifications.ts` | Canonical entry points: `sendResourceEvent`, `send`, `subscribe`, `propagateDataUpdatedToVirtualParents`. Owns the `draft-` prefix logic and the dev/test routing. |
| `api/types/settings/schema.js` | Single source of truth for subscribable / webhook topic keys (`webhooks.items.properties.events.items.oneOf`); each option carries `title` (EN) + `x-i18n-title.fr`. Consumed by VJSF in the settings webhook form and by the back-office subscription UI. |
| `api/src/misc/utils/journals.ts` | Append-only journal log; separate concern, see §1. |
| `api/src/misc/utils/webhooks.ts` | Webhook dispatch; separate concern, see §1. |
| `api/src/misc/routers/test-env.ts` | `/events/buffer`, `/events` (SSE) used by e2e tests. |

## 3. Entry points

### `sendResourceEvent(resourceType, resource, originator, key, options?)`

Highest-level helper, used everywhere except the few topics that don't map to a single resource. Located in `api/src/misc/utils/notifications.ts`. It:

1. Derives the singular resource type (`'datasets'` → `'dataset'`).
2. Picks a `sender` (defaults to `resource.owner`, can be overridden by `options.sender`).
3. Computes the **i18n keys** as `notifications.<resourceType>.<draftPrefix><i18nKey or key>.{title,body}` (line 31-32).
4. Computes the **topic key** as `data-fair:<singularType>(-draft)?-<key>:<tail>` (line 43). It emits the event **twice** when `resource.slug` differs from `resource.id`: once with `tail = id` (back-office subscriptions) and once with `tail = slug` (portal-side subscriptions, and back-compat with slug-based subs created before the back-office migration). Both pushes carry the same `nanoid()` `_id` so the events service deduplicates the stored event on its `_id` unique index (see §12).
5. Decides public vs private visibility via `permissions.isPublic` (line 50).
6. Delegates to `send` (once per topic tail).

Note: `options.i18nKey` only overrides the i18n lookup. The topic key is always derived from `key`. This is what allows the REST vs file wording split without renaming the topic.

Two options are delivery instructions for the events service rather than content: `channels` (`'events' | 'notifications' | 'webhooks'`, absent = all — restrict where the event goes) and `coalesce` (a pending webhook delivery for the same subscription and topic key is replaced instead of queuing another). They are only set for the REST data signal of §10. An events service older than these fields rejects them with a 400, and since the events queue posts every event of its drain window as one batch and only retries on 5xx, that 400 drops **the whole batch** — file `data-updated`, errors, publication requests of every account — not only the REST signal. The events service supporting `channels` / `coalesce` must therefore be deployed before this data-fair version.

### `send(event, sessionState?)`

Lower-level helper for events that don't fit the resource pattern (settings events, change-owner). Same file. **Always go through `send` or `sendResourceEvent` rather than calling `eventsQueue.pushEvent` directly** — see §6.

### `subscribe(req, subscription)`

Creates a subscription on the events service on behalf of the current user. Used for implicit subscriptions (publication-sites, from the publication-site upsert route in `api/src/settings/router.ts`, subscriptions built by `buildPublicationSiteSubscriptions` in `settings/operations.ts`). Posts to `<privateEventsUrl>/api/v1/subscriptions` with the request cookie.

### `propagateDataUpdatedToVirtualParents(childDataset, originator, options?)`

Mirror helper called at the two commit-time `data-updated` emission points: file `validateDraft` (`api/src/datasets/service.ts`) and the REST partial finalize pass (`workers/short-processor/finalize.ts`, webhooks-only, see §10). Looks up parent virtual datasets via `mongo.datasets.find({ 'virtual.children': childDataset.id })` (indexed by `virtual.children_1` in `api/src/mongo.ts`) and re-emits `data-updated` on each parent through `sendResourceEvent`, passing the **same `i18nKey` and `localizedParams` as the child emission** so subscribers on a virtual see a body identical to subscribers on the underlying child — no leakage of child identity or virtual-ness, transparent for portal-side subscribers. Options such as `channels` / `coalesce` are passed through unchanged, so a REST child's webhooks-only signal stays webhooks-only on its parents. See §10 for why the file upload route (`api/src/datasets/routes/write.ts`) is skipped.

## 4. Topic key conventions

Notification topics live under the `data-fair:` namespace on the events service. The canonical patterns are:

| Shape | Example | Where |
|---|---|---|
| Resource event | `data-fair:<resource>-<event>:<slug>` **and** `data-fair:<resource>-<event>:<id>` | `notifications.ts`. Emitted on both topic shapes with a shared event `_id`; the events service deduplicates. See §3 and §12. |
| Draft resource event | `data-fair:<resource>-draft-<event>:<id>` | Same, automatically when `resource.draftReason` is truthy (`sendResourceEvent`). |
| Publication-site event | `data-fair:<resource>-<event>:<siteType>:<siteId>[:<topicId>]` | `api/src/misc/utils/publication-sites.ts`. Implicit subscriptions for these topics are built by `buildPublicationSiteSubscriptions` (`api/src/settings/operations.ts`). |
| Settings event | `data-fair:settings:<event>` | `api/src/settings/service.ts` (`writeSettings`, API key creation / deletion). |
| Bin restore | `data-fair:dataset-restore:<id>`, `data-fair:application-restore:<id>` | `api/src/bin/service.ts` (`restore`). Id only, no slug twin. Shelving sends the regular `*-delete` topic on the id. See [bin.md](./bin.md). |
| User-custom | `data-fair:dataset-user-notification:<slug>:<topic>` | `api/src/datasets/routes/misc.ts` (`POST /datasets/:id/user-notification`). `<topic>` is free text supplied by the caller (typically a portal). |

See §8 for the topics whose key shape predates these conventions and are kept that way deliberately.

## 5. Catalog and webhook allow-list

There is no separate catalog file. The single source of truth is the webhook events allow-list inside the settings schema, at `api/types/settings/schema.js` under `properties.webhooks.items.properties.events.items.oneOf`. Each option carries:

- `const` — the canonical topic key (without the `data-fair:` prefix and without the trailing `:<id>` scope),
- `title` — English label,
- `x-i18n-title.fr` — French label (VJSF picks the locale-appropriate one when `xI18n: true` is set on the form).

Two consumers read this list directly via the static `import settingsSchema from 'api/types/settings/schema.js'` (no API round-trip):

- **Settings webhook form** — `ui/src/components/settings/settings-webhooks.vue` renders the whole settings schema with VJSF; the `oneOf` becomes a multi-select of event types, automatically translated.
- **Back-office subscription UI** — `ui/src/pages/notifications.vue` (global subscription page) and `ui/src/components/common/resource-topics.ts` (topic list shared by the per-resource notification and webhook widgets) filter the same `oneOf` by resource prefix (`dataset-*` / `application-*`) and read `x-i18n-title[locale]` for the label. The per-resource widget additionally overrides the label for a handful of keys to switch from the indefinite article ("Un jeu de données…") to the definite article ("Le jeu de données…") since the user is already on the resource page.

To add or remove a subscribable / webhook-triggerable topic, edit the `oneOf` — both UIs pick it up automatically. Removing an option is not free: the `oneOf` is a closed list, and every write to a settings document re-validates the **whole** document (including the publication-site upsert/delete routes driven by the portals sync), so stored webhooks still listing the removed value make those writes fail until an upgrade script cleans them — see `api/upgrade/6.20.0/03-remove-publication-webhook-events.ts` (built on `removeWebhookEvents` in `settings/operations.ts`) for the removal of `dataset-publication` / `application-publication`.

## 6. Dev / test mode

`notifications.send` is the canonical entry point. Its delivery depends on the thread and the environment:

| Context | Channel |
|---|---|
| worker thread (any environment) | `parentPort.postMessage(event)` only — the main thread's listener in `api/src/workers/tasks.ts` does what the two rows below describe. A worker cannot push to its own events queue: Piscina suspends idle workers, so that queue would never drain. |
| main thread, `NODE_ENV=development` | `testEvents.emit('notification', event)` + push to `capturedNotifications` (in-memory ring buffer), **then** the queue push below as well |
| main thread, `config.privateEventsUrl` set | `eventsQueue.pushEvent(event, sessionState)` |

This routing matters: code that calls `eventsQueue.pushEvent` directly **bypasses the test capture buffer** (`capturedNotifications`) and therefore won't be visible to e2e tests subscribed via `/api/v1/test-env/events`. It also loses the api key attribution: `send` turns an api key session into `originator: { apiKey: { id, title } }`, whereas the events queue alone records the key as a pseudo-user (`user.id = 'apiKey:<id>'`). Always use `notifications.send` or `notifications.sendResourceEvent`. The only direct `pushEvent` left is the worker relay in `api/src/workers/tasks.ts`, which receives events already built by `send` in the worker.

E2e helpers exposed by `api/src/misc/routers/test-env.ts`:

- `POST /api/v1/test-env/events/start` — returns the current buffer offset.
- `GET /api/v1/test-env/events/buffer?offset=N` — returns captured notifications since `N`.
- `GET /api/v1/test-env/events` — server-sent events stream that re-emits every captured notification live.

## 7. Draft prefix logic

`sendResourceEvent` automatically prepends `draft-` to **both the i18n lookup and the topic key** when `resource.draftReason` is truthy:

```
i18nKey = `notifications.${resourceType}.${draftPrefix}${options.i18nKey ?? key}.title`
fullKey = `${singularResourceType}-draft-${key}`
```

Practical rule for callers: pass the **clean** key name. For dataset draft lifecycle events emit `'validated'` / `'cancelled'`, not `'draft-validated'` / `'draft-cancelled'`. Passing the prefixed form on a draft resource used to produce topic keys like `dataset-draft-draft-validated` and matching i18n misses — the bug was fixed in this refacto by sanitising the call sites in `api/src/datasets/routes/write.ts` and `api/src/workers/batch-processor/process-file.ts`; the i18n keys were renamed from `draft-draft-*` to `draft-*` accordingly.

The same rule applies to `breaking-change`: callers always pass `'breaking-change'`, and the draft prefix is added implicitly when the dataset is in draft.

**Error umbrella fan-out.** Whenever `sendResourceEvent` is called with `key === 'error'` or `key === 'validation-error'`, the helper additionally pushes the same event on the canonical `<resource>-error` topic (e.g. `dataset-error`), reusing the same `_id` so the events service deduplicates the stored event. This mirrors the slug+id dual emission pattern (§12) but along the second axis — "specific topic vs umbrella" instead of "slug vs id". Concretely the four flavours `dataset-error`, `dataset-draft-error`, `dataset-validation-error`, `dataset-draft-validation-error` are all emitted on their own topic key **and** on `dataset-error`. A user only needs to subscribe to `dataset-error` to be notified of any failure; a user who wants finer granularity (e.g. only draft validation failures) can subscribe to one of the specific topic keys.

The umbrella push is skipped when the resolved topic key is already the umbrella (`<resource>-error`) — there's no point pushing twice on the same topic with the same `_id`.

## 8. Topics that deserve uniformisation (deliberately not changed)

These topics have shape inconsistencies that would benefit from uniformisation, but renaming any of them would silently invalidate every existing user subscription. They are documented here so a future migration can pick them up with a coordinated subscription-rewrite plan.

### 8.1 `dataset-dataset-created`, `application-application-created` — doubled resource word

Both keys repeat the resource type. A consistent shape would be `data-fair:dataset-created:<id>` / `data-fair:application-created:<id>`.

- **Why it is this way**: historical. The i18n key `dataset-created` was already used as a journal entry type long before the notification topic was added, and `sendResourceEvent` builds the topic key by sticking the singular resource type in front of `key`. Calling with `'created'` would have collided with the journal naming; calling with `'dataset-created'` was the path of least resistance.
- **Cost of changing**: every existing subscription to "new resource created" stops firing silently. Webhook event allow-lists configured on existing settings documents (`api/types/settings/schema.js`, the `webhooks.items.properties.events` `oneOf`) would also need a value migration.

### 8.2 `settings:api-key-created`, `settings:api-key-deleted` — `settings` scope without owner id

Two settings events use `data-fair:settings:<event>` as their full topic key, with no owner id appended. Every other settings event scopes by id (`data-fair:settings:<event>:<scopeId>`).

- **Why it is this way**: at emission time the `sender` field already targets a single owner, so the topic key felt redundant. But it makes scope-based filtering on the events service awkward — a subscription to `data-fair:settings:api-key-created` matches every owner's emission, and the events service has to fall back to per-recipient filtering at delivery time.
- **Cost of changing**: breaks existing subscriptions. Any future UI exposing api-key event subscriptions would have to use the new scoped key shape.

### 8.3 `dataset-user-notification:<slug>:<topic>` — slug-based, free-form trailing segment

Emitted in `api/src/datasets/routes/misc.ts` (`POST /datasets/:id/user-notification`). The dataset is identified by **slug** (not id), and `<topic>` is a free-text segment supplied by the caller — typically a portal pushing arbitrary thematic notifications via the public user-notification API.

- **Why it is this way**: backwards-compat with portal apps that subscribe by slug. The slug travels with the user-notification URL the portal generates, the id does not.
- **Cost of changing**: every external portal that pushes user notifications would have to be migrated, and any user subscribed to `data-fair:dataset-user-notification:<old-slug>:<topic>` would have to re-subscribe.

### 8.4 `dataset-published:<siteType>:<siteId>` vs `dataset-published-topic:<siteType>:<siteId>:<topicId>` — parallel topics, no hierarchy

Two related topics are emitted by `api/src/misc/utils/publication-sites.ts`: a coarse "published on site X" and a finer "published on site X, thematique Y". The events service does **not** do hierarchical topic matching today, so a user subscribed to `dataset-published:<site>` does **not** receive `dataset-published-topic:<site>:<topicId>` events for the same site.

- **Why it is this way**: designed to let portals offer subscription per thematique without flooding subscribers to the broader "published" topic.
- **Cost of changing**: either the events service grows hierarchical-subscription support (the cleaner solution), or the topic shape is renamed in a breaking migration. Either way, the back-office subscription UI would need to surface the relationship.

## 9. Known issues / follow-ups

Discovered during the refacto but intentionally left for a follow-up:

- **`notifications.subscribe()` returns `500`** — implicit subscriptions for publication-sites (publication-site upsert route in `api/src/settings/router.ts`) silently fail against the events service. Root cause is architectural, not a payload issue: data-fair calls `POST ${privateEventsUrl}/api/v1/subscriptions` from the **backend**, forwarding `req.headers.cookie`. The cookie's JWT was issued for the public domain (e.g. `master.localhost`) and `session.reqAuthenticated` on the events side cannot validate it when reached via the internal URL, so the handler throws and returns 500. The error is wrapped in `.catch(err => log.error('subscribe failed', { code: 'subscribe-push', err }))` (`subscribe` in `notifications.ts`) so it never surfaces to the user. The events `senderSubscribe` schema (`events/api/types/partial/schema.js:28-61`) accepts the payload data-fair sends — it is not a validation problem.

  Reference pattern: `customers` auto-subscribes the ticket creator to comment events from the **frontend** (`customers/ui/src/components/issues/issue-new.vue:74-86`), calling `${window.location.origin}/events/api/subscriptions` so the browser cookie has the correct scope. Any new auto-subscribe in data-fair should follow the same UI-side pattern, or the events service should grow a service-to-service auth path keyed off `config.secretKeys.events`.
- **Proactive notification for API key expiration is not implemented yet** — API keys expire silently and the first call after `expireAt` returns `403`. A proactive J-3 / post-expiration notification was prototyped during the refacto but reverted because data-fair has no in-process scheduled-task infrastructure today (no `node-cron` / `cron` usage in `api/src/`). Other Koumoul services (`customers/api/src/limits/worker.ts`, `simple-directory/api/src/users/worker.ts`) use `node-cron` + `@data-fair/lib-node/locks` and are the recommended template when the feature is reintroduced.

## 10. REST line operations: a webhooks-only signal

REST/editable datasets do **not** notify subscribers nor store events on line operations — POST/PUT/PATCH/DELETE on `/lines`, `DELETE /lines`, and `POST /_bulk_lines`. The handlers in `api/src/datasets/utils/rest.ts` only update storage and respond.

Instead, every REST **partial** finalize pass (the pass following line writes, `_partialRestStatus` set on entry — `workers/short-processor/finalize.ts`) emits `data-updated` with `channels: ['webhooks']` and `coalesce: true`, and propagates it the same way to virtual parents. On the events service this event is never stored and never reaches subscribers; it only creates webhook deliveries, and a pending delivery for the same webhook subscription and dataset topic is replaced rather than queued. Storage is therefore bounded by the number of webhook subscriptions (at most two delivery documents per subscription × topic), whatever the write rate. The webhook is a signal: the remote service reads the dataset from `topic.key` and pulls the data through the API.

**Why not a notification.** REST writes are designed for high-frequency callers: inline-edit UIs PATCH one cell at a time, integration scripts can run every minute, and `_bulk_lines` is itself often invoked on a tight schedule. A per-write notification would spam every subscriber of the dataset and of its virtual parents. Writes landing during a finalize pass are folded into the next one, so the signal rate is at most one per pass, and coalescing on the events side absorbs the rest.

**Subscription UIs.** `ui/src/components/common/resource-topics.ts` drops `data-updated` from the notifications channel when `dataset.isRest === true`: human subscribers never receive it. The webhooks channel offers `data-updated` on every dataset; for REST datasets it is fed by the finalize signal.

**Known gap.** A REST dataset stuck in `status: 'error'` does not run `finalize` (`rest.ts` bumps `finalizedAt` directly there), so it sends no signal until it recovers.

**Where the emit points are wired:**

| Wired at | Emits `data-updated`? | Propagates to virtual parents? |
|---|---|---|
| `datasets/service.ts` (`validateDraft`, file path) | yes | yes |
| `datasets/routes/write.ts` (file upload route) | yes — as `dataset-draft-data-updated:<child>` | **no** — the child enters draft (`patch.draftReason = 'file-updated'`) and virtual parents do not query draft data, so propagating here would fire `dataset-data-updated:<virtual>` while the virtual still serves the OLD data. The propagation in `validateDraft` then fires again with the new data once the draft is validated. Skipping at the upload entry point means the virtual fires exactly once, at the moment new data becomes visible. |
| `finalize.ts` (REST partial pass) | yes — webhooks channel only, coalesced | yes — same channels |

The propagation helper reuses the **same `i18nKey` and `localizedParams` as the child emission**, so a notification on a virtual parent has a body identical to what a subscriber on the underlying child would see. This keeps the topic surface uniform between regular and virtual datasets — portal-side subscribers cannot tell from the notification alone that the resource is virtual.

**One notif per parent.** If multiple virtual datasets reference the same file-based child, each gets its own emission (since `sendResourceEvent` is called per parent inside the helper).

## 11. Tests

Notification assertions live **inline** alongside the feature that emits them — touching an endpoint's behaviour means touching its notif assertion in the same test. Cross-cutting invariants of the dispatch layer itself go in a dedicated infra file.

Helpers (use these, do not roll your own):

- `tests/support/notifications.ts` — `collectNotifs()` (buffer-based, race-free; preferred over `TestEventClient` for notifs), `expectNotif`, `expectNoNotif`, `expectNotifPair` (for slug+id dual emission).

Inline coverage:

- `tests/features/datasets/upload/datasets-features.api.spec.ts` — `user-notification`, `structure-updated` (drop + add), `breaking-change`, `change-owner`, `delete`.
- `tests/features/datasets/upload/datasets-drafts-lifecycle.api.spec.ts` — `dataset-created`, `draft-data-updated`, `draft-validated` (with slug+id pairing).
- `tests/features/datasets/upload/file-validation.api.spec.ts` — error umbrella fan-out on file validation failure.
- `tests/features/datasets/rest/rest-datasets-crud.api.spec.ts` — webhooks-only `data-updated` signal (channels + coalesce) on single, patch, bulk and delete-all writes; none on the creation finalize (see §10).
- `tests/features/datasets/virtual/virtual-datasets-features.api.spec.ts` — `breaking-change` on virtual schema PATCH (`isVirtual` gate), `data-updated` propagation from child→virtual on file re-upload (default channels), the REST signal propagating to a virtual parent with the same channels.
- `tests/features/applications/publication-sites.api.spec.ts` — `publication-requested` (org and department scopes).
- `tests/features/applications/applications.api.spec.ts` — `application-created`.

Cross-cutting infra:

- `tests/features/infra/notifications-system.api.spec.ts` — dual slug+id emission with shared `_id` (§12), api key originator on `dataset(-draft)-patched-properties` and `application-patched-properties` (§6). Worker → main thread forwarding (`api/src/workers/tasks.ts`) and umbrella fan-out (§3/§13) are covered incidentally by the file-validation test.

Topics still without dedicated coverage (consider adding tests when touched):

- `application-updated`, `application-write-keys`, `application-change-owner`, `application-delete`, `application-error`
- `settings:api-key-created`, `settings:api-key-deleted`

## 12. Dual emission on slug + id

Both topic shapes are first-class and stay emitted in parallel:

- **`<topic>:<id>`** is what the back-office subscribes to (`ui/src/components/common/event-notifications.vue`, `ui/src/components/common/event-webhooks.vue`). The id is the stable identifier — it never changes when the resource is renamed — so it is the right shape for long-lived back-office subscriptions.
- **`<topic>:<slug>`** is what portal apps subscribe to. Portals build their URLs from the slug (e.g. a data-fair portal exposes `/datasets/<slug>`), and a user subscribing from a portal page naturally ends up keyed by slug. The portals service (`portals/portal/app/components/dataset/dataset-notifications.vue`) no longer is one: it subscribes by id, like the back-office. The slug shape also keeps any pre-existing slug-based subscription record (back-office subs created before this branch) working.

`sendResourceEvent` therefore emits the event **twice** when `resource.slug` ≠ `resource.id`. Both pushes carry the same `nanoid()` `_id`, so the events service deduplicates the stored event on its `_id` unique index ([events#4](https://github.com/data-fair/events/commit/5e108008ebdcf1977a74f52b92017c7258d941f7) — `api/src/events/service.ts` keeps the client-supplied `_id` and catches `MongoBulkWriteError` code 11000 on conflict):

- The `events` collection stores a single event. Emission order is id-first, so the stored event carries the id-based topic shape.
- A back-office subscriber matching the id topic and a portal subscriber matching the slug topic each get their own notification record — these go through the per-subscription notifications path which uses fresh `_id`s, so dedup does not apply there.
- Webhook deliveries are per matching webhook subscription **and topic key**: a subscription on one resource's id topic (the back-office per-resource webhooks) matches a single push and gets one delivery, but an owner-wide subscription on a topic prefix (e.g. `data-fair:dataset-data-updated`) matches both the id and the slug push and gets **two** deliveries per event, one per topic tail.

The dev-mode test buffer captures **both** pushes verbatim (the shared `_id` is preserved in the `event` object before it reaches the events service), so e2e tests must look for either key or use `expectNotifPair` (`tests/support/notifications.ts`) to assert both with a shared `_id`. The reference test lives in `tests/features/infra/notifications-system.api.spec.ts`.

**One topic is intentionally not dual-emitted**: `dataset-user-notification:<slug>:<topic>` (`api/src/datasets/routes/misc.ts`) is an inbound API designed for portal-side pushes that already supply a slug. It is not a resource lifecycle event and is documented in §8.3.

## 13. Quick map of the relevant files

- `api/src/misc/utils/notifications.ts` — emission entry points and draft-prefix logic.
- `api/src/misc/utils/publication-sites.ts` — publication-site notifications (`published`, `published-topic`, `publication-requested`).
- `api/src/misc/routers/test-env.ts` — test SSE + buffer.
- `api/src/settings/service.ts` — API key lifecycle events.
- `api/types/settings/schema.js` — single source of truth for the subscribable / webhook topic list (the `oneOf` of `webhooks.items.properties.events.items`).
- `api/i18n/messages/{fr,en}.json` — i18n titles and bodies under `notifications.<resourceType>.*`.
- `ui/src/pages/notifications.vue`, `ui/src/components/common/resource-topics.ts`, `ui/src/components/settings/settings-webhooks.vue` — consumers of the schema `oneOf`.

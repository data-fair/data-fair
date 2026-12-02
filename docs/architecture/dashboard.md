# Dashboard

The home page of the back-office (`ui/src/pages/index.vue`, `ui/src/components/dashboard/`).

## Composition across services

- **Reads of other services.** The "to do" list calls a few public endpoints directly from the browser, when the
  service is present in the stack. These are a contract: changing one needs a release coordinated with data-fair.

  | Service | Endpoint | Field read |
  |---|---|---|
  | processings | `GET /processings/api/v1/processings?size=0` | `facets.statuses.error` |
  | agents | `GET /agents/api/autonomous-agents/:type/:id/follow-ups?size=10` | `count`, `results[].agentId` |
  | portals | `GET /portals-manager/api/reuses?size=0` | `facets.requestedPortals` |
  | portals | `GET /portals-manager/api/pages?size=0` | `facets.requestedPortals` |

  The agents read is for organization admins only (a department admin gets 403, so the line is not even requested).
  With one agent in `results` the line links to its runs, `/agents-activity/agents/<agentId>?view=runs&followUp=open`.

  A failed read hides its line, without a toast, and the card reports that some checks did not complete.

- **Rich blocks.** A block with its own UI is an iframe of the service, not a shared component. The recent activity
  frames `/events/embed/events-compact`; the card around it (title, link to the traceability) stays in data-fair.
  The agents card frames `/agents/embed/agents-compact` (organization accounts, `agentsIntegration`): the embed sends the
  d-frame message `{ type: 'agents-compact', empty }` and the card hides on `empty: true`; its action links to
  `/agents-activity`.

- **`extraTodoItems`.** The config option is only for what sits outside of the data-fair stack (customers, or the
  equivalent in an on-premise install). A service of the stack is integrated as above, like the navigation does
  from `processingsIntegration`, `portalsIntegration` and `eventsIntegration`.

## Deployment order

The `*Integration` flags tell that a service is present, not its version: deploy events before a data-fair that
frames `/events/embed/events-compact`, and agents before a data-fair that frames `/agents/embed/agents-compact` or reads
its `follow-ups` route.

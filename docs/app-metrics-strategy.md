# App metrics strategy

Assessment for [#989](https://github.com/freeappstore-online/platform/issues/989),
2026-12-12. This records current source and a proposal; no new tracking is enabled.

## What exists

| Question | Current evidence | Limit |
| --- | --- | --- |
| When was it deployed? | `app_deploys` stores SHA, run ID and `committed_at` when the hosting route switches. | Deployment is not a verified working user flow; older deployments can be absent. |
| Is it available? | A 15-minute cron checks selected targets and rotating app bursts; health rows last 30 days. | Coverage/freshness varies; HTTP 4xx counts as reachable, not necessarily usable. |
| Is anybody using it? | The loader records page views, SPA navigation and optional custom events in Analytics Engine; creator/admin dashboards aggregate them. | No visitor/account identifier exists; `unique_paths` means distinct URLs. |
| Is it open now? | Analytics reports page views received in five minutes; remote AI lists opted-in app sessions. | Neither measures all open apps or concurrent people. Offline uploads can appear in the recent-arrival count. |

Sources: [analytics routes/loader](../packages/backend/src/routes/analytics.ts),
[deployment transaction](../packages/backend/src/routes/deploy.ts),
[scheduler](../packages/backend/src/index.ts), [uptime semantics](../packages/backend/src/lib/uptime.ts)
and [admin usage](../sites/console/web/src/builder/pages/Admin.tsx).

Coverage needs attention before adding KPIs. The canonical
[starter HTML and generator](../packages/cli/src/lib/starter-foundation.ts) contain
no loader, and the [host HTML rewriting](../workers/host/src/index.ts) adds metadata/install
controls rather than analytics. Read-only HTML checks of HanDict and Spreadsheet
found no analytics/beacon reference. These two samples are not a fleet audit or
proof that every app lacks instrumentation. Provisioning a Cloudflare beacon token
does not prove the script runs. Native companion/store usage is a separate scope.

## Recommended contract

Keep one first-party analytics pipeline and one creator/admin view, with explicit
metric definitions and source/version coverage:

- **Availability:** first recorded deployment, current SHA/release, last successful
  browser verification, latest health result and check time. Never infer uptime
  from an app's creation date or from zero visitor events.
- **Audience:** page views and visits, then **estimated daily visitors per app**.
  Do not call browsers people. Cloudflare defines a visit by external/direct
  referral, not by a unique person; retain the definition alongside each source.
  [Cloudflare definitions](https://developers.cloudflare.com/web-analytics/data-metrics/high-level-metrics/)
- **Engagement:** a small allowlist of useful aggregate actions, such as a completed
  calculation or saved item, without user content. Report errors and successful
  actions separately. Keep AI activations/calls/outcomes separate from audience.

For daily visitors, evaluate a server-side, app-scoped daily salted identifier
using request metadata in memory, with raw IP/UA discarded and daily material
deleted. This is a proposed processing change requiring its own implementation
and disclosure review. It estimates browsers/networks, can merge shared networks
or split changing devices, and cannot measure returning users across days.
Plausible documents this general approach; it is not evidence our platform
implements it. [Plausible data policy](https://plausible.io/data-policy)

Do not sum daily or app-level visitors into “monthly unique users” or “platform
unique users.” Signed-in active accounts are a different explicitly defined
metric, only if needed; avoid a global cross-app identity by default. Offline
page views may use event time, but request metadata at upload cannot reconstruct
the historical visitor. Exclude these from visitor estimates or label the gap.

## First delivery slice

First fix measurement correctness and audit loader/CSP coverage on deployed
revisions. Distinguish confirmed zero events, missing instrumentation and query
unavailability. Exclude known bots and synthetic/preview traffic, restrict paths
and custom properties to avoid private content, and expose data freshness. Keep
creator access scoped to owned apps; reserve cross-app reports for admins.

Confirmed follow-ups are [#990](https://github.com/freeappstore-online/platform/issues/990)
(query failures reported as no traffic) and
[#991](https://github.com/freeappstore-online/platform/issues/991)
(offline outbox accepts 200 rows but the server processes 100 before blanket deletion).
Then pilot the visitor estimator with a bounded, unsampled daily aggregate:
naive distinct counting in an Analytics Engine blob is unreliable under sampling.
[Sampling limits](https://developers.cloudflare.com/analytics/analytics-engine/sampling/)

Retain short-lived identifiers only as needed, and longer-lived daily totals
without identifiers if year-over-year trends justify them. Analytics Engine
currently retains three months. Budget ingestion, aggregation and dashboard
queries; avoid per-visitor heartbeats. Published prospective rates are $0.25 per
million writes beyond 10 million/month and $1 per million reads beyond 1 million;
the pricing page currently says Analytics Engine billing has not started. Worker
and any aggregation-storage charges remain separate; verify account billing at
rollout. [Retention](https://developers.cloudflare.com/analytics/analytics-engine/limits/),
[pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/).

# Hosted app runtime: cost follow-up, 2026-12-12

The capped pilot remains enabled at **50 activations globally per UTC day**.
There is still no complete measured monthly runtime cost. This update supplements
the [original cost evidence](app-runtime-cost-2026-12-10.md); it does not change
runtime flags, activation limits or account billing settings.

## Fresh read-only evidence

[Actions remeasurement 48896245988](https://github.com/freeappstore-online/platform/actions/runs/48896245988)
queried the recorded resources from hosted canary 48320883089 using collector
source `a31a03b32fd611dddc51921aee78dfb5a2133587`. Collection began
**2026-12-11 23:15:30.960 UTC**. No deployment, model call, app operation or
activation was repeated. The workflow correctly failed its completeness gate
and retained the measurement artifact.

OAuth KV operations are now observed under the exact recorded namespace:
**71 reads, 26 writes, 8 deletes and 4 lists**. Some rows are adaptively sampled.
The D1 aggregate remains **115 rows read, 27 written**, with a maximum observed
database size of **36,864 bytes**. These are the historical canary workload's
observations, not current production usage or a per-user average. The sanitized
[evidence summary](runtime-evidence/remeasurement-2026-12-12.json) preserves their
provenance without resource identities or credentials.

The remeasurement does **not** fill the full cost gap:

- Worker invocations, DO invocations and DO periodic duration returned no samples
  for these removed canary resources in this query. Previously observed data is
  retained in the original report; empty new results are unknown, not zero.
- DO SQLite storage and OAuth KV stored bytes remain unobserved for the canary.
- The Actions credential still receives HTTP 403 from the subscription endpoint,
  so it cannot refresh the account's actual billing period. The original
  reconciliation of account usage is historical and is not current headroom.
- The earlier workload predates remembered while-open availability. Its short
  idle sample does not measure an eight-hour availability session or prove a
  whole-client idle cost of zero.

No new canary was launched to repeat the same unresolved collection path.

### Current billing metadata follow-up

A read-only check at **2026-12-11 23:51:26 UTC** verified the existing Workers
Paid subscription: monthly USD billing, no custom-contract marker, and current
period **2026-12-11 through 2027-01-11**. The owner's existing approved
Billing/Account Analytics access resolved this metadata gap without changing
credentials, consumers, permissions or billing settings. The Actions credential's
subscription endpoint still returns HTTP 403.

The sampled shared-account snapshot for that fresh period contains **434,756
Worker requests, 3,082,696 CPU-ms and 736.57 GB-s of DO duration**. Those observed
request, CPU and duration totals are below their published monthly allocations at
the snapshot time. The original report's above-allocation observation belongs to
the previous billing period; it does not describe this fresh cycle. These are
account aggregates, not feature attribution, an invoice, a complete cost estimate
or a guarantee of remaining headroom.

## What the current cap means for cost

At 50 activations/day and 100 app tool calls/session, a 30-day full-cap scenario
allows at most **150,000 dispatched app tool calls**. Reconnects and lease renewal
use activation slots too. Discovery, OAuth, Console controls, rejected traffic
and the metadata monitor are additional work; the activation cap is not a dollar
spending cap or a whole-account traffic limit.

Current published rates were checked on 2026-12-12:

| Additional usage above shared allowances | Published USD rate |
| --- | --- |
| Worker requests | $0.30/million |
| Worker CPU | $0.02/million CPU-ms |
| DO requests | $0.15/million; incoming WebSocket messages use a 20:1 billing ratio |
| DO duration | $12.50/million GB-s; each actor is metered at 128 MB |
| OAuth KV operations | $0.50/million reads; $5/million writes, deletes or lists |

Sources: [Workers](https://developers.cloudflare.com/workers/platform/pricing/),
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)
and [KV](https://developers.cloudflare.com/kv/platform/pricing/).

For scale only, if both relay and MCP objects are awake for one second per
dispatched call, that scenario contributes
`150,000 × 2 × 0.128 × 1 = 38,400 GB-s`. At ten seconds per actor it contributes
`384,000 GB-s`. Their proportional duration values are **$0.48 and $4.80** before
shared allowances and billable-unit rounding. These figures exclude other work
and unmeasured idle duration: **they are not a total-cost estimate or an invoice
upper bound**. Cloudflare rounds DO overage to whole billable units; crossing a
duration unit can add $12.50 rather than the small proportional amount.

Idle sockets use the hibernation API with no application keepalive/polling.
Actual calls hold pending relay I/O for up to ten seconds; MCP response delivery
is bounded separately and upstream cancellation is best effort. The assistant's
model fees, if any, are separate from this connection transport.

## Collector correction and remaining acceptance

Duration completeness now requires observations for **both RuntimeRelay and
FasMcpAgent in every idle and active/slow control window**. An admission-counter
sample cannot stand in for either socket actor. The while-open canary's idle
window now excludes activation, discovery, reading and reconnection. Missing
actor metadata, missing samples or unknown units keep the result incomplete;
passing completeness still requires reviewing sampling and period boundaries.

Keep [#963](https://github.com/freeappstore-online/platform/issues/963) open until
the missing actors/meters are observed and the current source's long-idle/active
workload supports an end-to-end estimate. Current billing metadata is verified
above; complete feature cost acceptance remains open.

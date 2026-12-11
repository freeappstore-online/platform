// Per-app visitor analytics. Two halves:
//
//   * Public loader: GET /v1/analytics.js?app=<id>
//     Returns small JavaScript that injects the right analytics tags
//     (Cloudflare Web Analytics beacon + any owner-configured BYO tags
//     like GA4 / Plausible / a custom <head> snippet) into the page.
//     Every FreeAppStore app includes one <script> referencing this URL
//     so the platform can evolve analytics policy without redeploying
//     every app repo.
//
//   * Owner-protected CRUD:
//     GET /v1/apps/:appId/analytics — read current settings
//     PUT /v1/apps/:appId/analytics — update settings
//     The cf_beacon_token is auto-provisioned at publish time by the
//     admin Worker; owners cannot rotate it via this endpoint.

import { type Context, Hono } from 'hono';
import { APP_ID_RE } from '../lib/apps.js';
import {
  FAS_APP_ROWS,
  HttpError,
  requireAdmin,
  requireConsoleAppOwner,
  requireConsoleUser,
} from '../lib/auth.js';
import { isInternalCall } from '../lib/internal.js';
import type { Env } from '../types.js';

export const analyticsRoutes = new Hono<{ Bindings: Env }>();

type Ctx = Context<{ Bindings: Env }>;

const GA4_RE = /^G-[A-Z0-9]{6,12}$/i;
const DOMAIN_RE = /^[a-z0-9][a-z0-9.-]{0,253}\.[a-z]{2,}$/i;
const CF_TOKEN_RE = /^[a-f0-9]{32,}$/i;
const CUSTOM_HEAD_MAX = 4096;

interface AnalyticsRow {
  cf_beacon_token: string | null;
  ga4: string | null;
  plausible: string | null;
  custom_head: string | null;
  updated_at: number | null;
}

interface AnalyticsBody {
  ga4?: string | null;
  plausible?: string | null;
  custom_head?: string | null;
}

function rowToJson(row: AnalyticsRow | null) {
  return {
    cfBeaconToken: row?.cf_beacon_token ?? null,
    ga4: row?.ga4 ?? null,
    plausible: row?.plausible ?? null,
    customHead: row?.custom_head ?? null,
    updatedAt: row?.updated_at ?? null,
  };
}

async function loadRow(c: Ctx, appId: string): Promise<AnalyticsRow | null> {
  return await c.env.DB.prepare(
    `SELECT cf_beacon_token, ga4, plausible, custom_head, updated_at
     FROM app_analytics WHERE app_id = ?`,
  )
    .bind(appId)
    .first<AnalyticsRow>();
}

// -----------------------------------------------------------------------------
// Owner-protected: read + write analytics config
// -----------------------------------------------------------------------------

analyticsRoutes.get('/apps/:appId/analytics', async (c) => {
  const appId = c.req.param('appId')!;
  await requireConsoleAppOwner(c, appId);
  const row = await loadRow(c, appId);
  return c.json(rowToJson(row));
});

analyticsRoutes.put('/apps/:appId/analytics', async (c) => {
  const appId = c.req.param('appId')!;
  await requireConsoleAppOwner(c, appId);
  let body: AnalyticsBody;
  try {
    body = (await c.req.json()) as AnalyticsBody;
  } catch {
    throw new HttpError(400, 'invalid json');
  }

  const ga4 = normalize(body.ga4);
  const plausible = normalize(body.plausible);
  const customHead = normalize(body.custom_head);

  if (ga4 && !GA4_RE.test(ga4)) throw new HttpError(400, 'invalid ga4 measurement id');
  if (plausible && !DOMAIN_RE.test(plausible)) throw new HttpError(400, 'invalid plausible domain');
  if (customHead && customHead.length > CUSTOM_HEAD_MAX)
    throw new HttpError(400, `custom_head exceeds ${CUSTOM_HEAD_MAX} bytes`);

  // Preserve cf_beacon_token (admin-managed, not settable from this endpoint)
  const existing = await loadRow(c, appId);
  await c.env.DB.prepare(
    `INSERT INTO app_analytics (app_id, cf_beacon_token, ga4, plausible, custom_head, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(app_id) DO UPDATE SET
         ga4 = excluded.ga4,
         plausible = excluded.plausible,
         custom_head = excluded.custom_head,
         updated_at = excluded.updated_at`,
  )
    .bind(appId, existing?.cf_beacon_token ?? null, ga4, plausible, customHead, Date.now())
    .run();

  const fresh = await loadRow(c, appId);
  return c.json(rowToJson(fresh));
});

function normalize(v: string | null | undefined): string | null {
  if (v == null) return null;
  const trimmed = String(v).trim();
  return trimmed === '' ? null : trimmed;
}

// -----------------------------------------------------------------------------
// Internal: admin Worker writes the CF Web Analytics site_token here after
// minting it via the CF API. Authenticated via a shared X-Internal-Token
// header (also set as a CF Worker secret). Bypasses requireOwner since the
// admin Worker runs this on behalf of the creator at provision time.
// -----------------------------------------------------------------------------

analyticsRoutes.put('/internal/apps/:appId/analytics/cf-token', async (c) => {
  const appId = c.req.param('appId')!;
  if (!APP_ID_RE.test(appId)) return c.text('invalid app id', 400);
  // admin → backend runs on the provisioning control plane → ADMIN_PROVISION_TOKEN,
  // over the service binding only (#489).
  if (!isInternalCall(c)) return c.text('forbidden', 403);

  let body: { cf_beacon_token?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.text('invalid json', 400);
  }
  const token = (body.cf_beacon_token ?? '').trim();
  if (!CF_TOKEN_RE.test(token)) return c.text('invalid cf_beacon_token', 400);

  await c.env.DB.prepare(
    `INSERT INTO app_analytics (app_id, cf_beacon_token, ga4, plausible, custom_head, updated_at)
     VALUES (?, ?, NULL, NULL, NULL, ?)
     ON CONFLICT(app_id) DO UPDATE SET
       cf_beacon_token = excluded.cf_beacon_token,
       updated_at = excluded.updated_at`,
  )
    .bind(appId, token, Date.now())
    .run();
  return c.json({ ok: true, appId, cfBeaconToken: token });
});

// -----------------------------------------------------------------------------
// Stats query (owner-only): aggregate page views, top paths, referrers,
// countries, device split from Workers Analytics Engine via the SQL API.
// -----------------------------------------------------------------------------

const STATS_DAYS_DEFAULT = 7;
const STATS_DAYS_MAX = 90;
const STATS_PATH_RE = /^[\x20-\x7e]{1,256}$/;

/** A `?path=` that can sit inside a single-quoted SQL literal verbatim. */
export function isSafeStatsPath(path: string): boolean {
  return STATS_PATH_RE.test(path) && !path.includes("'") && !path.includes('\\');
}
/**
 * Analytics Engine dataset the stats queries read. Must equal the `dataset`
 * of the ANALYTICS binding in wrangler.toml, which is where the ingest
 * endpoint writes; nothing else ties the two names together.
 */
export const STATS_DATASET = 'fas_app_analytics';

interface StatsRow {
  total_views: number;
  unique_paths: number;
  /** Time series — entries are `{t, views}` where `t` is a YYYY-MM-DD
   *  for bucket=day, YYYY-MM-DD HH:00:00 for bucket=hour. The envelope's
   *  `bucket` field tells you which to expect. */
  series: Array<{ t: string; views: number }>;
  top_paths: Array<{ path: string; views: number }>;
  top_referrers: Array<{ referrer: string; views: number }>;
  top_countries: Array<{ country: string; views: number }>;
  device_split: Array<{ device: string; views: number }>;
}

interface OwnedAppRow {
  id: string;
}

interface SummaryRow {
  appId: string;
  views: number;
  unique_paths?: number;
  country?: string;
}

async function cfAnalyticsSql<T = Record<string, unknown>>(
  env: Env & { CF_ACCOUNT_ID?: string; CF_ANALYTICS_API_TOKEN?: string },
  sql: string,
): Promise<T[]> {
  if (!env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_API_TOKEN) {
    throw new HttpError(503, 'stats not configured (missing CF_ACCOUNT_ID/CF_ANALYTICS_API_TOKEN)');
  }
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.CF_ANALYTICS_API_TOKEN}`,
        'Content-Type': 'text/plain',
      },
      body: sql,
    },
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new HttpError(502, `CF Analytics SQL failed (${res.status}): ${detail.slice(0, 200)}`);
  }
  const json = (await res.json()) as { data?: T[] };
  return json.data ?? [];
}

// Creator list summary. This is deliberately separate from the per-app stats
// endpoint below: the dashboard list needs only three small KPIs, and fetching
// the full six-query report once per card made opening a large creator account
// scale linearly with its app count.
analyticsRoutes.get('/analytics/summary', async (c) => {
  const user = await requireConsoleUser(c);
  const days = Math.min(
    STATS_DAYS_MAX,
    Math.max(1, Number(c.req.query('days') ?? STATS_DAYS_DEFAULT) | 0),
  );
  const owned = await c.env.DB.prepare(`SELECT id FROM apps WHERE owner_id = ? AND ${FAS_APP_ROWS}`)
    .bind(user.id)
    .all<OwnedAppRow>();
  // IDs originate in the apps table but retain the public app-id constraint
  // before they are embedded in the Analytics Engine SQL literal list.
  const appIds = (owned.results ?? []).map((row) => row.id).filter((id) => APP_ID_RE.test(id));
  const summaries: Record<
    string,
    { total_views: number; unique_paths: number; top_country: string | null }
  > = {};
  for (const appId of appIds)
    summaries[appId] = { total_views: 0, unique_paths: 0, top_country: null };
  if (appIds.length === 0) return c.json({ days, summaries });

  const effectiveTime = `if(length(doubles) > 1, fromUnixTimestamp64Milli(toInt64(double2)), timestamp)`;
  const ids = appIds.map((id) => `'${id}'`).join(', ');
  const where = `WHERE index1 IN (${ids}) AND blob2 = 'pageview' AND ${effectiveTime} > NOW() - INTERVAL '${days}' DAY`;
  const totalsQ = `SELECT index1 AS appId, SUM(_sample_interval) AS views, COUNT(DISTINCT blob3) AS unique_paths FROM ${STATS_DATASET} ${where} GROUP BY appId`;
  // Analytics Engine speaks ClickHouse SQL; LIMIT 1 BY gives one top country
  // per owned app without loading a country list per card into the browser.
  const countriesQ = `SELECT index1 AS appId, blob5 AS country, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} AND blob5 != '' GROUP BY appId, country ORDER BY appId, views DESC LIMIT 1 BY appId`;
  const env = c.env as Env & { CF_ACCOUNT_ID?: string; CF_ANALYTICS_API_TOKEN?: string };
  try {
    const [totals, countries] = await Promise.all([
      cfAnalyticsSql<SummaryRow>(env, totalsQ),
      cfAnalyticsSql<SummaryRow>(env, countriesQ),
    ]);
    for (const row of totals) {
      const summary = summaries[row.appId];
      if (summary) {
        summary.total_views = Number(row.views) || 0;
        summary.unique_paths = Number(row.unique_paths) || 0;
      }
    }
    for (const row of countries) {
      const summary = summaries[row.appId];
      if (summary) summary.top_country = row.country || null;
    }
    return c.json({ days, summaries });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, err instanceof Error ? err.message : 'summary query failed');
  }
});

analyticsRoutes.get('/apps/:appId/analytics/stats', async (c) => {
  const appId = c.req.param('appId')!;
  await requireConsoleAppOwner(c, appId);
  const days = Math.min(
    STATS_DAYS_MAX,
    Math.max(1, Number(c.req.query('days') ?? STATS_DAYS_DEFAULT) | 0),
  );
  // `?kind=` filters which event kind the stats describe. Defaults to
  // 'pageview' so existing dashboard consumers keep working. Validated
  // against the same regex the ingest endpoint uses so we can't be
  // tricked into SQL-injecting through the WHERE clause.
  const kindParam = (c.req.query('kind') ?? 'pageview').trim().toLowerCase();
  if (!EVENT_KIND_RE.test(kindParam)) throw new HttpError(400, 'invalid kind');
  // `?path=` narrows the whole stats response to a single page path —
  // powers the path-drill-down view. It is embedded in the SQL literal, so
  // it is allowlisted rather than escaped: printable ASCII, 1-256 chars
  // (the ingest endpoint's PATH_MAX), and never a quote or backslash —
  // doubling quotes alone let `x\' OR 1=1 --` close the literal (#488).
  // Empty / omitted = no path filter, dashboard shows aggregate.
  const pathParam = c.req.query('path') ?? '';
  if (pathParam && !isSafeStatsPath(pathParam)) throw new HttpError(400, 'invalid path');
  const pathClause = pathParam ? ` AND blob3 = '${pathParam}'` : '';
  // `?bucket=hour|day` controls the series granularity. When omitted, we
  // auto-pick: days=1 → hour (24 points, useful for spike investigation),
  // days≥2 → day (saner for week / month / quarter views). Forcing hour
  // on a 90-day window is allowed but returns 2160 points — UI's call.
  const bucketParam = (c.req.query('bucket') ?? '').trim().toLowerCase();
  const bucket: 'hour' | 'day' =
    bucketParam === 'hour' || bucketParam === 'day' ? bucketParam : days <= 1 ? 'hour' : 'day';
  const seriesGroup = bucket === 'hour' ? 'toStartOfHour' : 'toStartOfDay';
  // Effective event time: prefer the client-recorded `t` stored in
  // doubles[1] (for offline-replayed events), fall back to the server
  // timestamp for events written before doubles[1] existed.
  // ClickHouse-flavoured SQL accepted by CF Analytics Engine.
  const effectiveTime = `if(length(doubles) > 1, fromUnixTimestamp64Milli(toInt64(double2)), timestamp)`;
  const sinceClause = `${effectiveTime} > NOW() - INTERVAL '${days}' DAY`;
  // Quote-safe: appId + kindParam are regex-validated. pathClause has
  // its embedded single quotes doubled per SQL convention. STATS_DATASET
  // is a constant.
  const where = `WHERE index1 = '${appId}' AND blob2 = '${kindParam}'${pathClause} AND ${sinceClause}`;

  const totalsQ = `SELECT SUM(_sample_interval) AS views, COUNT(DISTINCT blob3) AS uniq_paths FROM ${STATS_DATASET} ${where}`;
  const seriesQ = `SELECT ${seriesGroup}(${effectiveTime}) AS t, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} GROUP BY t ORDER BY t ASC`;
  const pathsQ = `SELECT blob3 AS path, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} GROUP BY path ORDER BY views DESC LIMIT 10`;
  const refsQ = `SELECT blob4 AS referrer, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} AND blob4 != '' GROUP BY referrer ORDER BY views DESC LIMIT 10`;
  const ctyQ = `SELECT blob5 AS country, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} AND blob5 != '' GROUP BY country ORDER BY views DESC LIMIT 10`;
  const devQ = `SELECT blob6 AS device, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} GROUP BY device`;

  const env = c.env as Env & { CF_ACCOUNT_ID?: string; CF_ANALYTICS_API_TOKEN?: string };
  try {
    const [totals, series, paths, refs, ctys, devs] = await Promise.all([
      cfAnalyticsSql<{ views: number; uniq_paths: number }>(env, totalsQ),
      cfAnalyticsSql<{ t: string; views: number }>(env, seriesQ),
      cfAnalyticsSql<{ path: string; views: number }>(env, pathsQ),
      cfAnalyticsSql<{ referrer: string; views: number }>(env, refsQ),
      cfAnalyticsSql<{ country: string; views: number }>(env, ctyQ),
      cfAnalyticsSql<{ device: string; views: number }>(env, devQ),
    ]);
    const body: StatsRow = {
      total_views: Number(totals[0]?.views ?? 0),
      unique_paths: Number(totals[0]?.uniq_paths ?? 0),
      series: series.map((r) => ({ t: r.t, views: Number(r.views) })),
      top_paths: paths.map((r) => ({ path: r.path, views: Number(r.views) })),
      top_referrers: refs.map((r) => ({ referrer: r.referrer, views: Number(r.views) })),
      top_countries: ctys.map((r) => ({ country: r.country, views: Number(r.views) })),
      device_split: devs.map((r) => ({ device: r.device, views: Number(r.views) })),
    };
    return c.json({ appId, days, kind: kindParam, bucket, path: pathParam || null, stats: body });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, err instanceof Error ? err.message : 'stats query failed');
  }
});

// -----------------------------------------------------------------------------
// Custom events index: lists the distinct event kinds that have fired for
// this app, with counts. Powers the "Custom events" panel in the creator
// dashboard. Excludes 'pageview' from the list since pageviews are already
// the headline metric — separating them prevents pageview from drowning out
// the actual custom events.
// -----------------------------------------------------------------------------

analyticsRoutes.get('/apps/:appId/analytics/events', async (c) => {
  const appId = c.req.param('appId')!;
  await requireConsoleAppOwner(c, appId);
  const days = Math.min(
    STATS_DAYS_MAX,
    Math.max(1, Number(c.req.query('days') ?? STATS_DAYS_DEFAULT) | 0),
  );
  const effectiveTime = `if(length(doubles) > 1, fromUnixTimestamp64Milli(toInt64(double2)), timestamp)`;
  const sinceClause = `${effectiveTime} > NOW() - INTERVAL '${days}' DAY`;
  const where = `WHERE index1 = '${appId}' AND blob2 != 'pageview' AND ${sinceClause}`;

  // Top 20 event kinds by count. 20 is plenty for any sensible app —
  // creators with more than ~5 event kinds are usually over-instrumenting.
  const kindsQ = `SELECT blob2 AS kind, SUM(_sample_interval) AS count FROM ${STATS_DATASET} ${where} GROUP BY kind ORDER BY count DESC LIMIT 20`;

  const env = c.env as Env & { CF_ACCOUNT_ID?: string; CF_ANALYTICS_API_TOKEN?: string };
  try {
    const rows = await cfAnalyticsSql<{ kind: string; count: number }>(env, kindsQ);
    const events = rows.map((r) => ({ kind: r.kind, count: Number(r.count) }));
    const total = events.reduce((sum, e) => sum + e.count, 0);
    return c.json({ appId, days, total_events: total, events });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, err instanceof Error ? err.message : 'events query failed');
  }
});

// -----------------------------------------------------------------------------
// Live view: visitors active in the last 5 minutes. Cheap query — no
// aggregation across days, just `WHERE timestamp > NOW() - INTERVAL '5' MINUTE`.
// The dashboard polls this every 30s to show a "X right now" counter, the
// hottest paths in the last 5 minutes, and a small recency feed.
// -----------------------------------------------------------------------------

analyticsRoutes.get('/apps/:appId/analytics/live', async (c) => {
  const appId = c.req.param('appId')!;
  await requireConsoleAppOwner(c, appId);
  // Use server-write timestamp here (not the effectiveTime two-stage
  // expression) — offline-replayed events legitimately *are* recent
  // network arrivals even if their client-side `t` is older. The whole
  // point of "live" is "things hitting our edge right now."
  const since = `timestamp > NOW() - INTERVAL '5' MINUTE`;
  const where = `WHERE index1 = '${appId}' AND blob2 = 'pageview' AND ${since}`;

  const totalsQ = `SELECT SUM(_sample_interval) AS views, COUNT(DISTINCT blob3) AS uniq_paths FROM ${STATS_DATASET} ${where}`;
  const pathsQ = `SELECT blob3 AS path, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} GROUP BY path ORDER BY views DESC LIMIT 5`;

  const env = c.env as Env & { CF_ACCOUNT_ID?: string; CF_ANALYTICS_API_TOKEN?: string };
  try {
    const [totals, paths] = await Promise.all([
      cfAnalyticsSql<{ views: number; uniq_paths: number }>(env, totalsQ),
      cfAnalyticsSql<{ path: string; views: number }>(env, pathsQ),
    ]);
    return c.json({
      appId,
      window_minutes: 5,
      views: Number(totals[0]?.views ?? 0),
      unique_paths: Number(totals[0]?.uniq_paths ?? 0),
      top_paths: paths.map((r) => ({ path: r.path, views: Number(r.views) })),
    });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, err instanceof Error ? err.message : 'live query failed');
  }
});

// -----------------------------------------------------------------------------
// Admin platform aggregate — cross-app totals + top apps + top countries +
// daily series. Gated on the ADMIN_GITHUB_LOGINS env list (small allowlist of
// trusted operators). The dataset already has every app's events; the
// difference vs the per-app stats endpoint is just dropping the `index1 = X`
// filter so the GROUP BY can roll up across the whole platform.
// -----------------------------------------------------------------------------

analyticsRoutes.get('/analytics/admin/platform', async (c) => {
  await requireAdmin(c);
  const days = Math.min(
    STATS_DAYS_MAX,
    Math.max(1, Number(c.req.query('days') ?? STATS_DAYS_DEFAULT) | 0),
  );
  const bucketParam = (c.req.query('bucket') ?? '').trim().toLowerCase();
  const bucket: 'hour' | 'day' =
    bucketParam === 'hour' || bucketParam === 'day' ? bucketParam : days <= 1 ? 'hour' : 'day';
  const seriesGroup = bucket === 'hour' ? 'toStartOfHour' : 'toStartOfDay';
  const effectiveTime = `if(length(doubles) > 1, fromUnixTimestamp64Milli(toInt64(double2)), timestamp)`;
  // Note: no `index1 = '<appId>'` filter here. We aggregate across every
  // app on this backend's dataset. blob1 carries the appId so GROUP BY
  // blob1 surfaces the top apps without an index scan.
  const sinceClause = `${effectiveTime} > NOW() - INTERVAL '${days}' DAY`;
  const where = `WHERE blob2 = 'pageview' AND ${sinceClause}`;

  const totalsQ = `SELECT SUM(_sample_interval) AS views, COUNT(DISTINCT blob1) AS active_apps FROM ${STATS_DATASET} ${where}`;
  const seriesQ = `SELECT ${seriesGroup}(${effectiveTime}) AS t, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} GROUP BY t ORDER BY t ASC`;
  const topAppsQ = `SELECT blob1 AS app, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} GROUP BY app ORDER BY views DESC LIMIT 20`;
  const topCtyQ = `SELECT blob5 AS country, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} AND blob5 != '' GROUP BY country ORDER BY views DESC LIMIT 10`;
  const devQ = `SELECT blob6 AS device, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} GROUP BY device`;
  // Total custom events (all non-pageview kinds) — a small headline number
  // that says "is anyone actually using the SDK?" without paying for the
  // full per-kind breakdown.
  const customQ = `SELECT SUM(_sample_interval) AS c FROM ${STATS_DATASET} WHERE blob2 != 'pageview' AND ${sinceClause}`;

  const env = c.env as Env & { CF_ACCOUNT_ID?: string; CF_ANALYTICS_API_TOKEN?: string };
  try {
    const [totals, series, topApps, topCtys, devs, custom] = await Promise.all([
      cfAnalyticsSql<{ views: number; active_apps: number }>(env, totalsQ),
      cfAnalyticsSql<{ t: string; views: number }>(env, seriesQ),
      cfAnalyticsSql<{ app: string; views: number }>(env, topAppsQ),
      cfAnalyticsSql<{ country: string; views: number }>(env, topCtyQ),
      cfAnalyticsSql<{ device: string; views: number }>(env, devQ),
      cfAnalyticsSql<{ c: number }>(env, customQ),
    ]);
    return c.json({
      days,
      bucket,
      total_views: Number(totals[0]?.views ?? 0),
      active_apps: Number(totals[0]?.active_apps ?? 0),
      custom_events: Number(custom[0]?.c ?? 0),
      series: series.map((r) => ({ t: r.t, views: Number(r.views) })),
      top_apps: topApps.map((r) => ({ app: r.app, views: Number(r.views) })),
      top_countries: topCtys.map((r) => ({ country: r.country, views: Number(r.views) })),
      device_split: devs.map((r) => ({ device: r.device, views: Number(r.views) })),
    });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, err instanceof Error ? err.message : 'platform stats failed');
  }
});

// -----------------------------------------------------------------------------
// Admin cross-app usage (#271) — one row per published app, so the admin
// dashboard can list every app with its page views, a daily trend, and a flag
// for apps that recorded nothing (usually a missing analytics loader). Unlike
// /analytics/admin/platform (top 20 only), apps come from the D1 `apps` table,
// so zero-traffic apps are listed too. Uses only what the loader already
// records: there is no visitor identifier in the dataset (cookieless, no IP),
// so "unique paths" stands in where a per-visitor count would go.
// -----------------------------------------------------------------------------

export interface AdminAppUsage {
  id: string;
  owner: string;
  views: number;
  unique_paths: number;
  /** One entry per UTC day in the window, oldest first; days without views are 0. */
  series: Array<{ t: string; views: number }>;
  /** True when the app recorded no page views in the window. */
  no_views: boolean;
}

export interface AdminUsageReport {
  days: number;
  totals: {
    views: number;
    apps: number;
    apps_with_views: number;
    apps_without_views: number;
    series: Array<{ t: string; views: number }>;
  };
  apps: AdminAppUsage[];
  /** Views recorded under app ids that aren't in the apps table (e.g. since unpublished). */
  unregistered: Array<{ id: string; views: number }>;
}

/** UTC day keys (YYYY-MM-DD) covering a rolling `days` window that ends at `now`. */
export function usageDayKeys(days: number, now: number): string[] {
  const keys: string[] = [];
  const dayMs = 86_400_000;
  const first = Math.floor((now - days * dayMs) / dayMs);
  const last = Math.floor(now / dayMs);
  for (let d = first; d <= last; d++) keys.push(new Date(d * dayMs).toISOString().slice(0, 10));
  return keys;
}

/** Joins the registered apps with Analytics Engine rows into the dashboard report. */
export function buildAdminUsage(
  apps: Array<{ id: string; owner_login: string }>,
  totals: Array<{ appId: string; views: number; unique_paths: number }>,
  series: Array<{ appId: string; t: string; views: number }>,
  days: number,
  now: number,
): AdminUsageReport {
  const keys = usageDayKeys(days, now);
  const byApp = new Map<string, AdminAppUsage>();
  for (const a of apps) {
    byApp.set(a.id, {
      id: a.id,
      owner: a.owner_login,
      views: 0,
      unique_paths: 0,
      series: keys.map((t) => ({ t, views: 0 })),
      no_views: true,
    });
  }
  const unregistered: Array<{ id: string; views: number }> = [];
  for (const row of totals) {
    const views = Number(row.views) || 0;
    const usage = byApp.get(row.appId);
    if (!usage) {
      if (views > 0) unregistered.push({ id: row.appId, views });
      continue;
    }
    usage.views = views;
    usage.unique_paths = Number(row.unique_paths) || 0;
    usage.no_views = views === 0;
  }
  const keyIndex = new Map(keys.map((k, i) => [k, i]));
  const totalSeries = keys.map((t) => ({ t, views: 0 }));
  for (const row of series) {
    const usage = byApp.get(row.appId);
    const i = keyIndex.get(String(row.t).slice(0, 10));
    const appPoint = i === undefined ? undefined : usage?.series[i];
    const totalPoint = i === undefined ? undefined : totalSeries[i];
    if (!appPoint || !totalPoint) continue;
    const views = Number(row.views) || 0;
    appPoint.views += views;
    totalPoint.views += views;
  }
  const list = [...byApp.values()].sort((a, b) => b.views - a.views || a.id.localeCompare(b.id));
  const withViews = list.filter((a) => !a.no_views).length;
  return {
    days,
    totals: {
      views: list.reduce((sum, a) => sum + a.views, 0),
      apps: list.length,
      apps_with_views: withViews,
      apps_without_views: list.length - withViews,
      series: totalSeries,
    },
    apps: list,
    unregistered: unregistered.sort((a, b) => b.views - a.views).slice(0, 20),
  };
}

analyticsRoutes.get('/analytics/admin/apps', async (c) => {
  await requireAdmin(c);
  const days = Math.min(
    STATS_DAYS_MAX,
    Math.max(1, Number(c.req.query('days') ?? STATS_DAYS_DEFAULT) | 0),
  );
  const registered = await c.env.DB.prepare(
    "SELECT id, owner_login FROM apps WHERE store = 'apps' ORDER BY id",
  ).all<{ id: string; owner_login: string }>();
  const apps = (registered.results ?? []).filter((a) => APP_ID_RE.test(a.id));

  const effectiveTime = `if(length(doubles) > 1, fromUnixTimestamp64Milli(toInt64(double2)), timestamp)`;
  const where = `WHERE blob2 = 'pageview' AND ${effectiveTime} > NOW() - INTERVAL '${days}' DAY`;
  const totalsQ = `SELECT index1 AS appId, SUM(_sample_interval) AS views, COUNT(DISTINCT blob3) AS unique_paths FROM ${STATS_DATASET} ${where} GROUP BY appId LIMIT 10000`;
  const seriesQ = `SELECT index1 AS appId, toStartOfDay(${effectiveTime}) AS t, SUM(_sample_interval) AS views FROM ${STATS_DATASET} ${where} GROUP BY appId, t LIMIT 10000`;
  const env = c.env as Env & { CF_ACCOUNT_ID?: string; CF_ANALYTICS_API_TOKEN?: string };
  try {
    const [totals, series] = await Promise.all([
      cfAnalyticsSql<{ appId: string; views: number; unique_paths: number }>(env, totalsQ),
      cfAnalyticsSql<{ appId: string; t: string; views: number }>(env, seriesQ),
    ]);
    return c.json(buildAdminUsage(apps, totals, series, days, Date.now()));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, err instanceof Error ? err.message : 'usage query failed');
  }
});

// -----------------------------------------------------------------------------
// Diagnostics — what's blocking analytics from showing data for this app.
// Called by the dashboard when total_views=0 so we render a smart empty
// state instead of "no data yet :)". Each check is best-effort; failures
// degrade the verdict to "unknown" rather than failing the request.
// -----------------------------------------------------------------------------

/** An ungrouped SUM has one observation; a missing result is not a zero. */
function diagnosticCount(rows: unknown): number {
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error('invalid analytics count');
  const row = rows[0];
  if (!row || typeof row !== 'object' || !Object.hasOwn(row, 'c'))
    throw new Error('invalid analytics count');
  const value = row.c;
  // SQL SUM may return null for an empty input. Empty strings and unrelated
  // JSON values must not coerce to a false zero observation.
  if (
    value !== null &&
    typeof value !== 'number' &&
    (typeof value !== 'string' || value.trim() === '')
  )
    throw new Error('invalid analytics count');
  const count = Number(value);
  if (!Number.isFinite(count) || count < 0) throw new Error('invalid analytics count');
  return count;
}

analyticsRoutes.get('/apps/:appId/analytics/diagnostics', async (c) => {
  const appId = c.req.param('appId')!;
  await requireConsoleAppOwner(c, appId);

  const env = c.env as Env & {
    ANALYTICS?: AnalyticsEngineDataset;
    CF_ACCOUNT_ID?: string;
    CF_ANALYTICS_API_TOKEN?: string;
  };

  // 1. BYO/auto config wired?
  const row = await loadRow(c, appId);
  const cfBeaconConfigured = !!(row?.cf_beacon_token && CF_TOKEN_RE.test(row.cf_beacon_token));
  const byoConfigured = !!(row?.ga4 || row?.plausible || row?.custom_head);

  // 2. Dataset binding wired in wrangler?
  const datasetBound = !!env.ANALYTICS;

  // 3. Stats query path works? (CF API token + account id)
  const statsQueryable = !!(env.CF_ACCOUNT_ID && env.CF_ANALYTICS_API_TOKEN);

  // 4. Any events ever received for this app? Wide window — 90 days —
  //    so we don't keep saying "no data" if traffic happened weeks ago.
  let eventsEver: boolean | null = null;
  let eventsLast24h: number | null = null;
  let statsQuerySucceeded: boolean | null = null;
  if (datasetBound && statsQueryable) {
    try {
      const q = `SELECT SUM(_sample_interval) AS c FROM ${STATS_DATASET} WHERE index1 = '${appId}' AND timestamp > NOW() - INTERVAL '90' DAY`;
      const rows = await cfAnalyticsSql<{ c: number }>(env, q);
      const q24 = `SELECT SUM(_sample_interval) AS c FROM ${STATS_DATASET} WHERE index1 = '${appId}' AND blob2 = 'pageview' AND timestamp > NOW() - INTERVAL '1' DAY`;
      const rows24 = await cfAnalyticsSql<{ c: number }>(env, q24);
      // Publish the two observations together: a partial report is not proof
      // of a zero count in the window whose query failed.
      const ever = diagnosticCount(rows);
      const recent = diagnosticCount(rows24);
      eventsEver = ever > 0;
      eventsLast24h = recent;
      statsQuerySucceeded = true;
    } catch {
      // Do not return provider error bodies or infer no traffic from a failure.
      statsQuerySucceeded = false;
    }
  }

  // 5. Verdict — what should the dashboard tell the creator to do next?
  // Worst-actionable-thing-first. The UI renders the first non-ok item.
  let verdict:
    | 'ok'
    | 'never_seen_event'
    | 'no_dataset_binding'
    | 'no_stats_query'
    | 'query_unavailable'
    | 'silent_24h';
  if (!datasetBound) verdict = 'no_dataset_binding';
  else if (!statsQueryable) verdict = 'no_stats_query';
  else if (!statsQuerySucceeded) verdict = 'query_unavailable';
  else if (!eventsEver) verdict = 'never_seen_event';
  else if (eventsLast24h === 0) verdict = 'silent_24h';
  else verdict = 'ok';

  return c.json({
    appId,
    verdict,
    checks: {
      cf_beacon_configured: cfBeaconConfigured,
      byo_tag_configured: byoConfigured,
      dataset_bound: datasetBound,
      stats_queryable: statsQueryable,
      stats_query_succeeded: statsQuerySucceeded,
      events_ever: eventsEver,
      events_last_24h: eventsLast24h,
    },
    loader_url: `https://api.freeappstore.online/v1/analytics.js?app=${appId}`,
  });
});

// -----------------------------------------------------------------------------
// Event ingest: every page load from the platform loader script sends a
// sendBeacon to /v1/analytics/event. We write one row to Workers Analytics
// Engine per event (app_id, path, referrer host, country, user-agent class).
// No PII — IP and full UA are dropped server-side; only the bot/mobile/
// desktop classification is recorded. Public endpoint (no auth) because
// it's called from every visitor's browser; rate-limited by CF edge.
// -----------------------------------------------------------------------------

const EVENT_KIND_RE = /^[a-z][a-z0-9_]{0,31}$/;
const PATH_MAX = 256;
const REFERRER_HOST_MAX = 120;
const PROPS_MAX = 8;

interface EventBody {
  /** Required app id (slug). Validated server-side; events with a bad id are dropped. */
  app?: string;
  /** Event kind: 'pageview' (default) or a creator-defined custom event like 'purchase'. */
  kind?: string;
  /** Page path (URL pathname). Truncated to PATH_MAX. */
  path?: string;
  /** Document.referrer's hostname only (we drop the path to keep things PII-light). */
  referrer?: string;
  /** Optional small bag of custom-event properties. Strings only; ≤8 entries; ≤64 chars each. */
  props?: Record<string, unknown>;
  /** Client-recorded event time (epoch ms). Used for offline-replayed events
   *  so they end up on the right day in the dashboard. Rejected if more than
   *  72h old or in the future (clock-skew defense). */
  t?: number;
  /** Batch wrapper: when set, every entry is treated as an EventBody (with
   *  optional `t`). Used by the loader to flush its IDB outbox in one POST. */
  events?: EventBody[];
  /** Request-local replay receipts; indices are never stored as visitor identifiers. */
  replay?: boolean;
}

const MAX_BATCH = 100;
const T_WINDOW_MS = 72 * 60 * 60 * 1000; // accept replays up to 72h old

function effectiveTimestamp(t: number | undefined, nowMs: number): number {
  if (typeof t !== 'number' || !Number.isFinite(t)) return nowMs;
  // Allow events up to 72h in the past, ~5min in the future (clock skew). Out-of-window → snap to now.
  if (t > nowMs + 5 * 60 * 1000) return nowMs;
  if (t < nowMs - T_WINDOW_MS) return nowMs;
  return t;
}

function classifyUA(ua: string | null): 'bot' | 'mobile' | 'desktop' {
  if (!ua) return 'desktop';
  if (/bot|crawler|spider|curl|wget|python|node/i.test(ua)) return 'bot';
  if (/iphone|android|mobile/i.test(ua)) return 'mobile';
  return 'desktop';
}

function safeReferrerHost(raw: string | null | undefined): string {
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return u.hostname.slice(0, REFERRER_HOST_MAX);
  } catch {
    return '';
  }
}

function flattenProps(props: Record<string, unknown> | undefined): string {
  if (!props) return '';
  const entries = Object.entries(props).slice(0, PROPS_MAX);
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (k.length > 32) continue;
    out[k] = String(v).slice(0, 64);
  }
  return JSON.stringify(out);
}

// Per-(app, IP, kind) sampling rate ceiling. ~99% of legit traffic stays
// well under this; runaway clients (bot loops, broken SPA emitting on
// every render) get auto-sampled-down. In-memory cache means the limit is
// per-isolate, not global — close enough for cost protection.
const SAMPLE_BUCKET_SECONDS = 10;
const SAMPLE_MAX_PER_BUCKET = 50;
const sampleBuckets = new Map<string, { windowStart: number; count: number }>();

function shouldAccept(key: string, now: number): boolean {
  const windowStart = Math.floor(now / 1000 / SAMPLE_BUCKET_SECONDS) * SAMPLE_BUCKET_SECONDS;
  const cur = sampleBuckets.get(key);
  if (!cur || cur.windowStart !== windowStart) {
    sampleBuckets.set(key, { windowStart, count: 1 });
    if (sampleBuckets.size > 1024) {
      // Bound memory — evict the oldest by clearing the map; the cost of a
      // rebuild is negligible vs. paying for unbounded AE writes.
      sampleBuckets.clear();
    }
    return true;
  }
  cur.count += 1;
  return cur.count <= SAMPLE_MAX_PER_BUCKET;
}

analyticsRoutes.post('/analytics/event', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.text('invalid json', 400);
  }
  if (!body || typeof body !== 'object') return c.text('invalid json', 400);

  const events = (body as EventBody).events;
  const items: unknown[] = Array.isArray(events) ? events.slice(0, MAX_BATCH) : [body];
  const replay = (body as EventBody).replay === true && Array.isArray(events);

  const ua = c.req.header('user-agent') ?? null;
  const uaClass = classifyUA(ua);
  if (uaClass === 'bot')
    return replay
      ? c.json({ acknowledged: items.map((_, index) => index), retryAfterMs: 0 }, 200, {
          'Cache-Control': 'no-store',
        })
      : new Response(null, { status: 204 });

  const ip = c.req.header('cf-connecting-ip') ?? '';
  const country =
    (c.req.raw as Request & { cf?: { country?: string } }).cf?.country?.slice(0, 2) ?? '';
  const dataset = (c.env as Env & { ANALYTICS?: AnalyticsEngineDataset }).ANALYTICS;
  if (replay && !dataset)
    return c.json({ error: 'analytics_unavailable' }, 503, { 'Cache-Control': 'no-store' });

  // Two body shapes: single event { app, kind, ... } or batched { events: [...] }
  // (used by the loader to flush its IndexedDB outbox after reconnecting).
  // Each entry carries its own client-recorded `t` so the dashboard places
  // it on the day it actually happened, not the flush day.
  // Public input: a malformed entry is dropped, never a 500 (#737).
  const nowMs = Date.now();
  let accepted = 0;
  const acknowledged: number[] = [];
  let retryAfterMs = 0;
  for (const [index, raw] of items.entries()) {
    // Malformed and bot events are intentional terminal discards. Rate-limited
    // valid replay events stay unacknowledged so the browser retains them.
    if (!raw || typeof raw !== 'object') {
      acknowledged.push(index);
      continue;
    }
    const item = raw as EventBody;
    const appId = typeof item.app === 'string' ? item.app.trim() : '';
    if (!APP_ID_RE.test(appId)) {
      acknowledged.push(index);
      continue;
    }
    const kind =
      item.kind === undefined
        ? 'pageview'
        : typeof item.kind === 'string'
          ? item.kind.trim().toLowerCase()
          : '';
    if (!EVENT_KIND_RE.test(kind)) {
      acknowledged.push(index);
      continue;
    }
    if (!shouldAccept(`${appId}:${ip}:${kind}`, nowMs)) {
      const windowMs = SAMPLE_BUCKET_SECONDS * 1000;
      retryAfterMs = windowMs - (nowMs % windowMs);
      continue;
    }
    if (!dataset) {
      accepted++;
      acknowledged.push(index);
      continue;
    }
    const path = typeof item.path === 'string' ? item.path.slice(0, PATH_MAX) : '/';
    const referrerHost = safeReferrerHost(
      typeof item.referrer === 'string' ? item.referrer : undefined,
    );
    const t = effectiveTimestamp(item.t, nowMs);
    dataset.writeDataPoint({
      indexes: [appId],
      blobs: [appId, kind, path, referrerHost, country, uaClass, flattenProps(item.props)],
      // doubles[0] = 1 (event count); doubles[1] = original event time (ms).
      // Stats queries prefer doubles[1] when present so replayed offline events
      // appear on the right day, not the flush day.
      doubles: [1, t],
    });
    accepted++;
    acknowledged.push(index);
  }
  if (replay)
    return c.json({ acknowledged, retryAfterMs }, 200, {
      'x-events-accepted': String(accepted),
      'Cache-Control': 'no-store',
    });
  return new Response(null, { status: 204, headers: { 'x-events-accepted': String(accepted) } });
});

// -----------------------------------------------------------------------------
// Public loader: returns JS that injects analytics tags into the page
// -----------------------------------------------------------------------------

export function buildLoaderJs(
  row: AnalyticsRow | null,
  appId: string,
  apiBase = 'https://api.freeappstore.online',
): string {
  const parts: string[] = [];
  if (row?.cf_beacon_token && CF_TOKEN_RE.test(row.cf_beacon_token)) {
    parts.push(
      `_fasAnalytics.script("https://static.cloudflareinsights.com/beacon.min.js",{defer:true,"data-cf-beacon":${JSON.stringify(JSON.stringify({ token: row.cf_beacon_token }))}});`,
    );
  }
  if (row?.ga4 && GA4_RE.test(row.ga4)) {
    const id = JSON.stringify(row.ga4);
    parts.push(
      `_fasAnalytics.script("https://www.googletagmanager.com/gtag/js?id="+${id},{async:true});`,
      `_fasAnalytics.inline("window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config',"+${id}+");");`,
    );
  }
  if (row?.plausible && DOMAIN_RE.test(row.plausible)) {
    const domain = JSON.stringify(row.plausible);
    parts.push(
      `_fasAnalytics.script("https://plausible.io/js/script.js",{defer:true,"data-domain":${domain}});`,
    );
  }
  if (row?.custom_head && row.custom_head.length <= CUSTOM_HEAD_MAX) {
    parts.push(`_fasAnalytics.raw(${JSON.stringify(row.custom_head)});`);
  }
  // First-party event pipeline. Buffers offline events in IndexedDB and
  // drains the outbox once back online — PWA-friendly. Each event carries
  // its client-recorded timestamp so replayed events land on the right day
  // in the dashboard. Replay receipts acknowledge only request-local indices.
  const beaconBase = JSON.stringify(apiBase);
  const idLit = JSON.stringify(appId);
  parts.push(`(function(){
    var URL = ${beaconBase}+"/v1/analytics/event";
    var APP = ${idLit};
    var DB_NAME = "fasA", STORE = "outbox", MAX_BUFFER = 200, MAX_BATCH = ${MAX_BATCH};
    var draining = false, retryTimer = null, retryAttempts = 0, MAX_RETRIES = 4;
    function openDB(){
      return new Promise(function(res, rej){
        try{
          var r = indexedDB.open(DB_NAME, 1);
          r.onupgradeneeded = function(e){ e.target.result.createObjectStore(STORE,{keyPath:"id",autoIncrement:true}); };
          r.onsuccess = function(){ res(r.result); };
          r.onerror = function(){ rej(); };
        }catch(e){ rej(); }
      });
    }
    function buffer(evt){
      openDB().then(function(db){
        try{
          var tx = db.transaction(STORE, "readwrite");
          var s = tx.objectStore(STORE);
          var c = s.count();
          c.onsuccess = function(){
            if (c.result < MAX_BUFFER) s.add(evt);
            // Else drop the new event; existing buffered rows remain intact.
          };
        }catch(e){}
      }).catch(function(){});
    }
    function postBatch(events){
      var body = JSON.stringify({events: events,replay:true});
      // A queued beacon is not an acknowledgement. Foreground replay also
      // avoids the 64 KiB keepalive body limit for valid large event batches.
      return fetch(URL,{method:"POST",headers:{"Content-Type":"application/json"},body:body,redirect:"error"})
        .then(function(r){ return r.status === 200 ? r.json() : null; })
        .then(function(ack){
          if (!ack || !Array.isArray(ack.acknowledged) || ack.acknowledged.length > events.length ||
              !Number.isInteger(ack.retryAfterMs) || ack.retryAfterMs < 0 || ack.retryAfterMs > ${SAMPLE_BUCKET_SECONDS * 1000}) return null;
          var seen = {};
          for (var i = 0; i < ack.acknowledged.length; i++) {
            var index = ack.acknowledged[i];
            if (!Number.isInteger(index) || index < 0 || index >= events.length || seen[index]) return null;
            seen[index] = true;
          }
          return ack;
        }).catch(function(){ return null; });
    }
    function readRows(db){
      return new Promise(function(res, rej){
        var tx = db.transaction(STORE, "readonly");
        var req = tx.objectStore(STORE).getAll(null, MAX_BUFFER);
        req.onsuccess = function(){ res(req.result || []); };
        req.onerror = tx.onabort = function(){ rej(); };
      });
    }
    function removeRows(db, rows){
      return new Promise(function(res, rej){
        var tx = db.transaction(STORE, "readwrite");
        var store = tx.objectStore(STORE);
        rows.forEach(function(row){ store.delete(row.id); });
        tx.oncomplete = function(){ res(); };
        tx.onerror = tx.onabort = function(){ rej(); };
      });
    }
    function retryAfter(delay){
      if (!delay || retryAttempts >= MAX_RETRIES) return;
      retryAttempts++;
      retryTimer = setTimeout(function(){ retryTimer = null; drain(true); }, delay);
    }
    function drain(automatic){
      if (draining || navigator.onLine === false) return;
      if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
      if (automatic !== true) retryAttempts = 0;
      draining = true;
      openDB().then(function(db){
        return readRows(db).then(function(rows){
          function next(offset){
            var batch = rows.slice(offset, offset + MAX_BATCH);
            if (!batch.length || navigator.onLine === false) return;
            var events = batch.map(function(row){ var evt = Object.assign({}, row); delete evt.id; return evt; });
            return postBatch(events).then(function(ack){
              if (!ack) return;
              return removeRows(db, ack.acknowledged.map(function(index){ return batch[index]; })).then(function(){
                if (ack.acknowledged.length < batch.length) { retryAfter(ack.retryAfterMs); return; }
                return next(offset + batch.length);
              });
            });
          }
          return next(0);
        }).then(function(){ db.close(); }, function(){ db.close(); });
      }).then(function(){ draining = false; }, function(){ draining = false; });
    }
    function send(kind, props){
      var evt = {app:APP,kind:kind,path:location.pathname,referrer:document.referrer,props:props||null,t:Date.now()};
      if (navigator.onLine === false) { buffer(evt); return; }
      try{
        var body = JSON.stringify(evt);
        var ok = navigator.sendBeacon ? navigator.sendBeacon(URL, body) : false;
        if (!ok) {
          fetch(URL,{method:"POST",headers:{"Content-Type":"application/json"},body:body,keepalive:true})
            .catch(function(){ buffer(evt); });
        }
      }catch(e){ buffer(evt); }
    }
    send("pageview");
    // Drain on load (covers the case where buffered events from a prior
    // offline session still need to flush) and on the 'online' event.
    drain();
    window.addEventListener("online", drain);
    // Custom-event API for creator code.
    window.fasAnalytics = window.fasAnalytics || {};
    window.fasAnalytics.event = function(kind, props){ send(String(kind||"event"), props); };
    // SPA route-change tracking.
    var _push = history.pushState, _replace = history.replaceState;
    history.pushState = function(){ _push.apply(this, arguments); send("pageview"); };
    history.replaceState = function(){ _replace.apply(this, arguments); send("pageview"); };
    window.addEventListener("popstate", function(){ send("pageview"); });
  })();`);
  return `(function(){
  var _fasAnalytics = {
    script: function(src, attrs){
      var s = document.createElement("script");
      s.src = src;
      for (var k in attrs) { if (attrs[k] === true) s.setAttribute(k,""); else s.setAttribute(k, attrs[k]); }
      document.head.appendChild(s);
    },
    inline: function(code){
      var s = document.createElement("script");
      s.text = code;
      document.head.appendChild(s);
    },
    raw: function(html){
      var t = document.createElement("template");
      t.innerHTML = html;
      while (t.content.firstChild) document.head.appendChild(t.content.firstChild);
    }
  };
  ${parts.join('\n  ')}
})();
`;
}

// Keep cached loaders on the current replay protocol. BYO-tag edits retain the
// existing one-hour propagation window; deployment changes use a new key below.
const LOADER_CACHE_TTL_SECONDS = 3600;

analyticsRoutes.get('/analytics.js', async (c) => {
  const appId = c.req.query('app') ?? '';
  if (!APP_ID_RE.test(appId)) {
    return new Response('/* invalid app id */\n', {
      status: 200,
      headers: jsHeaders(),
    });
  }
  // Try Worker cache first — this turns most loader requests into edge cache
  // hits with zero D1 lookup. The cache key intentionally drops everything
  // except the path + query, so it deduplicates across visitor user-agents.
  const cacheUrl = `https://loader-cache/replay-ack-v1/${appId}`;
  const cache = caches.default;
  const cached = await cache.match(cacheUrl);
  if (cached) return cached;

  const row = await loadRow(c, appId);
  const body = buildLoaderJs(row, appId);
  const res = new Response(body, { status: 200, headers: jsHeaders() });
  // Clone for cache write; the original is returned to the visitor.
  c.executionCtx.waitUntil(cache.put(cacheUrl, res.clone()));
  return res;
});

function jsHeaders(): Record<string, string> {
  return {
    'content-type': 'application/javascript; charset=utf-8',
    // Browser keeps it for an hour; CF edge for the same. Owners changing
    // BYO tags accept up to 1h propagation — small price for ~100x fewer
    // origin hits. Bust by appending a query param like `?app=X&v=2` if needed.
    'cache-control': `public, max-age=${LOADER_CACHE_TTL_SECONDS}, s-maxage=${LOADER_CACHE_TTL_SECONDS}`,
    'access-control-allow-origin': '*',
  };
}

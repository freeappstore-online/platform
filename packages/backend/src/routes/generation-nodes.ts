/** Account-owned headless workers. Metadata only: never job text, tokens or model output. */
import { Hono } from 'hono';
import { APP_ID_RE } from '../lib/apps.js';
import { HttpError, requireConsoleUser } from '../lib/auth.js';
import { nativeBody, nativeDevice } from '../lib/native-companion.js';
import type { Env } from '../types.js';

export const generationNodeRoutes = new Hono<{ Bindings: Env }>();
export const NODE_STALE_MS = 90_000;
const statuses = ['idle', 'running', 'paused', 'error'];
const reasons = [
  'coder_busy',
  'ci_busy',
  'load',
  'power',
  'thermal',
  'remote_pause',
  'local_pause',
  'no_work',
  'model_error',
  'network',
  'none',
];
interface Policy {
  paused: boolean;
  mode: 'idle' | 'low';
  apps: string[];
}
interface Row {
  id: string;
  label: string;
  policy: string;
  report: string;
  createdAt: number;
  lastSeenAt: number;
}
const invalid = (): never => {
  throw new HttpError(400, 'Invalid generation node metadata.');
};
const integer = (v: unknown, max = 1_000_000_000): v is number =>
  Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= max;
function policy(value: unknown, effective = false): Policy {
  if (!value || typeof value !== 'object') return invalid();
  const p = value as Record<string, unknown>;
  if (
    (p.mode !== 'idle' && p.mode !== 'low') ||
    (!effective && typeof p.paused !== 'boolean') ||
    !Array.isArray(p.apps) ||
    p.apps.length > 50 ||
    p.apps.some((a) => typeof a !== 'string' || !APP_ID_RE.test(a))
  )
    return invalid();
  return {
    paused: effective ? p.paused === true : (p.paused as boolean),
    mode: p.mode as Policy['mode'],
    apps: [...new Set(p.apps as string[])].sort(),
  };
}
function report(body: Record<string, unknown>) {
  if (
    typeof body.version !== 'string' ||
    !/^[A-Za-z0-9.+_-]{1,80}$/.test(body.version) ||
    typeof body.platform !== 'string' ||
    !/^[A-Za-z0-9 ._()-]{1,80}$/.test(body.platform) ||
    !Array.isArray(body.capabilities) ||
    body.capabilities.length > 20 ||
    body.capabilities.some((c) => typeof c !== 'string' || !/^[A-Za-z0-9@/._+-]{1,100}$/.test(c)) ||
    typeof body.status !== 'string' ||
    !statuses.includes(body.status) ||
    (body.reason !== undefined &&
      (typeof body.reason !== 'string' || !reasons.includes(body.reason))) ||
    !integer(body.completed) ||
    !integer(body.failed)
  )
    return invalid();
  let current = null;
  if (body.current !== null && body.current !== undefined) {
    const j = body.current as Record<string, unknown>;
    if (
      !j ||
      typeof j !== 'object' ||
      typeof j.appId !== 'string' ||
      !APP_ID_RE.test(j.appId) ||
      typeof j.jobId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(j.jobId) ||
      !integer(j.completed, 100_000) ||
      !integer(j.total, 100_000) ||
      j.completed > j.total
    )
      return invalid();
    current = { appId: j.appId, jobId: j.jobId, completed: j.completed, total: j.total };
  }
  return {
    version: body.version,
    platform: body.platform,
    capabilities: [...new Set(body.capabilities)],
    status: body.status,
    reason: body.reason ?? 'none',
    current,
    completed: body.completed,
    failed: body.failed,
    effectivePolicy: policy(body.effectivePolicy, true),
  };
}
const view = (row: Row, now: number) => ({
  id: row.id,
  label: row.label,
  ...JSON.parse(row.report),
  policy: JSON.parse(row.policy),
  createdAt: row.createdAt,
  lastSeenAt: row.lastSeenAt,
  staleAt: row.lastSeenAt + NODE_STALE_MS,
  online: row.lastSeenAt + NODE_STALE_MS > now,
});
const select = `SELECT n.device_id AS id, d.label, n.policy, n.report, n.created_at AS createdAt, n.last_seen_at AS lastSeenAt
  FROM generation_nodes n JOIN native_devices d ON d.id = n.device_id`;

generationNodeRoutes.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  await next();
});
generationNodeRoutes.post('/native/generation-node/heartbeat', async (c) => {
  const device = await nativeDevice(c);
  const next = report(await nativeBody(c, 8192));
  const now = Date.now();
  // A heartbeat can seed policy once, but cannot overwrite a remote pause or edited policy.
  await c.env.DB.prepare(`INSERT INTO generation_nodes (device_id, policy, report, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET report = excluded.report, last_seen_at = excluded.last_seen_at`)
    .bind(
      device.id,
      JSON.stringify({ ...next.effectivePolicy, paused: false }),
      JSON.stringify(next),
      now,
      now,
    )
    .run();
  const row = await c.env.DB.prepare(`${select} WHERE n.device_id = ? AND d.user_id = ?`)
    .bind(device.id, device.user_id)
    .first<Row>();
  if (!row) throw new HttpError(401, 'Device was revoked.');
  return c.json({ node: view(row, now), policy: JSON.parse(row.policy), serverTime: now });
});
generationNodeRoutes.get('/generation/nodes', async (c) => {
  const user = await requireConsoleUser(c);
  const now = Date.now();
  const rows = await c.env.DB.prepare(
    `${select} WHERE d.user_id = ? AND d.expires_at > ? ORDER BY n.last_seen_at DESC LIMIT 100`,
  )
    .bind(user.id, now)
    .all<Row>();
  return c.json({ nodes: (rows.results ?? []).map((r) => view(r, now)), serverTime: now });
});
generationNodeRoutes.put('/generation/nodes/:id/policy', async (c) => {
  const user = await requireConsoleUser(c);
  const next = policy(await nativeBody(c));
  const result =
    await c.env.DB.prepare(`UPDATE generation_nodes SET policy = ? WHERE device_id = ? AND device_id IN
    (SELECT id FROM native_devices WHERE user_id = ? AND expires_at > ?)`)
      .bind(JSON.stringify(next), c.req.param('id'), user.id, Date.now())
      .run();
  if (!result.meta.changes) throw new HttpError(404, 'Generation node not found.');
  return c.json({ policy: next });
});
generationNodeRoutes.delete('/generation/nodes/:id', async (c) => {
  const user = await requireConsoleUser(c);
  const result = await c.env.DB.prepare(
    `DELETE FROM native_devices WHERE id = ? AND user_id = ? AND id IN (SELECT device_id FROM generation_nodes)`,
  )
    .bind(c.req.param('id'), user.id)
    .run();
  if (!result.meta.changes) throw new HttpError(404, 'Generation node not found.');
  return c.json({ revoked: true });
});

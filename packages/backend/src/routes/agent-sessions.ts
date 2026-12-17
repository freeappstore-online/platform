/**
 * VibeCode agent sessions — persistent project + message storage in D1.
 * Replaces localStorage (per-device) and DO SQLite (evicts after 24h).
 *
 * GET    /v1/agent/sessions              — list user's sessions
 * GET    /v1/agent/sessions/:id          — get session with messages
 * PUT    /v1/agent/sessions/:id          — create or update session
 * PUT    /v1/agent/sessions/:id/messages — update messages only
 * DELETE /v1/agent/sessions/:id          — delete a draft session (409 if bound to a published app)
 */

import { Hono } from 'hono';
import { APP_ID_RE } from '../lib/apps.js';
import { assertAppOwner, requireConsoleUser } from '../lib/auth.js';
import { parseJsonArray, parseJsonObject } from '../lib/json.js';
import { queryLimit } from '../lib/paging.js';
import type { Env } from '../types.js';

export const agentSessionRoutes = new Hono<{ Bindings: Env }>();

/** Cap message size to prevent storage abuse (300 messages, ~500KB typical max). */
const MAX_BODY_BYTES = 2_000_000;
const MAX_MESSAGES = 300;
const MAX_NAME_LENGTH = 200;
const MAX_URL_LENGTH = 2048;
/** Per user, so one account cannot grow the shared D1 (#569). */
const MAX_SESSIONS_PER_USER = 200;
const MAX_TOTAL_BYTES_PER_USER = 100_000_000;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * Whether the user's other sessions leave room for `newBytes` more (and, for a
 * new session, one more row). Returns the error response, or null if it fits.
 */
async function overQuota(
  c: { env: Env; json: (b: unknown, s: 413 | 429) => Response },
  userId: string,
  sessionId: string,
  isNew: boolean,
  newBytes: number,
): Promise<Response | null> {
  // Every stored text column counts, not just messages: deploy_state alone can
  // be ~2 MB per session (#766), and the agent worker also writes deploy_log/errors.
  const used = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(
       COALESCE(LENGTH(CAST(messages AS BLOB)), 0) +
       COALESCE(LENGTH(CAST(deploy_state AS BLOB)), 0) +
       COALESCE(LENGTH(CAST(deploy_log AS BLOB)), 0) +
       COALESCE(LENGTH(CAST(errors AS BLOB)), 0) +
       COALESCE(LENGTH(CAST(name AS BLOB)), 0) +
       COALESCE(LENGTH(CAST(app_url AS BLOB)), 0)
     ), 0) AS bytes
     FROM agent_sessions WHERE user_id = ? AND session_id != ?`,
  )
    .bind(userId, sessionId)
    .first<{ n: number; bytes: number }>();
  if (isNew && (used?.n ?? 0) >= MAX_SESSIONS_PER_USER)
    return c.json({ error: `session limit reached (${MAX_SESSIONS_PER_USER})` }, 429);
  if ((used?.bytes ?? 0) + newBytes > MAX_TOTAL_BYTES_PER_USER)
    return c.json({ error: 'stored session data limit reached; delete old sessions' }, 413);
  return null;
}

// ── List sessions ───────────────────────────────────────────────

agentSessionRoutes.get('/agent/sessions', async (c) => {
  let user: Awaited<ReturnType<typeof requireConsoleUser>> | null = null;
  try {
    user = await requireConsoleUser(c);
    const limit = queryLimit(c.req.query('limit'), 50, 200);

    const result = await c.env.DB.prepare(
      `SELECT session_id, name, app_id, app_url, deployed, deploy_state, created_at, updated_at
       FROM agent_sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?`,
    )
      .bind(user.id, limit)
      .all();

    return c.json({
      sessions: (result.results ?? []).map((r: Record<string, unknown>) => ({
        id: r.session_id,
        name: r.name,
        appId: r.app_id,
        appUrl: r.app_url,
        deployed: r.deployed === 1,
        // The last deploy phase/error from this VibeCode session. The app
        // detail page shows it so a deploy that failed inside the builder is
        // still visible after the creator navigates away (#32).
        deployState: parseJsonObject(r.deploy_state),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? (err.stack ?? null) : null;
    // Re-throw auth errors so Hono's error handler returns the correct status.
    // We still log them so repeated 401s are visible in error_log.
    console.error('[GET /agent/sessions]', msg);
    try {
      await c.env.DB.prepare(
        `INSERT INTO error_log (ts, source, user_github, context, message, stack)
         VALUES (?, 'GET /agent/sessions', ?, ?, ?, ?)`,
      )
        .bind(
          Date.now(),
          user?.githubLogin ?? null,
          JSON.stringify({ path: c.req.path }),
          msg,
          stack ? stack.slice(0, 4000) : null,
        )
        .run();
    } catch {
      // error_log write must never mask the original error
    }
    throw err;
  }
});

// ── Get session with messages ───────────────────────────────────

agentSessionRoutes.get('/agent/sessions/:id', async (c) => {
  const user = await requireConsoleUser(c);
  const sessionId = c.req.param('id')!;

  const row = await c.env.DB.prepare(
    'SELECT * FROM agent_sessions WHERE session_id = ? AND user_id = ?',
  )
    .bind(sessionId, user.id)
    .first<Record<string, unknown>>();

  if (!row) return c.json({ session: null });

  return c.json({
    session: {
      id: row.session_id,
      name: row.name,
      appId: row.app_id,
      appUrl: row.app_url,
      deployed: row.deployed === 1,
      messages: parseJsonArray(row.messages),
      deployState: parseJsonObject(row.deploy_state),
      deployLog: parseJsonArray(row.deploy_log),
      errors: parseJsonArray(row.errors),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
  });
});

// ── Create or update session ────────────────────────────────────

agentSessionRoutes.put('/agent/sessions/:id', async (c) => {
  const user = await requireConsoleUser(c);
  const sessionId = c.req.param('id')!;
  // Same ceiling as /messages below; this route used to take any size (#491).
  const raw = await c.req.text();
  const rawBytes = byteLength(raw);
  if (rawBytes > MAX_BODY_BYTES) return c.json({ error: 'body too large (max 2MB)' }, 413);
  let body: {
    name?: unknown;
    appId?: unknown;
    appUrl?: unknown;
    deployed?: unknown;
    messages?: unknown;
    deployState?: unknown;
  } | null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid body' }, 400);
  // The list returns null for an undeployed session's appId/appUrl and clients
  // send it straight back: null means "not set", same as omitted (#595).
  if (body.appId === null) delete body.appId;
  if (body.appUrl === null) delete body.appUrl;

  if (
    body.name !== undefined &&
    (typeof body.name !== 'string' || body.name.length > MAX_NAME_LENGTH)
  )
    return c.json({ error: `name must be a string of at most ${MAX_NAME_LENGTH} chars` }, 400);
  if (
    body.appUrl !== undefined &&
    (typeof body.appUrl !== 'string' || body.appUrl.length > MAX_URL_LENGTH)
  )
    return c.json({ error: `appUrl must be a string of at most ${MAX_URL_LENGTH} chars` }, 400);
  if (body.deployed !== undefined && typeof body.deployed !== 'boolean')
    return c.json({ error: 'deployed must be a boolean' }, 400);
  if (body.messages !== undefined && !Array.isArray(body.messages))
    return c.json({ error: 'messages must be an array' }, 400);
  if (
    body.deployState !== undefined &&
    (typeof body.deployState !== 'object' || body.deployState === null)
  )
    return c.json({ error: 'deployState must be an object' }, 400);
  // The admin overview and the console trust app_id, so a session may only
  // point at an app the caller owns (404 unknown / 403 someone else's).
  if (body.appId !== undefined) {
    if (typeof body.appId !== 'string' || !APP_ID_RE.test(body.appId))
      return c.json({ error: 'invalid appId' }, 400);
    await assertAppOwner(c.env, user, body.appId);
  }

  // Verify ownership: if a session with this ID already exists, it must belong to this user
  const existing = await c.env.DB.prepare('SELECT user_id FROM agent_sessions WHERE session_id = ?')
    .bind(sessionId)
    .first<{ user_id: string }>();
  if (existing && existing.user_id !== user.id) {
    return c.json({ error: 'session belongs to another user' }, 403);
  }

  const full = await overQuota(c, user.id, sessionId, !existing, rawBytes);
  if (full) return full;

  const now = Date.now();

  // Bind null for any omitted field so partial PUTs preserve the prior value.
  // (A single upsert can't do this: binding 'New App'/0 for omitted name/deployed
  //  makes excluded.* non-null, so COALESCE(excluded, prior) always clobbers —
  //  the original bug. Two statements separate "create with defaults" from
  //  "patch supplied fields".)
  const name = body.name ?? null;
  const appId = body.appId ?? null;
  const appUrl = body.appUrl ?? null;
  const deployed = body.deployed === undefined ? null : body.deployed ? 1 : 0;
  const messages = body.messages ? JSON.stringify(body.messages.slice(-MAX_MESSAGES)) : null;
  const deployState = body.deployState ? JSON.stringify(body.deployState) : null;

  await c.env.DB.batch([
    // 1. Create the row if new — DB defaults fill omitted name ('New App') / deployed (0).
    c.env.DB.prepare(
      `INSERT INTO agent_sessions (session_id, user_id, name, app_id, app_url, deployed, messages, deploy_state, created_at, updated_at)
       VALUES (?, ?, COALESCE(?, 'New App'), ?, ?, COALESCE(?, 0), ?, ?, ?, ?)
       ON CONFLICT(session_id) DO NOTHING`,
    ).bind(sessionId, user.id, name, appId, appUrl, deployed, messages, deployState, now, now),
    // 2. Patch only the supplied fields; COALESCE(?, col) preserves omitted ones.
    c.env.DB.prepare(
      `UPDATE agent_sessions SET
         name = COALESCE(?, name),
         app_id = COALESCE(?, app_id),
         app_url = COALESCE(?, app_url),
         deployed = COALESCE(?, deployed),
         messages = COALESCE(?, messages),
         deploy_state = COALESCE(?, deploy_state),
         updated_at = ?
       WHERE session_id = ? AND user_id = ?`,
    ).bind(name, appId, appUrl, deployed, messages, deployState, now, sessionId, user.id),
  ]);

  return c.json({ ok: true });
});

// ── Update messages only (called frequently during chat) ────────

agentSessionRoutes.put('/agent/sessions/:id/messages', async (c) => {
  const user = await requireConsoleUser(c);
  const sessionId = c.req.param('id')!;
  const body = await c.req.json<{ messages: unknown[] }>().catch(() => null);

  if (!Array.isArray(body?.messages)) return c.json({ error: 'messages array required' }, 400);

  const messages = body.messages.slice(-MAX_MESSAGES);
  const json = JSON.stringify(messages);
  const bytes = byteLength(json);
  if (bytes > MAX_BODY_BYTES) return c.json({ error: 'messages too large (max 2MB)' }, 413);
  const full = await overQuota(c, user.id, sessionId, false, bytes);
  if (full) return full;

  const result = await c.env.DB.prepare(
    `UPDATE agent_sessions SET messages = ?, updated_at = ? WHERE session_id = ? AND user_id = ?`,
  )
    .bind(json, Date.now(), sessionId, user.id)
    .run();
  // No row: the session was never created (or is someone else's). Saying ok
  // here hid chat history that was never being saved (#595).
  if (result.meta.changes === 0) return c.json({ error: 'session not found' }, 404);

  return c.json({ ok: true });
});

// ── Delete session ──────────────────────────────────────────────

agentSessionRoutes.delete('/agent/sessions/:id', async (c) => {
  const user = await requireConsoleUser(c);
  const sessionId = c.req.param('id')!;

  // A project bound to a published app stays: deleting the builder project must
  // not look like unpublishing the app, and never touches the app (#1055).
  const row = await c.env.DB.prepare(
    'SELECT app_id, deployed FROM agent_sessions WHERE session_id = ? AND user_id = ?',
  )
    .bind(sessionId, user.id)
    .first<{ app_id: string | null; deployed: number }>();
  if (row?.app_id || row?.deployed)
    return c.json({ error: 'this project is bound to a published app and cannot be deleted' }, 409);

  await c.env.DB.prepare('DELETE FROM agent_sessions WHERE session_id = ? AND user_id = ?')
    .bind(sessionId, user.id)
    .run();

  return c.json({ ok: true });
});

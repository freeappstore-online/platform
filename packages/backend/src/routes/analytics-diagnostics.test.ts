import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../index.js';
import { signSession } from '../lib/session.js';
import { hasSqlite, sqliteD1 } from '../lib/sqlite-d1.testutil.js';
import type { Env } from '../types.js';

const SIGNING_KEY = 'a'.repeat(64);

function diagnosticsEnv(): Env {
  const { db, d1 } = sqliteD1();
  db.prepare(
    'INSERT INTO users (id, github_id, github_login, avatar_url, created_at) VALUES (?, ?, ?, NULL, ?)',
  ).run('gh:1', 1, 'alice', Date.now());
  db.prepare('INSERT INTO apps (id, owner_login, created_at) VALUES (?, ?, ?)').run(
    'alpha',
    'alice',
    Date.now(),
  );
  return {
    DB: d1,
    SESSION_SIGNING_KEY: SIGNING_KEY,
    ANALYTICS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
    CF_ACCOUNT_ID: 'account',
    CF_ANALYTICS_API_TOKEN: 'configured-secret-token',
  } as Env;
}

async function diagnostics(env: Env, aud = 'console', userId = 'gh:1') {
  const token = await signSession(userId, SIGNING_KEY, { aud });
  return app.request(
    '/v1/apps/alpha/analytics/diagnostics',
    { headers: { Authorization: `Bearer ${token}` } },
    env,
  );
}

const countResponse = (c: number) => Response.json({ data: [{ c }] });

afterEach(() => vi.unstubAllGlobals());

describe.skipIf(!hasSqlite)('analytics diagnostics query availability (#990)', () => {
  it.each([
    [0, 0, 'never_seen_event', false],
    [4, 0, 'silent_24h', true],
    [4, 2, 'ok', true],
  ])(
    'keeps confirmed counts (%s, %s) distinct from an unavailable query',
    async (ever, recent, verdict, eventsEver) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(countResponse(ever))
        .mockResolvedValueOnce(countResponse(recent));
      vi.stubGlobal('fetch', fetchMock);
      const response = await diagnostics(diagnosticsEnv());
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        verdict,
        checks: { stats_query_succeeded: true, events_ever: eventsEver, events_last_24h: recent },
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [, init] of fetchMock.mock.calls) {
        expect(init.body).toContain("index1 = 'alpha'");
      }
    },
  );

  it.each([
    {},
    { data: null },
    { data: {} },
    { data: [] },
    { data: [{}] },
    { data: [{ c: '' }] },
    { data: [{ c: false }] },
    { data: [{ c: -1 }] },
    { data: [{ c: 'unavailable' }] },
  ])('does not turn malformed successful query results into zero activity: %j', async (payload) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(payload)),
    );
    const response = await diagnostics(diagnosticsEnv());
    expect(await response.json()).toMatchObject({
      verdict: 'query_unavailable',
      checks: { stats_query_succeeded: false, events_ever: null, events_last_24h: null },
    });
  });

  it('accepts SQL SUM null as confirmed zero and numeric counts returned as strings', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [{ c: null }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ c: '0' }] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await (await diagnostics(diagnosticsEnv())).json()).toMatchObject({
      verdict: 'never_seen_event',
      checks: { stats_query_succeeded: true, events_ever: false, events_last_24h: 0 },
    });
  });

  it.each(['provider', 'network', 'invalid_json', 'second_query'])(
    'reports unknown activity for a %s failure without leaking details',
    async (failure) => {
      const fetchMock = vi.fn();
      if (failure === 'second_query') fetchMock.mockResolvedValueOnce(countResponse(4));
      if (failure === 'network')
        fetchMock.mockRejectedValue(new Error('configured-secret-token transport detail'));
      else if (failure === 'invalid_json')
        fetchMock.mockResolvedValue(new Response('configured-secret-token invalid JSON'));
      else
        fetchMock.mockResolvedValue(
          new Response('configured-secret-token provider detail', { status: 403 }),
        );
      vi.stubGlobal('fetch', fetchMock);
      const response = await diagnostics(diagnosticsEnv());
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({
        verdict: 'query_unavailable',
        checks: {
          dataset_bound: true,
          stats_queryable: true,
          stats_query_succeeded: false,
          events_ever: null,
          events_last_24h: null,
        },
      });
      expect(JSON.stringify(body)).not.toMatch(
        /configured-secret-token|provider detail|transport detail/,
      );
      expect(fetchMock).toHaveBeenCalledTimes(failure === 'second_query' ? 2 : 1);
    },
  );

  it.each([
    ['ANALYTICS', 'no_dataset_binding'],
    ['CF_ANALYTICS_API_TOKEN', 'no_stats_query'],
  ] as const)(
    'does not call the provider or invent counts when configuration is incomplete',
    async (key, verdict) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const env = diagnosticsEnv();
      delete env[key];
      const response = await diagnostics(env);
      expect(await response.json()).toMatchObject({
        verdict,
        checks: { stats_query_succeeded: null, events_ever: null, events_last_24h: null },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('rejects app-scoped and foreign console callers before querying analytics', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const env = diagnosticsEnv();
    expect((await diagnostics(env, 'alpha')).status).toBe(403);
    const { DB } = env;
    await DB.prepare(
      'INSERT INTO users (id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)',
    )
      .bind('gh:2', 2, 'bob', Date.now())
      .run();
    expect((await diagnostics(env, 'console', 'gh:2')).status).toBe(403);
    const anonymous = await app.request('/v1/apps/alpha/analytics/diagnostics', {}, env);
    expect(anonymous.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

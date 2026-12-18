import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../index.js';
import { nativeHash } from '../lib/native-companion.js';
import { signSession } from '../lib/session.js';
import { hasSqlite, type SqliteDb, sqliteD1 } from '../lib/sqlite-d1.testutil.js';

const KEY = 'a'.repeat(64);
let db: SqliteDb;
let env: { DB: D1Database; SESSION_SIGNING_KEY: string };
const request = (path: string, token: string, method = 'GET', body?: unknown) =>
  app.request(
    `https://api.freeappstore.online/v1${path}`,
    {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    env,
  );
const sample = {
  version: '0.4.162',
  platform: 'darwin-x64',
  capabilities: ['kokoro@1.0'],
  status: 'idle',
  completed: 2,
  failed: 1,
  effectivePolicy: { mode: 'idle', apps: ['books'] },
};
async function paired(uid = 'gh:1') {
  const token = 'ndev_' + 'b'.repeat(64);
  const deviceId = 'c'.repeat(64);
  db.prepare(
    'INSERT INTO native_devices (id,user_id,label,token_hash,created_at,expires_at) VALUES (?,?,?,?,?,?)',
  ).run(deviceId, uid, 'Worker', await nativeHash(token), Date.now(), Date.now() + 86400000);
  return { token, deviceId };
}
describe.skipIf(!hasSqlite)('account-owned generation nodes', () => {
  beforeEach(() => {
    const s = sqliteD1();
    db = s.db;
    env = { DB: s.d1, SESSION_SIGNING_KEY: KEY };
    db.exec(
      `PRAGMA foreign_keys=ON; INSERT INTO users (id, github_id, github_login, created_at) VALUES ('gh:1',1,'alice',0), ('gh:2',2,'bob',0);`,
    );
  });
  it('pairs a node, keeps edited policy across heartbeats and separates effective policy', async () => {
    const d = await paired();
    const owner = await signSession('gh:1', KEY, { aud: 'console' });
    const registered = await request('/native/generation-node/heartbeat', d.token, 'POST', sample);
    expect(registered.status).toBe(200);
    const first = (await registered.json()) as any;
    expect(first.node.id).toBe(d.deviceId);
    expect(first.node.online).toBe(true);
    const desired = { paused: true, mode: 'low', apps: [] };
    expect(
      (await request(`/generation/nodes/${d.deviceId}/policy`, owner, 'PUT', desired)).status,
    ).toBe(200);
    const next = (await (
      await request('/native/generation-node/heartbeat', d.token, 'POST', sample)
    ).json()) as any;
    expect(next.policy).toEqual(desired);
    expect(next.node.effectivePolicy.mode).toBe('idle');
    const list = (await (await request('/generation/nodes', owner)).json()) as any;
    expect(list.nodes).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(d.token);
    db.prepare('UPDATE generation_nodes SET last_seen_at = 0').run();
    const stale = (await (await request('/generation/nodes', owner)).json()) as any;
    expect(stale.nodes[0].online).toBe(false);
  });
  it('isolates accounts and refuses app/native sessions on management endpoints', async () => {
    const d = await paired();
    await request('/native/generation-node/heartbeat', d.token, 'POST', sample);
    const bob = await signSession('gh:2', KEY, { aud: 'console' });
    expect(((await (await request('/generation/nodes', bob)).json()) as any).nodes).toEqual([]);
    expect(
      (
        await request(`/generation/nodes/${d.deviceId}/policy`, bob, 'PUT', {
          paused: true,
          mode: 'idle',
          apps: [],
        })
      ).status,
    ).toBe(404);
    expect((await request(`/generation/nodes/${d.deviceId}`, bob, 'DELETE')).status).toBe(404);
    expect(
      (await request('/generation/nodes', await signSession('gh:1', KEY, { aud: 'books' }))).status,
    ).toBe(403);
    expect((await request('/generation/nodes', d.token)).status).toBe(401);
    expect((await request('/native/generation-node/heartbeat', bob, 'POST', sample)).status).toBe(
      401,
    );
  });
  it('revokes the credential and cascades node metadata', async () => {
    const d = await paired();
    await request('/native/generation-node/heartbeat', d.token, 'POST', sample);
    const owner = await signSession('gh:1', KEY, { aud: 'console' });
    expect((await request(`/generation/nodes/${d.deviceId}`, owner, 'DELETE')).status).toBe(200);
    expect(
      (await request('/native/generation-node/heartbeat', d.token, 'POST', sample)).status,
    ).toBe(401);
    expect(db.prepare('SELECT * FROM generation_nodes').all()).toEqual([]);
  });
  it('rejects private diagnostic strings and malformed or oversized metadata', async () => {
    const d = await paired();
    for (const bad of [
      { reason: 'my secret story' },
      { status: ['idle'] },
      { reason: ['none'] },
      { completed: -1 },
      { capabilities: ['x'.repeat(101)] },
      { effectivePolicy: { mode: 'full', apps: [] } },
      { current: { appId: 'books', jobId: 'j', completed: 3, total: 2 } },
    ]) {
      expect(
        (await request('/native/generation-node/heartbeat', d.token, 'POST', { ...sample, ...bad }))
          .status,
      ).toBe(400);
    }
    expect(
      (
        await request('/native/generation-node/heartbeat', d.token, 'POST', {
          ...sample,
          extra: 'x'.repeat(9000),
        })
      ).status,
    ).toBe(413);
  });
});

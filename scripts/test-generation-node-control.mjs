// Real Worker + D1 acceptance for account-owned generation nodes (#1075).
// Runs after the existing e2e local Worker setup, using its public test signing key.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

const api = process.env.API ?? 'http://localhost:8787';
assert(
  ['localhost', '127.0.0.1'].includes(new URL(api).hostname),
  'Acceptance uses a local Worker',
);
const key = 'local_test_key_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
function session(uid, aud = 'console') {
  const body = Buffer.from(
    JSON.stringify({
      uid,
      aud,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  ).toString('base64url');
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}
async function request(path, token, method = 'GET', body) {
  return fetch(`${api}/v1${path}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function json(response, status = 200) {
  assert.equal(response.status, status, `Unexpected HTTP status ${response.status}`);
  return response.json();
}
const owner = session('gh:1');
const other = session('gh:2');
const { code } = await json(await request('/native/pair-codes', owner, 'POST'));
const paired = await json(
  await request('/native/auth/code', '', 'POST', { code, label: 'Generation acceptance fixture' }),
);
const device = paired.token;
assert.equal(typeof device, 'string');
let nodeId;
try {
  const report = {
    version: 'test.1',
    platform: 'linux-x64',
    capabilities: ['kokoro@v1.0'],
    status: 'idle',
    reason: 'no_work',
    current: null,
    completed: 0,
    failed: 0,
    effectivePolicy: { paused: false, mode: 'idle', apps: ['e2e'] },
  };
  const registered = await json(
    await request('/native/generation-node/heartbeat', device, 'POST', report),
  );
  nodeId = registered.node.id;
  assert.equal(nodeId, paired.deviceId);
  assert.equal(registered.node.online, true);
  assert.deepEqual(registered.policy.apps, ['e2e']);
  assert(registered.node.staleAt > registered.serverTime);
  const own = await json(await request('/generation/nodes', owner));
  assert(own.nodes.some((n) => n.id === nodeId));
  const others = await json(await request('/generation/nodes', other));
  assert(!others.nodes.some((n) => n.id === nodeId), 'Another account must not see this node');
  const policy = { paused: true, mode: 'low', apps: ['e2e'] };
  assert.equal(
    (await request(`/generation/nodes/${nodeId}/policy`, other, 'PUT', policy)).status,
    404,
  );
  assert.equal((await request(`/generation/nodes/${nodeId}`, other, 'DELETE')).status, 404);
  assert.equal((await request('/generation/nodes', session('gh:1', 'e2e'))).status, 403);
  assert.equal(
    (await request('/native/generation-node/heartbeat', owner, 'POST', report)).status,
    401,
  );
  await json(await request(`/generation/nodes/${nodeId}/policy`, owner, 'PUT', policy));
  const received = await json(
    await request('/native/generation-node/heartbeat', device, 'POST', report),
  );
  assert.deepEqual(received.policy, policy, 'A heartbeat must retain the remote policy');
  assert.equal(
    received.node.effectivePolicy.paused,
    false,
    'Desired and applied policy remain distinguishable',
  );
  const applied = await json(
    await request('/native/generation-node/heartbeat', device, 'POST', {
      ...report,
      status: 'paused',
      reason: 'remote_pause',
      effectivePolicy: policy,
    }),
  );
  assert.equal(applied.node.effectivePolicy.paused, true);
  assert.equal(
    (
      await request('/native/generation-node/heartbeat', device, 'POST', {
        ...report,
        reason: 'arbitrary job content',
      })
    ).status,
    400,
  );
  await json(await request(`/generation/nodes/${nodeId}`, owner, 'DELETE'));
  assert.equal(
    (await request('/native/generation-node/heartbeat', device, 'POST', report)).status,
    401,
  );
  const after = await json(await request('/generation/nodes', owner));
  assert(!after.nodes.some((n) => n.id === nodeId));
  console.log(
    'Generation nodes: real D1 registration, account isolation, policy acknowledgement and revocation passed.',
  );
} finally {
  await request('/native/device', device, 'DELETE');
}

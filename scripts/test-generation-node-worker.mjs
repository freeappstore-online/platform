// Composed worker acceptance: real CLI loop + SDK + native TTS + local Worker/D1/R2 (#1076).
// No mocked generation methods, direct credential inserts, public API calls or cron dependency.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveState } from '../packages/cli/dist/lib/node/client.js';
import { checkRuntime, ensureModel } from '../packages/cli/dist/lib/node/runtime.js';
import { runNode } from '../packages/cli/dist/lib/node/worker.js';

const api = process.env.API ?? 'http://localhost:8787';
assert(
  ['localhost', '127.0.0.1'].includes(new URL(api).hostname),
  'Acceptance requires a local Worker',
);
process.env.FAS_API_BASE = api;
const signingKey = 'local_test_key_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const payload = Buffer.from(
  JSON.stringify({
    uid: 'gh:1',
    aud: 'console',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 1200,
  }),
).toString('base64url');
const owner = `${payload}.${createHmac('sha256', signingKey).update(payload).digest('base64url')}`;
async function request(path, token, method = 'GET', body, expected = 200) {
  const response = await fetch(`${api}/v1${path}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal(
    response.status,
    expected,
    `Unexpected HTTP status ${response.status} for ${method} ${path}`,
  );
  return response.status === 204 || expected === 401 ? null : response.json();
}
checkRuntime();
const dir = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), 'fas-worker-acceptance-'));
let token;
let nodeId;
try {
  // Exercise the real console-created, one-use device pairing code exchange.
  const { code } = await request('/native/pair-codes', owner, 'POST');
  const paired = await request('/native/auth/code', '', 'POST', {
    code,
    label: 'Headless worker acceptance',
  });
  token = paired.token;
  nodeId = paired.deviceId;
  await saveState(dir, { api, token, label: 'Acceptance', completed: 0, failed: 0 });
  await ensureModel(join(dir, 'models'), 'kokoro@v1.0');
  // A higher-priority French job shares the installed model, but the native
  // frontend supports only EN/ES/ZH. Discovery must exclude it before any lease.
  const french = await request(
    '/apps/e2e/generation/sets',
    owner,
    'POST',
    {
      kind: 'tts',
      model: 'kokoro',
      modelVersion: 'v1.0',
      params: { voice: 'ff_siwis', speed: 1 },
      language: 'fr',
      formats: ['audio/mp4'],
      maxBytes: 25000000,
      replicas: 1,
      requireAttestation: false,
    },
    201,
  );
  const frenchJobs = await request(
    `/apps/e2e/generation/sets/${french.set.id}/jobs`,
    owner,
    'POST',
    {
      jobs: [
        { key: 'unsupported-french', priority: 1000, input: { text: 'Un petit oiseau chante.' } },
      ],
    },
  );
  const { set } = await request(
    '/apps/e2e/generation/sets',
    owner,
    'POST',
    {
      kind: 'tts',
      model: 'kokoro',
      modelVersion: 'v1.0',
      params: { voice: 'af_heart', speed: 1 },
      language: 'en',
      formats: ['audio/mp4'],
      maxBytes: 25000000,
      replicas: 1,
      requireAttestation: false,
    },
    201,
  );
  const { jobs } = await request(`/apps/e2e/generation/sets/${set.id}/jobs`, owner, 'POST', {
    jobs: [{ key: 'worker-acceptance', input: { text: 'A small bird sings. The sun is warm.' } }],
  });
  const jobId = jobs[0].id;
  const options = {
    dir,
    apps: ['e2e'],
    models: ['kokoro@v1.0'],
    mode: 'low',
    once: true,
    signal: new AbortController().signal,
  };
  await runNode(options);
  const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
  assert.equal(saved.completed, 1, 'Actual SDK loop must submit one generated result');
  assert.equal(saved.failed, 0);
  const { submissions } = await request('/apps/e2e/generation/submissions', token);
  const submitted = submissions.find((s) => s.jobId === jobId);
  assert(submitted, 'Real generation submission is persisted in D1');
  assert(
    ['pending', 'accepted'].includes(submitted.status),
    'Submission is quarantined or verified',
  );
  assert.equal(submitted.contentType, 'audio/mp4');
  assert(submitted.bytes > 1000 && submitted.bytes < 25000000);
  const { nodes } = await request('/generation/nodes', owner);
  const node = nodes.find((n) => n.id === nodeId);
  assert(node?.online);
  assert.equal(node.completed, 1);
  assert.equal(node.failed, 0);
  const untouchedFrench = await request(
    `/apps/e2e/generation/sets/${french.set.id}/jobs/${frenchJobs.jobs[0].id}`,
    owner,
  );
  assert.equal(untouchedFrench.job.status, 'open');
  assert.equal(untouchedFrench.job.submissions.length, 0);
  const discoveredSets = await request('/apps/e2e/generation/sets', owner);
  assert.equal(
    discoveredSets.sets.find((s) => s.id === french.set.id).counts.leased,
    0,
    'Unsupported French job must not consume a lease despite its higher priority',
  );

  // Keep a second real eligible job queued: pause must prevent its claim and synthesis.
  const second = await request(`/apps/e2e/generation/sets/${set.id}/jobs`, owner, 'POST', {
    jobs: [{ key: 'paused-acceptance', input: { text: 'The small bird waits.' } }],
  });
  await request(`/generation/nodes/${nodeId}/policy`, owner, 'PUT', {
    paused: true,
    mode: 'low',
    apps: ['e2e'],
  });
  await runNode({ ...options, signal: new AbortController().signal });
  const afterPause = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
  assert.equal(afterPause.completed, 1, 'Paused worker cannot generate another job');
  const pausedJob = await request(
    `/apps/e2e/generation/sets/${set.id}/jobs/${second.jobs[0].id}`,
    owner,
  );
  assert.equal(pausedJob.job.status, 'open');
  const afterPauseSets = await request('/apps/e2e/generation/sets', owner);
  assert.equal(
    afterPauseSets.sets.find((s) => s.id === set.id).counts.leased,
    0,
    'Remote pause prevents a claim',
  );
  const pausedNodes = await request('/generation/nodes', owner);
  const paused = pausedNodes.nodes.find((n) => n.id === nodeId);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.reason, 'remote_pause');
  assert.equal(paused.effectivePolicy.paused, true);

  // Revocation must reach the actual loop as 401, with the queued job untouched.
  await request(`/generation/nodes/${nodeId}`, owner, 'DELETE');
  await assert.rejects(
    runNode({ ...options, signal: new AbortController().signal }),
    /expired or revoked/,
  );
  await request('/native/me', token, 'GET', undefined, 401);
  const afterRevoke = await request(
    `/apps/e2e/generation/sets/${set.id}/jobs/${second.jobs[0].id}`,
    owner,
  );
  assert.equal(afterRevoke.job.status, 'open');
  console.log(
    'Headless worker: real pairing, SDK claim, native synthesis, AAC upload, D1 submission, pause acknowledgement and revocation passed.',
  );
} finally {
  if (token)
    await fetch(`${api}/v1/native/device`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

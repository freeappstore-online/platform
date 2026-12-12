// Run on Actions; wrangler compiles the isolated fixture, never a production build.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'fas-voice-runtime-'));
const portServer = createServer();
await new Promise((resolve) => portServer.listen(0, '127.0.0.1', resolve));
const port = portServer.address().port;
await new Promise((resolve) => portServer.close(resolve));
const child = spawn(
  'pnpm',
  [
    'exec',
    'wrangler',
    'dev',
    '--config',
    'test/voice-runtime/wrangler.toml',
    '--ip',
    '127.0.0.1',
    '--port',
    String(port),
    '--local',
    '--persist-to',
    directory,
  ],
  {
    cwd,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' },
  },
);
let output = '';
for (const stream of [child.stdout, child.stderr])
  stream.on('data', (chunk) => {
    output = (output + chunk).slice(-5000);
  });
const origin = `http://127.0.0.1:${port}`;
async function waitFor(check, timeout = 5000) {
  const until = Date.now() + timeout;
  do {
    try {
      if (await check()) return;
    } catch {
      /* Server may still be starting. */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < until);
  throw new Error(`Voice Worker smoke timed out\n${output}`);
}
try {
  await waitFor(async () => (await fetch(`${origin}/health`)).ok, 60_000);
  const response = await fetch(`${origin}/speak`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), 'RIFF');
  assert.deepEqual([...bytes.subarray(44)], [1, 2, 3, 4]);
  const controller = new AbortController();
  const pending = fetch(`${origin}/pending`, { signal: controller.signal }).catch(() => null);
  await waitFor(async () => (await (await fetch(`${origin}/stats`)).json()).pending === 1);
  controller.abort();
  await pending;
  await waitFor(async () => {
    const stats = await (await fetch(`${origin}/stats`)).json();
    return (
      stats.disconnects === 1 && stats.pending === 0 && stats.cancels >= 1 && stats.closes >= 2
    );
  });
  console.log(
    'Real Worker voice WAV/socket policy and client-disconnect cancellation passed; no provider API was called.',
  );
} finally {
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  await rm(directory, { recursive: true, force: true });
}

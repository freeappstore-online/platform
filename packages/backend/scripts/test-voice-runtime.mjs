// Actions only: bundles an isolated fixture, never a production build.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Reuse Wrangler's pinned runtime and bundler without adding test dependencies.
const backendRequire = createRequire(new URL('../package.json', import.meta.url));
const wranglerRequire = createRequire(backendRequire.resolve('wrangler'));
const { Miniflare, convertV4MiniflareOptions } = await import(
  pathToFileURL(wranglerRequire.resolve('miniflare')).href
);
const { build } = await import(pathToFileURL(wranglerRequire.resolve('esbuild')).href);
const bundled = await build({
  entryPoints: [fileURLToPath(new URL('../test/voice-runtime/entry.ts', import.meta.url))],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
});
const runtime = new Miniflare(
  convertV4MiniflareOptions({
    name: 'fas-voice-runtime-test',
    modules: [{ type: 'ESModule', path: 'entry.js', contents: bundled.outputFiles[0].text }],
    compatibilityDate: '2026-01-01',
    compatibilityFlags: ['nodejs_compat', 'enable_request_signal'],
    // Wrangler's dev proxy forwards over RPC, obscuring HTTP disconnection.
    // Connect directly to workerd so this tests the real incoming Request.signal.
    unsafeDirectSockets: [{ host: '127.0.0.1', port: 0 }],
  }),
);
let stats;
async function waitFor(label, check, timeout = 5000) {
  const until = Date.now() + timeout;
  let lastError;
  do {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < until);
  throw new Error(
    `Voice Worker smoke timed out at ${label}; stats=${JSON.stringify(stats)}; lastError=${lastError}`,
  );
}
try {
  const origin = await runtime.unsafeGetDirectURL('fas-voice-runtime-test');
  const url = (path) => new URL(path, origin);
  const response = await fetch(url('/speak'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), 'RIFF');
  assert.deepEqual([...bytes.subarray(44)], [1, 2, 3, 4]);
  // Destroy a dedicated TCP connection; no fetch pooling or proxy can retain it.
  const pending = request(url('/pending'), { agent: false });
  const disconnected = new Promise((resolve) => pending.once('close', resolve));
  pending.on('error', () => {});
  pending.end();
  const readStats = async () => {
    stats = await (await fetch(url('/stats'))).json();
    return stats;
  };
  await waitFor('request started', async () => (await readStats()).pending === 1);
  pending.destroy();
  await disconnected;
  await waitFor('client disconnect and provider cleanup', async () => {
    const current = await readStats();
    return (
      current.disconnects === 1 &&
      current.pending === 0 &&
      current.cancels >= 1 &&
      current.closes >= 2
    );
  });
  console.log(
    'Direct workerd WAV/socket policy and client-disconnect cancellation passed; no provider API was called.',
  );
} finally {
  await runtime.dispose();
}

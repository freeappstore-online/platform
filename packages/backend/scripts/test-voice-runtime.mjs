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
  entryPoints: {
    voice: fileURLToPath(new URL('../test/voice-runtime/entry.ts', import.meta.url)),
    provider: fileURLToPath(new URL('../test/voice-runtime/provider.ts', import.meta.url)),
  },
  outdir: '/voice-runtime-fixtures',
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
});
const runtime = new Miniflare(
  convertV4MiniflareOptions({
    workers: [
      {
        name: 'voice-provider-fixture',
        modules: [
          {
            type: 'ESModule',
            path: 'provider.js',
            contents: bundled.outputFiles.find((file) => file.path.endsWith('/provider.js')).text,
          },
        ],
        compatibilityDate: '2026-01-01',
        compatibilityFlags: ['nodejs_compat', 'enable_request_signal'],
      },
      {
        name: 'fas-voice-runtime-test',
        modules: [
          {
            type: 'ESModule',
            path: 'voice.js',
            contents: bundled.outputFiles.find((file) => file.path.endsWith('/voice.js')).text,
          },
        ],
        compatibilityDate: '2026-01-01',
        compatibilityFlags: ['nodejs_compat', 'enable_request_signal'],
        serviceBindings: { VOICE_PROVIDER: 'voice-provider-fixture' },
        // Bypass Wrangler's dev proxy: client socket terminates on this Worker.
        unsafeDirectSockets: [{ host: '127.0.0.1', port: 0 }],
      },
    ],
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
  const readStats = async () => {
    stats = await (await fetch(url('/stats'))).json();
    return stats;
  };
  const results = [];
  for (const control of [
    { name: 'plain buffered work', path: '/pending-plain' },
    { name: 'audio buffered work lifetime', path: '/pending-work' },
    { name: 'audio streaming control', path: '/pending-stream', headers: true },
    { name: 'audio buffered TCP reset', path: '/pending', reset: true },
    { name: 'audio buffered primary', path: '/pending' },
  ]) {
    const before = await readStats();
    // Use a dedicated socket and wait until the provider accepted narration.
    const pending = request(url(control.path), { agent: false });
    const disconnected = new Promise((resolve) => pending.once('close', resolve));
    let headersSeen = false;
    pending.on('response', (response) => {
      headersSeen = true;
      response.on('error', () => {});
      response.resume();
    });
    pending.on('error', () => {});
    pending.end();
    await waitFor(`${control.name} ready`, async () => {
      const current = await readStats();
      return (
        current.pending === 1 &&
        (control.path === '/pending-plain' || current.providerStarts > before.providerStarts) &&
        (!control.headers || headersSeen)
      );
    });
    if (control.reset) pending.socket.resetAndDestroy();
    else pending.destroy();
    await disconnected;
    // Count fallback timers separately so a timeout cannot resemble cancellation.
    await waitFor(`${control.name} settled`, async () => (await readStats()).pending === 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = await readStats();
    const result = {
      name: control.name,
      headersSeen,
      delta: Object.fromEntries(Object.keys(after).map((key) => [key, after[key] - before[key]])),
    };
    results.push(result);
    console.log(`Voice runtime control ${JSON.stringify(result)}`);
  }
  // Keep the original buffered endpoint contract as a strict deployment gate.
  const primary = results.at(-1).delta;
  assert.equal(primary.disconnects, 1, 'Buffered incoming Request.signal must abort');
  assert.equal(primary.pending, 0, 'Buffered request must finish cleanup');
  assert.equal(primary.timeouts, 0, 'Client cancellation must finish before the fallback timer');
  assert.ok(primary.cancels >= 1, 'Provider must receive response.cancel');
  assert.ok(primary.closes >= 1, 'Provider WebSocket must close');
  console.log(
    'Direct workerd WAV/socket policy and client-disconnect cancellation passed; no provider API was called.',
  );
} finally {
  await runtime.dispose();
}

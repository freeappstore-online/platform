// Actions only: bundles an isolated fixture, never a production build.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
        d1Databases: { VOICE_DB: 'voice-cancellation-fixture' },
        // Bypass Wrangler's dev proxy: client socket terminates on this Worker.
        unsafeDirectSockets: [{ host: '127.0.0.1', port: 0 }],
      },
      {
        name: 'voice-client-fixture',
        modules: [
          {
            type: 'ESModule',
            path: 'client.js',
            contents: bundled.outputFiles.find((file) => file.path.endsWith('/voice.js')).text,
          },
        ],
        compatibilityDate: '2026-01-01',
        compatibilityFlags: ['nodejs_compat', 'enable_request_signal'],
        serviceBindings: {
          VOICE_TARGET: 'fas-voice-runtime-test',
          VOICE_PROVIDER: 'voice-provider-fixture',
        },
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
  const db = await runtime.getD1Database('VOICE_DB', 'fas-voice-runtime-test');
  await db.prepare('CREATE TABLE users(id TEXT PRIMARY KEY)').run();
  await db.prepare("INSERT INTO users VALUES ('fixture')").run();
  for (const migration of ['0075_voice_usage.sql', '0076_voice_cancellations.sql'])
    await db
      .prepare(await readFile(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'))
      .run();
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
  const preCancelledId = crypto.randomUUID();
  assert.equal(
    (
      await fetch(url('/cancel'), {
        method: 'POST',
        body: JSON.stringify({ requestId: preCancelledId }),
      })
    ).status,
    204,
  );
  const beforePreCancel = await readStats();
  assert.equal(
    (
      await fetch(url('/pending-explicit'), {
        method: 'POST',
        body: JSON.stringify({ text: 'pending', voice: 'marin', requestId: preCancelledId }),
      })
    ).status,
    499,
  );
  const afterPreCancel = await readStats();
  assert.equal(afterPreCancel.providerStarts, beforePreCancel.providerStarts);
  assert.equal(afterPreCancel.calls, beforePreCancel.calls);
  const results = [];
  for (const control of [
    { name: 'plain buffered work', path: '/pending-plain' },
    { name: 'audio buffered work lifetime', path: '/pending-work' },
    { name: 'audio streaming control', path: '/pending-stream', headers: true },
    { name: 'audio buffered FIN control', path: '/pending' },
    { name: 'audio buffered POST reset', path: '/pending', reset: true },
  ]) {
    const before = await readStats();
    // Use a dedicated socket and wait until the provider accepted narration.
    const body = JSON.stringify({ text: 'pending', voice: 'marin' });
    const pending = request(url(control.path), {
      agent: false,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    });
    const disconnected = new Promise((resolve) => pending.once('close', resolve));
    let headersSeen = false;
    pending.on('response', (response) => {
      headersSeen = true;
      response.on('error', () => {});
      response.resume();
    });
    pending.on('error', () => {});
    pending.end(body);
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
  const assertCancelled = (name, delta) => {
    assert.equal(delta.disconnects, 1, `${name}: incoming Request.signal must abort`);
    assert.equal(delta.pending, 0, `${name}: request must finish cleanup`);
    assert.equal(delta.timeouts, 0, `${name}: cancellation must beat the fallback timer`);
    // Native signal cancellation may close transport before best-effort response.cancel
    // arrives. Independent upstream close is the required observable stop condition.
    assert.ok(delta.closes >= 1, `${name}: independent provider WebSocket must close`);
  };
  // RFC9112§9.6: a TCP FIN is a half-close, not abandonment of the response.
  // Gate a real POST abort with reset, not the negative FIN controls above.
  assertCancelled('buffered POST reset', results.at(-1).delta);
  const beforeBinding = await readStats();
  const clientOrigin = await runtime.unsafeGetDirectURL('voice-client-fixture');
  const bindingResult = await (await fetch(new URL('/binding-abort', clientOrigin))).json();
  assert.equal(bindingResult.aborted, true);
  await waitFor('service binding abort cleanup', async () => (await readStats()).pending === 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterBinding = await readStats();
  const bindingDelta = Object.fromEntries(
    Object.keys(afterBinding).map((key) => [key, afterBinding[key] - beforeBinding[key]]),
  );
  console.log(`Voice runtime service binding abort ${JSON.stringify(bindingDelta)}`);
  assertCancelled('service binding abort', bindingDelta);
  if (process.env.VOICE_BROWSER_CHECK === 'true') {
    const e2eRequire = createRequire(new URL('../../e2e/package.json', import.meta.url));
    const { chromium } = e2eRequire('@playwright/test');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(url('/browser').href);
      const beforeBrowser = await readStats();
      await page.evaluate(() => {
        globalThis.voiceAbort = new AbortController();
        globalThis.voiceRequestId = crypto.randomUUID();
        globalThis.voicePending = fetch('/pending-explicit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: 'pending',
            voice: 'marin',
            requestId: globalThis.voiceRequestId,
          }),
          signal: globalThis.voiceAbort.signal,
        }).catch((error) => error.name);
      });
      await waitFor(
        'Chromium narration ready',
        async () => (await readStats()).providerStarts > beforeBrowser.providerStarts,
      );
      await page.evaluate(() => globalThis.voiceAbort.abort());
      assert.equal(
        await page.evaluate(
          async () =>
            (
              await fetch('/cancel', {
                method: 'POST',
                body: JSON.stringify({ requestId: globalThis.voiceRequestId }),
                keepalive: true,
              })
            ).status,
        ),
        204,
      );
      assert.equal(await page.evaluate(() => globalThis.voicePending), 'AbortError');
      await waitFor('Chromium abort cleanup', async () => (await readStats()).pending === 0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const afterBrowser = await readStats();
      const browserDelta = Object.fromEntries(
        Object.keys(afterBrowser).map((key) => [key, afterBrowser[key] - beforeBrowser[key]]),
      );
      console.log(`Voice runtime Chromium fetch abort ${JSON.stringify(browserDelta)}`);
      assert.equal(
        browserDelta.explicitCancels,
        1,
        'Chromium explicit cancel must reach production D1 watcher',
      );
      assert.equal(browserDelta.pending, 0);
      assert.equal(browserDelta.active, 0, 'Matching D1 lease must be released');
      assert.equal(browserDelta.timeouts, 0, 'Explicit cancellation must beat fallback');
      assert.equal(browserDelta.pollFailures, 0);
      assert.ok(browserDelta.closes >= 1, 'Independent provider must close');
    } finally {
      await browser.close();
    }
  }
  console.log(
    'Direct workerd WAV/socket policy and client-disconnect cancellation passed; no provider API was called.',
  );
} finally {
  await runtime.dispose();
}

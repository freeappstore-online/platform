import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { securityHeaders } from '../../../workers/host/src/host';

const origin = 'https://console.freeappstore.online';
const assets = resolve(process.env.PREVIEW_ASSETS || '../../sites/console/web/public');
const revision = '1939ad2a8e416c0acfeecc08a694d14ef25f2231';

// This test runs only against Actions-built assets. Model/runtime code is real;
// its only external requests are anonymous public model downloads, never an API
// voice provider or creator account. No microphone is opened.
test('built Kokoro worker loads the pinned WASM model and returns real speech PCM', async ({
  page,
}) => {
  test.setTimeout(300_000);
  test.skip(!existsSync(resolve(assets, 'index.html')), 'Requires the Actions-built console.');
  const workerFile = (await readdir(resolve(assets, 'assets'))).find((file) =>
    /^kokoro\.worker-.*\.js$/.test(file),
  );
  expect(workerFile, 'The new local-speech worker must be built.').toBeTruthy();
  const modelRequests: Array<{ host: string; path: string }> = [];
  const denied: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.context().route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) {
      const headers = Object.fromEntries(securityHeaders({ htmlCache: false, firstParty: true }));
      if (url.pathname === '/kokoro-runtime-check')
        return route.fulfill({
          body: '<!doctype html><title>Local speech worker verification</title>',
          contentType: 'text/html',
          headers,
        });
      if (!url.pathname.startsWith('/assets/'))
        return route.fulfill({ status: 404, body: 'Unknown fixture asset', headers });
      try {
        return route.fulfill({
          body: await readFile(resolve(assets, url.pathname.slice(1))),
          headers,
          contentType: url.pathname.endsWith('.wasm')
            ? 'application/wasm'
            : /\.(?:m?js)$/.test(url.pathname)
              ? 'text/javascript'
              : 'application/octet-stream',
        });
      } catch {
        return route.fulfill({ status: 404, body: 'Missing artifact', headers });
      }
    }
    if (
      url.protocol === 'https:' &&
      (url.hostname === 'huggingface.co' || url.hostname.endsWith('.hf.co'))
    ) {
      expect(
        route.request().headers().authorization,
        'A public model must never receive the Console bearer.',
      ).toBeUndefined();
      expect(url.pathname).not.toContain('/resolve/main/');
      if (url.hostname === 'huggingface.co' && url.pathname.includes('/resolve/'))
        expect(url.pathname).toContain(`/resolve/${revision}/`);
      modelRequests.push({ host: url.hostname, path: url.pathname });
      return route.continue();
    }
    denied.push(`${url.origin}${url.pathname}`);
    return route.abort();
  });
  await page.goto(`${origin}/kokoro-runtime-check`);
  const result = await page.evaluate(
    async ({ workerUrl }) => {
      const worker = new Worker(workerUrl, {
        type: 'module',
        name: 'vibecode-kokoro-runtime-check',
      });
      let nextId = 0;
      const request = (input: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = ++nextId;
          const timer = setTimeout(
            () => finish(undefined, new Error('Real Kokoro worker request timed out.')),
            240_000,
          );
          const message = (event: MessageEvent) => {
            if (event.data?.id !== id || event.data.type === 'progress') return;
            if (event.data.type === 'error')
              finish(undefined, new Error(String(event.data.message)));
            else finish(event.data);
          };
          const error = () => finish(undefined, new Error('Real Kokoro worker crashed.'));
          const finish = (value?: Record<string, unknown>, failure?: Error) => {
            clearTimeout(timer);
            worker.removeEventListener('message', message);
            worker.removeEventListener('error', error);
            if (failure) reject(failure);
            else resolve(value!);
          };
          worker.addEventListener('message', message);
          worker.addEventListener('error', error);
          worker.postMessage({ ...input, id });
        });
      const inspect = (message: Record<string, unknown>) => {
        const samples = message.audio as Float32Array;
        return {
          type: message.type,
          sampleRate: message.sampleRate,
          isFloat32: samples instanceof Float32Array,
          length: samples?.length ?? 0,
          finite: samples instanceof Float32Array && samples.every(Number.isFinite),
          nonzero:
            samples instanceof Float32Array && samples.some((sample) => Math.abs(sample) > 0.00001),
        };
      };
      try {
        const started = performance.now();
        const loaded = await request({ type: 'load', device: 'wasm' });
        const loadMs = performance.now() - started;
        const firstStart = performance.now();
        const first = inspect(
          await request({
            type: 'synthesize',
            text: 'Hello. This local voice is ready.',
            voice: 'af_heart',
          }),
        );
        const firstMs = performance.now() - firstStart;
        const secondStart = performance.now();
        const second = inspect(
          await request({
            type: 'synthesize',
            text: 'The model stays ready for another sentence.',
            voice: 'af_heart',
          }),
        );
        return {
          device: loaded.device,
          voices: loaded.voices,
          first,
          second,
          loadMs,
          firstMs,
          secondMs: performance.now() - secondStart,
        };
      } finally {
        worker.terminate();
      }
    },
    { workerUrl: `${origin}/assets/${workerFile}` },
  );
  expect(result.device).toBe('wasm');
  expect(result.voices).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'af_heart' })]),
  );
  for (const audio of [result.first, result.second])
    expect(audio).toMatchObject({
      type: 'audio',
      sampleRate: 24000,
      isFloat32: true,
      finite: true,
      nonzero: true,
    });
  expect(result.first.length).toBeGreaterThan(2400);
  expect(result.second.length).toBeGreaterThan(2400);
  expect(modelRequests.some((request) => request.path.includes(`/resolve/${revision}/`))).toBe(
    true,
  );
  expect(denied).toEqual([]);
  expect(errors).toEqual([]);
  // Runner CPU timings are evidence about this run, not a phone/laptop guarantee.
  console.log(
    'Real Kokoro WASM runner timings',
    JSON.stringify({ loadMs: result.loadMs, firstMs: result.firstMs, secondMs: result.secondMs }),
  );
  await writeFile(
    test.info().outputPath('kokoro-runtime.json'),
    JSON.stringify({
      device: result.device,
      loadMs: result.loadMs,
      firstMs: result.firstMs,
      secondMs: result.secondMs,
    }),
  );
  await test.info().attach('kokoro-runtime-timings', {
    body: JSON.stringify({
      device: result.device,
      loadMs: result.loadMs,
      firstMs: result.firstMs,
      secondMs: result.secondMs,
    }),
    contentType: 'application/json',
  });
});

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';

const origin = 'https://console.freeappstore.online';
const api = 'https://api.freeappstore.online';
const agent = 'https://agent.freeappstore.online';
const assets = resolve(process.env.PREVIEW_ASSETS || '../../sites/console/web/public');
const projectId = '913fe300-9650-4e34-a729-8738bcc767cd';

for (const width of [1280, 390]) {
  test(`built local voice is explicit, cancellable and isolated at ${width}px`, async ({
    page,
  }) => {
    test.skip(!existsSync(resolve(assets, 'index.html')), 'Requires the Actions-built console.');
    await page.setViewportSize({ width, height: 900 });
    const errors: string[] = [];
    const forbidden: string[] = [];
    const heavy: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const user = {
      id: 'kokoro-fixture-owner',
      login: 'Kokoro fixture',
      avatarUrl: null,
      aud: 'console',
    };
    const project = {
      id: projectId,
      name: 'Kokoro fixture',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      deployed: false,
    };
    const messages = [{ role: 'assistant', content: 'This reply uses the selected local voice.' }];
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Authorization,Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    };
    // Every account/provider/model request stays in this fixture or is denied.
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin) {
        if (/\/(?:kokoro\.worker-|ort-wasm-)/.test(url.pathname)) heavy.push(url.pathname);
        const file = /\.[a-z0-9]+$/i.test(url.pathname) ? url.pathname.slice(1) : 'index.html';
        try {
          return route.fulfill({
            body: await readFile(resolve(assets, file)),
            contentType: file.endsWith('.js')
              ? 'text/javascript'
              : file.endsWith('.css')
                ? 'text/css'
                : file.endsWith('.html')
                  ? 'text/html'
                  : 'application/octet-stream',
          });
        } catch {
          return route.fulfill({ status: 404, body: 'Missing artifact' });
        }
      }
      if (url.origin === api) {
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        if (url.pathname.startsWith('/v1/voice/')) {
          forbidden.push(url.pathname);
          return route.abort();
        }
        const body =
          url.pathname === '/v1/auth/me'
            ? user
            : url.pathname === '/v1/agent/sessions'
              ? { sessions: [project] }
              : url.pathname.startsWith('/v1/agent/sessions/')
                ? { session: { ...project, messages } }
                : url.pathname === '/v1/keys/status'
                  ? { keys: [{ provider: 'anthropic' }, { provider: 'openai' }] }
                  : url.pathname === '/v1/keys/usage'
                    ? { used: 0, limit: 1000, day: 'fixture' }
                    : { apps: [], devices: [], statuses: {}, ok: true };
        return route.fulfill({ json: body, headers });
      }
      if (url.origin === agent) {
        if (url.pathname.endsWith('/workspace'))
          return route.fulfill({ status: 404, json: { error: 'No draft fixture' }, headers });
        return route.fulfill({
          json: url.pathname.endsWith('/history')
            ? { messages, tasks: [], appId: null, deployStatus: null }
            : { state: 'idle', detail: 'Draft' },
          headers,
        });
      }
      // Fonts/brand artwork are inert local fixtures, never external traffic.
      // Keep the forbidden counter focused on model/provider/unknown I/O.
      if (route.request().resourceType() === 'stylesheet')
        return route.fulfill({ body: '', contentType: 'text/css' });
      if (route.request().resourceType() === 'image')
        return route.fulfill({
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#2563eb"/></svg>',
          contentType: 'image/svg+xml',
        });
      if (route.request().resourceType() === 'font')
        return route.fulfill({ status: 404, body: 'No remote font fixture' });
      forbidden.push(`${url.origin}${url.pathname}`);
      return route.abort();
    });
    await page.addInitScript(
      ({ user, projectId }) => {
        if (location.origin !== 'https://console.freeappstore.online') return;
        localStorage.setItem(
          'fas:session',
          JSON.stringify({ token: 'fixture-kokoro-token', user }),
        );
        localStorage.setItem('fas_current_project', projectId);
        localStorage.setItem('fas_provider', 'anthropic');
        const fixtures = {
          workers: [] as FixtureWorker[],
          started: 0,
          stopped: 0,
          native: 0,
          copied: 0,
          holdSynthesis: false,
          sources: [] as Array<{ onended: (() => void) | null }>,
          ready(index: number) {
            const worker = this.workers[index];
            const load = worker.messages.findLast((message) => message.type === 'load')!;
            worker.emit({
              type: 'ready',
              id: load.id,
              device: load.device,
              voices: [
                { id: 'af_heart', name: 'Heart', language: 'en-US' },
                { id: 'am_adam', name: 'Adam', language: 'en-US' },
              ],
            });
          },
          finishAudio() {
            this.sources.at(-1)?.onended?.();
          },
          late(index: number, kind: 'ready' | 'audio') {
            const worker = this.workers[index];
            const message = worker.messages.at(-1)!;
            worker.lastHandler?.({
              data:
                kind === 'ready'
                  ? {
                      type: 'ready',
                      id: message.id,
                      device: message.device,
                      voices: [{ id: 'af_heart', name: 'Heart', language: 'en-US' }],
                    }
                  : {
                      type: 'audio',
                      id: message.id,
                      audio: new Float32Array(2400).fill(0.1),
                      sampleRate: 24000,
                    },
            } as MessageEvent);
          },
        };
        class FixtureWorker {
          onmessage: ((event: MessageEvent) => void) | null = null;
          onerror: ((event: ErrorEvent) => void) | null = null;
          onmessageerror: (() => void) | null = null;
          lastHandler: ((event: MessageEvent) => void) | null = null;
          messages: Array<{ type: string; id: number; device?: string }> = [];
          terminated = false;
          emit(data: unknown) {
            this.onmessage?.({ data } as MessageEvent);
          }
          postMessage(message: { type: string; id: number; device?: string }) {
            this.messages.push(message);
            this.lastHandler = this.onmessage;
            if (message.type === 'load')
              queueMicrotask(() => this.emit({ type: 'progress', id: message.id, progress: 0.5 }));
            else if (!fixtures.holdSynthesis)
              queueMicrotask(() =>
                this.emit({
                  type: 'audio',
                  id: message.id,
                  audio: new Float32Array(2400).fill(0.1),
                  sampleRate: 24000,
                }),
              );
          }
          terminate() {
            this.terminated = true;
          }
        }
        const RealWorker = window.Worker;
        Object.defineProperty(window, 'Worker', {
          configurable: true,
          value: function (url: string | URL, options?: WorkerOptions) {
            if (!new.target) throw new TypeError('Worker must be constructed.');
            if (options?.name !== 'vibecode-kokoro') return new RealWorker(url, options);
            const worker = new FixtureWorker();
            fixtures.workers.push(worker);
            return worker;
          },
        });
        class Utterance {
          text: string;
          volume = 1;
          lang = '';
          rate = 1;
          voice: unknown;
          onend: (() => void) | null = null;
          onerror: (() => void) | null = null;
          constructor(text: string) {
            this.text = text;
          }
        }
        Object.defineProperty(window, 'SpeechSynthesisUtterance', {
          configurable: true,
          value: Utterance,
        });
        Object.defineProperty(window, 'speechSynthesis', {
          configurable: true,
          value: {
            getVoices: () => [],
            addEventListener() {},
            removeEventListener() {},
            cancel() {},
            speak() {
              fixtures.native++;
            },
          },
        });
        class AudioOutput {
          state = 'suspended';
          destination = {};
          async resume() {
            this.state = 'running';
          }
          async suspend() {
            this.state = 'suspended';
          }
          async close() {
            this.state = 'closed';
          }
          createBuffer(_channels: number, length: number, sampleRate: number) {
            return {
              duration: length / sampleRate,
              copyToChannel(data: Float32Array) {
                if (data.length !== length || !data.every(Number.isFinite))
                  throw new Error('Invalid fixture PCM');
                fixtures.copied++;
              },
            };
          }
          createBufferSource() {
            const source = {
              buffer: null,
              onended: null as (() => void) | null,
              connect() {},
              disconnect() {},
              start() {
                fixtures.started++;
              },
              stop() {
                fixtures.stopped++;
              },
            };
            fixtures.sources.push(source);
            return source;
          }
        }
        Object.defineProperty(window, 'AudioContext', { configurable: true, value: AudioOutput });
        Object.assign(window, { kokoroFixture: fixtures });
      },
      { user, projectId },
    );
    const state = () =>
      page.evaluate(() => {
        const fixture = (
          window as unknown as {
            kokoroFixture: {
              workers: Array<{ terminated: boolean; messages: unknown[] }>;
              started: number;
              stopped: number;
              native: number;
              copied: number;
            };
          }
        ).kokoroFixture;
        return {
          workers: fixture.workers.length,
          terminated: fixture.workers.filter((worker) => worker.terminated).length,
          started: fixture.started,
          stopped: fixture.stopped,
          native: fixture.native,
          copied: fixture.copied,
          syntheses: fixture.workers
            .flatMap((worker) => worker.messages)
            .filter((message) => (message as { type?: string }).type === 'synthesize').length,
        };
      });
    const command = (
      method: 'ready' | 'late' | 'finishAudio',
      index?: number,
      kind?: 'ready' | 'audio',
    ) =>
      page.evaluate(
        ({ method, index, kind }) => {
          const fixture = (
            window as unknown as {
              kokoroFixture: {
                ready: (index: number) => void;
                late: (index: number, kind: 'ready' | 'audio') => void;
                finishAudio: () => void;
              };
            }
          ).kokoroFixture;
          if (method === 'finishAudio') fixture.finishAudio();
          else if (method === 'ready') fixture.ready(index!);
          else fixture.late(index!, kind!);
        },
        { method, index, kind },
      );

    await page.goto(`${origin}/build/app/${projectId}`);
    await expect(page.getByText(messages[0].content, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Conversation menu', exact: true }).click();
    const settings = page.locator('fieldset[aria-label="Voice settings"]:visible');
    const mode = settings.getByRole('combobox', { name: 'Voice mode', exact: true });
    await expect(mode).toHaveValue('browser');
    await settings.getByRole('button', { name: 'Preview voice', exact: true }).click();
    await expect.poll(async () => (await state()).native).toBe(1);
    await settings.getByRole('button', { name: 'Stop voice', exact: true }).click();
    await mode.selectOption('api');
    await expect(settings.getByRole('combobox', { name: 'API voice', exact: true })).toHaveValue(
      'marin',
    );
    expect((await state()).workers).toBe(0);
    await mode.selectOption('kokoro');
    await settings
      .getByRole('combobox', { name: 'Local voice device', exact: true })
      .selectOption('wasm');
    expect((await state()).workers).toBe(0);
    await expect(
      settings.getByRole('button', { name: 'Preview voice', exact: true }),
    ).toBeDisabled();
    await settings.getByRole('button', { name: 'Load local voice', exact: true }).click();
    await expect.poll(async () => (await state()).workers).toBe(1);
    await expect(
      settings.getByRole('progressbar', { name: 'Local voice download', exact: true }),
    ).toHaveAttribute('value', '0.5');
    await settings.getByRole('button', { name: 'Stop voice', exact: true }).click();
    await expect.poll(async () => (await state()).terminated).toBe(1);
    await command('late', 0, 'ready');
    await expect(
      settings.getByRole('button', { name: 'Preview voice', exact: true }),
    ).toBeDisabled();
    await settings.getByRole('button', { name: 'Load local voice', exact: true }).click();
    await expect.poll(async () => (await state()).workers).toBe(2);
    await command('ready', 1);
    await expect(settings.getByText('Local voice ready · CPU', { exact: true })).toBeVisible();
    await expect(settings.getByRole('combobox', { name: 'Local voice', exact: true })).toHaveValue(
      'af_heart',
    );
    await settings.getByRole('button', { name: 'Preview voice', exact: true }).click();
    await expect.poll(async () => (await state()).started).toBe(1);
    await expect(settings.getByText(/First audio ready:/)).toBeVisible();
    await command('finishAudio');
    await expect.poll(async () => (await state()).terminated).toBe(1);
    await expect(settings.getByText('Local voice ready · CPU', { exact: true })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('kokoro-settings.png'), fullPage: true });
    await page.getByRole('button', { name: 'Conversation menu', exact: true }).click();
    await page.getByRole('button', { name: 'Speak this message', exact: true }).last().click();
    await expect.poll(async () => (await state()).started).toBe(2);
    await page.getByRole('button', { name: 'Stop speaking', exact: true }).click();
    await page.getByRole('button', { name: 'Conversation menu', exact: true }).click();
    await page.evaluate(() => {
      (
        window as unknown as { kokoroFixture: { holdSynthesis: boolean } }
      ).kokoroFixture.holdSynthesis = true;
    });
    await settings.getByRole('button', { name: 'Preview voice', exact: true }).click();
    await expect(
      settings.getByRole('button', { name: 'Preview voice', exact: true }),
    ).toBeDisabled();
    await expect.poll(async () => (await state()).syntheses).toBe(3);
    await settings.getByRole('button', { name: 'Stop voice', exact: true }).click();
    await expect.poll(async () => (await state()).terminated).toBe(2);
    await command('late', 1, 'audio');
    expect((await state()).started).toBe(2);
    await expect(
      settings.getByRole('button', { name: 'Preview voice', exact: true }),
    ).toBeDisabled();
    await page.evaluate(() => {
      localStorage.setItem('fas_voice_enabled', '1');
      localStorage.setItem('fas_voice_autospeak', '1');
    });
    await page.reload();
    await page.getByRole('button', { name: 'Conversation menu', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Voice mode', exact: true })).toHaveValue(
      'kokoro',
    );
    expect((await state()).workers).toBe(0);
    expect((await state()).started).toBe(0);
    expect(heavy).toEqual([]);
    expect(forbidden).toEqual([]);
    expect(errors).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
      ),
    ).toBe(true);
  });
}

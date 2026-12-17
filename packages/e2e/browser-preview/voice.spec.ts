import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, type Page, test } from '@playwright/test';

/** Stop speaking from the ⋯ menu when it is open (it covers the status strip), else from the strip. */
async function stopVoice(page: Page) {
  const menu = page.getByRole('dialog', { name: 'Conversation', exact: true });
  const scope = (await menu.isVisible()) ? menu : page;
  await scope.getByRole('button', { name: 'Stop voice', exact: true }).first().click();
}

const origin = 'https://console.freeappstore.online';
const api = 'https://api.freeappstore.online';
const agent = 'https://agent.freeappstore.online';
const assets = resolve(process.env.PREVIEW_ASSETS || '../../sites/console/web/public');
const projectId = '913fe300-9650-4e34-a729-8738bcc767cd';

// Valid, silent PCM fixture. No provider or production account receives a request.
function wave() {
  const bytes = Buffer.alloc(364);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(320, 40);
  return bytes;
}

for (const browserSpeech of [true, false]) {
  for (const width of [1280, 390]) {
    test(`built voice controls at ${width}px with native speech ${browserSpeech}`, async ({
      page,
    }) => {
      test.skip(!existsSync(resolve(assets, 'index.html')), 'Requires the Actions-built console.');
      await page.setViewportSize({ width, height: 900 });
      const errors: string[] = [];
      const requests: Array<{ text: string; voice: string; requestId: string }> = [];
      const cancellations: string[] = [];
      let holdNext = false;
      let releasePending: (() => void) | undefined;
      page.on('pageerror', (error) => errors.push(error.message));
      const user = {
        id: 'voice-fixture-owner',
        login: 'Voice fixture',
        avatarUrl: null,
        aud: 'console',
      };
      const project = {
        id: projectId,
        name: 'Voice fixture',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        deployed: false,
      };
      const messages = [{ role: 'assistant', content: 'The voice smoke fixture is ready.' }];
      const headers = {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Headers': 'Authorization,Content-Type',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
      };
      // A single fail-closed router prevents accidental traffic to any live service.
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin === origin) {
          const file = /\.[a-z0-9]+$/i.test(url.pathname) ? url.pathname.slice(1) : 'index.html';
          try {
            const body = await readFile(resolve(assets, file));
            return route.fulfill({
              body,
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
          if (route.request().method() === 'OPTIONS')
            return route.fulfill({ status: 204, headers });
          if (url.pathname === '/v1/voice/speech/cancel') {
            expect(route.request().method()).toBe('POST');
            expect(route.request().headers().authorization).toBe('Bearer fixture-voice-token');
            const body = route.request().postDataJSON() as { requestId: string };
            expect(Object.keys(body)).toEqual(['requestId']);
            cancellations.push(body.requestId);
            releasePending?.();
            releasePending = undefined;
            return route.fulfill({ status: 204, headers });
          }
          if (url.pathname === '/v1/voice/speech') {
            expect(route.request().method()).toBe('POST');
            expect(route.request().headers().authorization).toBe('Bearer fixture-voice-token');
            const body = route.request().postDataJSON() as {
              text: string;
              voice: string;
              requestId: string;
            };
            expect(body.text.length).toBeLessThanOrEqual(1000);
            expect(body.requestId).toMatch(
              /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
            );
            requests.push(body);
            if (holdNext) {
              holdNext = false;
              await new Promise<void>((resolve) => {
                releasePending = resolve;
              });
              // The explicit cancel releases a deliberately late fixture response.
              // Playwright may have already disposed its aborted browser request.
              await route
                .fulfill({ body: wave(), contentType: 'audio/wav', headers })
                .catch(() => {});
              return;
            }
            return route.fulfill({ body: wave(), contentType: 'audio/wav', headers });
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
            return route.fulfill({ status: 404, json: { error: 'No preview fixture' }, headers });
          return route.fulfill({
            json: url.pathname.endsWith('/history')
              ? { messages, appId: null, deployStatus: null }
              : { state: 'idle', detail: 'Draft' },
            headers,
          });
        }
        return route.abort();
      });
      await page.addInitScript(
        ({ user, browserSpeech, projectId }) => {
          if (location.origin !== 'https://console.freeappstore.online') return;
          localStorage.setItem(
            'fas:session',
            JSON.stringify({ token: 'fixture-voice-token', user }),
          );
          localStorage.setItem('fas_current_project', projectId);
          localStorage.setItem('fas_provider', 'anthropic');
          const counters = { native: [] as string[], started: 0, stopped: 0 };
          Object.assign(window, { voiceSmoke: counters });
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
            value: browserSpeech
              ? {
                  getVoices: () => [
                    { voiceURI: 'fixture-system', name: 'Fixture system voice', lang: 'en-US' },
                  ],
                  addEventListener() {},
                  removeEventListener() {},
                  cancel() {},
                  speak(utterance: Utterance) {
                    counters.native.push(utterance.text);
                  },
                }
              : undefined,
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
            async decodeAudioData(bytes: ArrayBuffer) {
              if (!bytes.byteLength) throw new Error('Empty fixture');
              return { duration: 0.01 };
            }
            createBufferSource() {
              return {
                buffer: null,
                onended: null,
                connect() {},
                disconnect() {},
                start() {
                  counters.started++;
                },
                stop() {
                  counters.stopped++;
                },
              };
            }
          }
          Object.defineProperty(window, 'AudioContext', { configurable: true, value: AudioOutput });
        },
        { user, browserSpeech, projectId },
      );

      await page.goto(`${origin}/build/app/${projectId}`);
      await expect(
        page.getByText('The voice smoke fixture is ready.', { exact: true }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Conversation menu', exact: true }).click();
      const voiceSettings = page.locator('fieldset[aria-label="Voice settings"]:visible');
      const mode = voiceSettings.getByRole('combobox', { name: 'Voice mode', exact: true });
      await expect(mode).toHaveValue('browser');
      if (browserSpeech) {
        await page.getByRole('button', { name: 'Preview voice', exact: true }).click();
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                (window as unknown as { voiceSmoke: { native: string[] } }).voiceSmoke.native
                  .length,
            ),
          )
          .toBe(1);
        expect(requests).toHaveLength(0);
        await stopVoice(page);
      } else {
        await expect(
          voiceSettings.getByText('Browser speech is unavailable here.', { exact: false }),
        ).toBeVisible();
        await expect(
          page.getByRole('button', { name: 'Preview voice', exact: true }),
        ).toBeDisabled();
      }
      await mode.selectOption('api');
      await expect(page.getByRole('combobox', { name: 'API voice', exact: true })).toHaveValue(
        'marin',
      );
      await expect(
        voiceSettings.getByText('AI-generated voice sends reply text to OpenAI', { exact: false }),
      ).toBeVisible();
      await page
        .getByRole('checkbox', { name: 'Auto-read assistant replies', exact: true })
        .check();
      expect(requests).toHaveLength(0);
      await page.getByRole('button', { name: 'Preview voice', exact: true }).click();
      await expect.poll(() => requests.length).toBe(1);
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as unknown as { voiceSmoke: { started: number } }).voiceSmoke.started,
          ),
        )
        .toBe(1);
      await stopVoice(page);
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as unknown as { voiceSmoke: { stopped: number } }).voiceSmoke.stopped,
          ),
        )
        .toBe(1);
      await page.getByRole('button', { name: 'Conversation menu', exact: true }).click();
      await page.getByRole('button', { name: 'Speak this message', exact: true }).last().click();
      await expect.poll(() => requests.length).toBe(2);
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as unknown as { voiceSmoke: { started: number } }).voiceSmoke.started,
          ),
        )
        .toBe(2);
      await page.getByRole('button', { name: 'Stop speaking', exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as unknown as { voiceSmoke: { stopped: number } }).voiceSmoke.stopped,
          ),
        )
        .toBe(2);
      expect(requests[1].text).toBe('The voice smoke fixture is ready.');
      expect(cancellations).toEqual([]); // Completed generation needs no backend cancellation.
      await page.getByRole('button', { name: 'Conversation menu', exact: true }).click();
      holdNext = true;
      await page.getByRole('button', { name: 'Preview voice', exact: true }).click();
      await expect.poll(() => requests.length).toBe(3);
      await stopVoice(page);
      await expect.poll(() => cancellations.length).toBe(1);
      expect(cancellations).toEqual([requests[2].requestId]);
      expect(new Set(requests.map((request) => request.requestId)).size).toBe(3);
      expect(
        await page.evaluate(
          () => (window as unknown as { voiceSmoke: { started: number } }).voiceSmoke.started,
        ),
      ).toBe(2);
      await page.goto(`${origin}/build/profile`);
      await expect(page.getByRole('combobox', { name: 'Voice mode', exact: true })).toHaveValue(
        'api',
      );
      await expect(
        page.getByRole('checkbox', { name: 'Auto-read assistant replies', exact: true }),
      ).toBeChecked();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
        ),
      ).toBe(true);
      await page.screenshot({ path: test.info().outputPath('voice-settings.png'), fullPage: true });
      expect(errors).toEqual([]);
    });
  }
}

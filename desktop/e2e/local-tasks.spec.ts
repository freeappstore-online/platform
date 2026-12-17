import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron, type ElectronApplication, expect, test } from '@playwright/test';
import { homeWindow } from './home.js';

test('local AI settings control durable app-scoped translation through the real preload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fas-local-tasks-e2e-'));
  let desktop: ElectronApplication | undefined;
  let model: Server | undefined;
  const sources: string[] = [];
  try {
    model = createServer(async (req, res) => {
      if (req.url !== '/api/chat') {
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end('<!doctype html><title>Local task fixture</title>');
        return;
      }
      let body = '';
      for await (const part of req) body += part;
      const request = JSON.parse(body);
      const source = JSON.parse(request.messages[1].content).source;
      sources.push(source);
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          done: true,
          message: { content: JSON.stringify({ translation: `Translated: ${source.trim()}` }) },
        }),
      );
    });
    await new Promise<void>((resolve) => model!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
    writeFileSync(
      join(dir, 'local-tasks.json'),
      JSON.stringify({
        config: {
          enabled: false,
          provider: 'ollama',
          endpoint: origin,
          model: 'local-test',
          apps: ['sample'],
        },
        tasks: [],
      }),
    );
    const launch = async () => {
      desktop = await _electron.launch({
        args: ['.'],
        cwd: new URL('..', import.meta.url).pathname,
        env: {
          ...process.env,
          FAS_DESKTOP_USER_DATA: dir,
          FAS_DESKTOP_PORT: '0',
          FAS_DEV_APP_ORIGIN: origin,
        } as Record<string, string>,
      });
      return homeWindow(desktop);
    };
    const home = await launch();
    await home
      .getByRole('navigation', { name: 'Main' })
      .getByRole('button', { name: 'Local AI', exact: true })
      .click();
    await expect(home.getByLabel('Installed model name')).toHaveValue('local-test');
    await home.evaluate(() => window.fasDesktop.openApp('sample'));
    await expect
      .poll(() =>
        desktop!
          .windows()
          .find((w) => w.url().startsWith(origin))
          ?.url(),
      )
      .toBeTruthy();
    const app = desktop!.windows().find((w) => w.url().startsWith(origin))!;
    const task = await app.evaluate(async () => {
      const channel = Reflect.get(window, 'fasLocalTasks');
      return channel.request('translate', {
        id: 'durable-test',
        sentences: ['First. ', 'Second.'],
        sourceLanguage: 'en',
        targetLanguage: 'es',
      });
    });
    expect(task.status).toBe('queued');
    expect(sources).toEqual([]);
    await home.getByLabel('Process queued tasks').check();
    await home.getByRole('button', { name: 'Save connection' }).click();
    await expect
      .poll(
        async () =>
          app.evaluate(() =>
            Reflect.get(window, 'fasLocalTasks').request('get', { id: 'durable-test' }),
          ),
        { timeout: 15_000 },
      )
      .toMatchObject({
        status: 'completed',
        result: ['Translated: First.', 'Translated: Second.'],
      });
    expect(sources).toEqual(['First. ', 'Second.']);
    await desktop!.close();
    desktop = undefined;
    const restoredHome = await launch();
    await restoredHome
      .getByRole('navigation', { name: 'Main' })
      .getByRole('button', { name: 'Local AI', exact: true })
      .click();
    await expect(restoredHome.getByRole('region', { name: 'Local task queue' })).toContainText(
      'completed',
    );
    await restoredHome.getByRole('button', { name: 'Delete task and result' }).click();
    await expect(restoredHome.getByText('No tasks yet.')).toBeVisible();
    expect(JSON.parse(readFileSync(join(dir, 'local-tasks.json'), 'utf8')).tasks).toEqual([]);
  } finally {
    await desktop?.close();
    await new Promise<void>((resolve) => (model ? model.close(() => resolve()) : resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

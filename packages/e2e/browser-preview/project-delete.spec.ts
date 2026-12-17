import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';

const origin = 'https://console.freeappstore.online';
const api = 'https://api.freeappstore.online';
const agent = 'https://agent.freeappstore.online';
const assets = resolve(process.env.PREVIEW_ASSETS || '../../sites/console/web/public');
const now = 1_800_000_000_000;
const ids = {
  open: '20000000-0000-4000-8000-000000000001',
  busy: '20000000-0000-4000-8000-000000000002',
  live: '20000000-0000-4000-8000-000000000003',
};

// #1055: delete stale draft projects; a project bound to a published app is kept.
test('deletes drafts with an in-page confirm and keeps a published project', async ({ page }) => {
  test.skip(!existsSync(resolve(assets, 'index.html')), 'Requires the Actions-built console.');
  await page.setViewportSize({ width: 1280, height: 900 });
  const errors: string[] = [];
  const deleted: string[] = [];
  const dialogs: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  const user = { id: 'delete-owner', login: 'Delete fixture', avatarUrl: null, aud: 'console' };
  const sessions = [
    { id: ids.open, name: 'Open draft', deployed: false, createdAt: now, updatedAt: now + 3 },
    { id: ids.busy, name: 'Busy draft', deployed: false, createdAt: now, updatedAt: now + 2 },
    {
      id: ids.live,
      name: 'Live one',
      appId: 'live-one',
      deployed: true,
      createdAt: now,
      updatedAt: now + 1,
    },
  ];
  const headers = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  };
  let busyRefused = false;
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.origin === origin) {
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
    if (url.origin !== api && url.origin !== agent) return route.abort();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const del = url.pathname.match(/^\/session\/([^/]+)\/delete$/);
    if (url.origin === agent && del && method === 'POST') {
      if (del[1] === ids.busy && !busyRefused) {
        busyRefused = true;
        return route.fulfill({
          status: 409,
          headers,
          json: { error: 'A task is running. Wait for it to finish, then delete the project.' },
        });
      }
      deleted.push(del[1]!);
      const at = sessions.findIndex((s) => s.id === del[1]);
      if (at >= 0) sessions.splice(at, 1);
      return route.fulfill({ headers, json: { ok: true } });
    }
    if (url.origin === api) {
      const body =
        url.pathname === '/v1/auth/me'
          ? user
          : url.pathname === '/v1/agent/sessions'
            ? { sessions }
            : url.pathname === '/v1/keys/status'
              ? { keys: [{ provider: 'anthropic', configured: true }] }
              : { apps: [], devices: [], statuses: {}, ok: true };
      return route.fulfill({ json: body, headers });
    }
    if (url.pathname.endsWith('/workspace'))
      return route.fulfill({ status: 404, json: { error: 'No draft fixture' }, headers });
    if (url.pathname.endsWith('/history'))
      return route.fulfill({ json: { messages: [], tasks: [] }, headers });
    return route.fulfill({ json: { state: 'idle', detail: 'Fixture' }, headers });
  });
  await page.addInitScript(
    ({ user, current }) => {
      if (location.origin !== 'https://console.freeappstore.online') return;
      localStorage.setItem('fas:session', JSON.stringify({ token: 'fixture-delete-token', user }));
      localStorage.setItem('fas_current_project', current);
      localStorage.setItem('fas_provider', 'anthropic');
    },
    { user, current: ids.open },
  );

  await page.goto(`${origin}/build/app/${ids.open}`);
  // Delete the open project from the picker: an in-page confirm, then back to the project list.
  await page.getByRole('button', { name: /Open draft/ }).click();
  await page.getByRole('button', { name: 'Delete Open draft', exact: true }).click();
  await expect(page.getByRole('alertdialog', { name: 'Delete Open draft' })).toBeVisible();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page).toHaveURL(/\/build\/?$/);
  expect(deleted).toEqual([ids.open]);

  // The list: a refused delete says why and keeps the draft; the retry works.
  await expect(page.getByText('Busy draft')).toBeVisible();
  await expect(page.getByText('Open draft')).toHaveCount(0);
  await page.getByRole('button', { name: 'Delete Busy draft', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('A task is running');
  await expect(page.getByText('Busy draft')).toBeVisible();
  await page.getByRole('button', { name: 'Delete Busy draft', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('Busy draft')).toHaveCount(0);
  expect(deleted).toEqual([ids.open, ids.busy]);

  // A project bound to a published app is never deleted; the page says why.
  await page.getByRole('button', { name: 'Delete Live one', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('bound to a published app');
  expect(deleted).not.toContain(ids.live);
  expect(dialogs).toEqual([]);
  expect(errors).toEqual([]);
});

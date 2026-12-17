import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';

const origin = 'https://console.freeappstore.online';
const api = 'https://api.freeappstore.online';
const agent = 'https://agent.freeappstore.online';
const assets = resolve(process.env.PREVIEW_ASSETS || '../../sites/console/web/public');
const projectId = 'a8540201-da4d-4f00-b0df-5dd636be90f5';
const finishedId = '10000000-0000-4000-8000-000000000001';
const unfinishedId = '10000000-0000-4000-8000-000000000002';
const nextId = '10000000-0000-4000-8000-000000000003';
const appId = 'task-history-fixture';
const appUrl = `https://${appId}.freeappstore.online`;
const query = 'PageHeader';
const search = {
  id: 'search-header',
  name: 'search_files',
  phase: 'completed',
  turnId: unfinishedId,
  query,
  searchResult: {
    matchCount: 71,
    fileCount: 2,
    references: [{ path: 'web/src/App.tsx', line: 8 }],
    referencesLimited: true,
  },
};
const finishedPrompt = 'Make the app responsive';
const unfinishedPrompt = 'Remove the duplicate page title';
const legacyPrompt = 'A historical request without a retained task';
const now = 1_800_000_000_000;
const tasks = [
  {
    id: finishedId,
    prompt: finishedPrompt,
    status: 'completed',
    startedAt: now,
    completedAt: now + 12_000,
    result: 'Responsive changes passed checks and publishing finished.',
    activities: [
      { id: 'write-app', name: 'write_file', phase: 'completed', path: 'web/src/App.tsx' },
    ],
    changedFiles: ['web/src/App.tsx'],
    deployment: 'live',
  },
  {
    id: unfinishedId,
    prompt: unfinishedPrompt,
    status: 'failed',
    startedAt: now + 20_000,
    completedAt: now + 27_000,
    reason: 'Repeated searches made no progress; no edit was confirmed.',
    activities: [search],
    changedFiles: [],
  },
];
const messages = [
  { role: 'user', content: legacyPrompt },
  { role: 'assistant', content: 'Older response with no retained outcome.' },
  { role: 'user', content: finishedPrompt, turnId: finishedId },
  { role: 'assistant', content: 'Responsive work finished.', turnId: finishedId },
  { role: 'user', content: unfinishedPrompt, turnId: unfinishedId },
  {
    role: 'assistant',
    content: '',
    turnId: unfinishedId,
    toolCalls: [{ id: search.id, name: search.name, input: { pattern: query } }],
  },
  {
    role: 'tool_result',
    content: '',
    turnId: unfinishedId,
    toolResults: [
      { id: search.id, isError: false, phase: 'completed', searchResult: search.searchResult },
    ],
  },
  { role: 'assistant', content: 'The title request remains unfinished.', turnId: unfinishedId },
];

for (const width of [1280, 390]) {
  test(`built prompt history and restored search details at ${width}px`, async ({ page }) => {
    test.skip(!existsSync(resolve(assets, 'index.html')), 'Requires the Actions-built console.');
    await page.setViewportSize({ width, height: 900 });
    const errors: string[] = [];
    const chats: string[] = [];
    const forbidden: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const user = {
      id: 'task-fixture-owner',
      login: 'Task fixture',
      avatarUrl: null,
      aud: 'console',
    };
    const project = {
      id: projectId,
      name: appId,
      appId,
      appUrl,
      deployed: true,
      createdAt: now,
      updatedAt: now,
    };
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Authorization,Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    };
    let releaseChat!: () => void;
    const chatHeld = new Promise<void>((resolve) => {
      releaseChat = resolve;
    });
    // Every request is served from the artifact/fixtures or aborted. Even the chat
    // below is held locally; neither an account nor a paid provider is contacted.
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
      if (url.origin === api || url.origin === agent) {
        if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
        if (
          url.pathname.includes('/voice/') ||
          /\/(?:publish|deploys?)(?:\/|$)/.test(url.pathname)
        ) {
          forbidden.push(url.pathname);
          return route.abort();
        }
        if (url.origin === api) {
          const body =
            url.pathname === '/v1/auth/me'
              ? user
              : url.pathname === '/v1/agent/sessions'
                ? { sessions: [project] }
                : url.pathname === `/v1/agent/sessions/${projectId}`
                  ? { session: { ...project, messages } }
                  : url.pathname === '/v1/keys/status'
                    ? { keys: [{ provider: 'anthropic', configured: true }] }
                    : url.pathname === '/v1/keys/usage'
                      ? { used: 0, limit: 1000, day: 'fixture' }
                      : { apps: [], devices: [], statuses: {}, ok: true };
          return route.fulfill({ json: body, headers });
        }
        if (url.pathname === `/session/${projectId}/chat` && method === 'POST') {
          const body = route.request().postDataJSON() as { message: string };
          chats.push(body.message);
          await chatHeld;
          const task = {
            id: nextId,
            prompt: body.message,
            status: 'completed',
            startedAt: now + 30_000,
            completedAt: now + 31_000,
            activities: [],
            changedFiles: [],
          };
          return route.fulfill({
            contentType: 'text/event-stream',
            headers,
            body: [
              { type: 'task', data: JSON.stringify(task) },
              { type: 'text', data: 'Local fixture response finished.' },
            ]
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join(''),
          });
        }
        if (url.pathname === `/session/${projectId}/history`)
          return route.fulfill({
            json: {
              messages,
              tasks,
              appId,
              appName: appId,
              deployStatus: { phase: 'live', appUrl },
            },
            headers,
          });
        if (url.pathname.endsWith('/workspace'))
          return route.fulfill({ status: 404, json: { error: 'No draft fixture' }, headers });
        return route.fulfill({ json: { state: 'idle', detail: 'Fixture' }, headers });
      }
      return route.abort();
    });
    await page.addInitScript(
      ({ user, projectId }) => {
        if (location.origin !== 'https://console.freeappstore.online') return;
        localStorage.setItem('fas:session', JSON.stringify({ token: 'fixture-task-token', user }));
        localStorage.setItem('fas_current_project', projectId);
        localStorage.setItem('fas_provider', 'anthropic');
      },
      { user, projectId },
    );

    try {
      await page.goto(`${origin}/build/app/${projectId}`);
      // Each prompt is its own section; its task record supplies the status and outcome (#1020).
      const turn = (prompt: string) =>
        page
          .locator('details')
          .filter({ has: page.locator(':scope > summary', { hasText: prompt }) });
      const legacy = turn(legacyPrompt);
      const finished = turn(finishedPrompt);
      const unfinished = turn(unfinishedPrompt);
      await expect(finished.locator(':scope > summary')).toContainText('Done');
      // Collapsed tiles keep the line for the prompt; time and files show once opened.
      await expect(finished.locator(':scope > summary')).not.toContainText('12s');
      await expect(unfinished.locator(':scope > summary')).toContainText('Unfinished');
      await expect(legacy.locator(':scope > summary')).not.toContainText(/Done|Unfinished|Running/);
      // The app is globally published; that must not mark the later title prompt complete.
      await expect(
        page.locator(`a[href="${appUrl}"][aria-label="Open the app in a new tab"]`),
      ).toHaveCount(1);
      // The latest prompt is open; older ones are folded until opened.
      await expect(unfinished).toHaveAttribute('open', '');
      await expect(finished).not.toHaveAttribute('open', '');
      await finished.locator(':scope > summary').click();
      await expect(finished.locator(':scope > summary')).toContainText('12s · 1 file');
      await expect(finished).toContainText('Publishing: live');
      await expect(finished).toContainText('Changed: web/src/App.tsx');
      await expect(unfinished).toContainText('Repeated searches made no progress');
      await expect(unfinished).not.toContainText('Changed:');
      await expect(unfinished).not.toContainText('Publishing:');
      await legacy.locator(':scope > summary').click();
      await expect(legacy).toContainText('Older response with no retained outcome.');

      const searchDetails = page
        .locator('details')
        .filter({ has: page.locator(':scope > summary', { hasText: /^Search details$/ }) });
      await expect(searchDetails).toHaveCount(1);
      await expect(searchDetails.locator('..')).toContainText(
        'Searched project files for “PageHeader” — 71 matches in 2 files',
      );
      await searchDetails.locator(':scope > summary').click();
      await expect(searchDetails).toContainText('Query: PageHeader');
      await expect(searchDetails).toContainText('Installed dependencies are not searched.');
      await expect(searchDetails).toContainText('web/src/App.tsx:8');
      await expect(searchDetails).toContainText('Up to 10 safe file/line references are shown.');
      await expect(
        page.getByText('The title request remains unfinished.', { exact: true }),
      ).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
        ),
      ).toBe(true);
      // Everything about this conversation sits behind one ⋯ menu (#1025).
      await page.getByRole('button', { name: 'Conversation menu', exact: true }).click();
      const menu = page.getByRole('dialog', { name: 'Conversation', exact: true });
      await expect(menu).toContainText('Tokens since this page opened');
      await expect(menu.getByTitle('Copy conversation as JSON')).toBeVisible();
      await expect(menu.locator('select').first()).toBeVisible();
      await expect(menu.getByRole('button', { name: '← All projects', exact: true })).toBeVisible();
      await page.screenshot({ path: test.info().outputPath('conversation-menu.png') });
      await menu.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(menu).toHaveCount(0);
      await page.screenshot({
        path: test.info().outputPath('restored-prompt-search-history.png'),
        fullPage: true,
      });
      expect(chats).toEqual([]);

      // Hold the first fixture response so a second prompt becomes an unsent,
      // editable device queue entry rather than a fabricated server task.
      await page
        .getByRole('textbox', { name: 'Message', exact: true })
        .fill('Start a local fixture response');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect.poll(() => chats.length).toBe(1);
      await page
        .getByRole('textbox', { name: 'Message', exact: true })
        .fill('Keep this prompt unsent');
      await page.getByRole('button', { name: 'Add to queue', exact: true }).click();
      await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Run this one first');
      await page.getByRole('button', { name: 'Add to queue', exact: true }).click();
      const queued = page.getByRole('region', { name: 'Queued prompts', exact: true });
      await expect(queued).toContainText('2 queued on this device');
      await expect(page.getByRole('textbox', { name: 'Queued prompt 1', exact: true })).toHaveValue(
        'Keep this prompt unsent',
      );
      // Future prompts can be reordered before they run (#1021).
      await page.getByRole('button', { name: 'Move queued prompt 2 earlier', exact: true }).click();
      await expect(page.getByRole('textbox', { name: 'Queued prompt 1', exact: true })).toHaveValue(
        'Run this one first',
      );
      await page
        .getByRole('textbox', { name: 'Queued prompt 2', exact: true })
        .fill('Edited unsent prompt');
      await page.getByRole('button', { name: 'Remove queued prompt 2', exact: true }).click();
      await page.getByRole('button', { name: 'Remove queued prompt 1', exact: true }).click();
      await expect(queued).toHaveCount(0);
      releaseChat();
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
      await expect(
        turn('Start a local fixture response').locator(':scope > summary'),
      ).toContainText('Done');
      expect(chats).toEqual(['Start a local fixture response']);
      expect(forbidden).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      releaseChat();
    }
  });
}

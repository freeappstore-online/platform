import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';

// A task that asks the user a question waits as "Needs you" and resumes
// with the answer typed into its own tile (#1043). Every request is served locally.
const origin = 'https://console.freeappstore.online';
const api = 'https://api.freeappstore.online';
const agent = 'https://agent.freeappstore.online';
const assets = resolve(process.env.PREVIEW_ASSETS || '../../sites/console/web/public');
const projectId = 'b8540201-da4d-4f00-b0df-5dd636be90f5';
const waitingId = '20000000-0000-4000-8000-000000000001';
const newId = '20000000-0000-4000-8000-000000000002';
const appId = 'task-answer-fixture';
const now = 1_800_000_000_000;
const waitingPrompt = 'Restyle the timer';
const waitingTask = {
  id: waitingId,
  prompt: waitingPrompt,
  status: 'needs_input',
  startedAt: now,
  completedAt: now + 5_000,
  question: 'Which accent colour should I use?',
  options: ['Blue', 'Green'],
  activities: [],
  changedFiles: [],
};
const messages = [
  { role: 'user', content: waitingPrompt, turnId: waitingId },
  { role: 'assistant', content: 'I can restyle it, but I need a decision.', turnId: waitingId },
];

test('a waiting task shows its question and the answer resumes that task', async ({ page }) => {
  test.skip(!existsSync(resolve(assets, 'index.html')), 'Requires the Actions-built console.');
  await page.setViewportSize({ width: 1280, height: 900 });
  const errors: string[] = [];
  const chats: Array<{ message: string; taskId?: string }> = [];
  const orchestrated: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const user = { id: 'task-answer-owner', login: 'Task fixture', avatarUrl: null, aud: 'console' };
  const project = {
    id: projectId,
    name: appId,
    appId,
    appUrl: `https://${appId}.freeappstore.online`,
    deployed: true,
    createdAt: now,
    updatedAt: now,
  };
  const headers = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  };
  const stream = (events: Array<{ type: string; data: string }>) =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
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
      if (url.pathname === `/session/${projectId}/orchestrator/message` && method === 'POST') {
        const body = route.request().postDataJSON() as { message: string };
        orchestrated.push(body.message);
        // The orchestrator queues it behind the task that waits for its answer.
        return route.fulfill({
          headers,
          json: {
            items: [
              {
                id: newId,
                title: 'Add a footer',
                prompt: body.message,
                origin: 'user',
                attempt: 1,
                createdAt: now + 20_000,
              },
            ],
            awaitingApproval: false,
            messages: [
              { role: 'user', content: body.message, at: now + 20_000 },
              {
                role: 'assistant',
                content: 'Queued. It starts once the waiting task is answered.',
                at: now + 20_001,
              },
            ],
            model: null,
            provider: null,
            active: false,
            waiting: [waitingId],
          },
        });
      }
      if (url.pathname === `/session/${projectId}/chat` && method === 'POST') {
        const body = route.request().postDataJSON() as { message: string; taskId?: string };
        chats.push({ message: body.message, taskId: body.taskId });
        const task = body.taskId
          ? {
              ...waitingTask,
              status: 'completed',
              question: undefined,
              options: undefined,
              result: `Used ${body.message}.`,
            }
          : {
              id: newId,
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
          body: stream([
            { type: 'task', data: JSON.stringify(task) },
            {
              type: 'text',
              data: body.taskId ? `Applied ${body.message}.` : 'Local fixture response finished.',
            },
          ]),
        });
      }
      if (url.pathname === `/session/${projectId}/history`)
        return route.fulfill({
          json: {
            messages,
            tasks: [waitingTask],
            appId,
            appName: appId,
            deployStatus: { phase: 'live', appUrl: project.appUrl },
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

  await page.goto(`${origin}/build/app/${projectId}`);
  // The backlog row flags the waiting task; its question lives in the task's own view.
  const row = page.locator('button', { hasText: waitingPrompt });
  await expect(row).toContainText('Needs you');
  await row.click();
  await expect(page).toHaveURL(new RegExp(`/build/app/${projectId}/task/${waitingId}$`));
  const tile = page.locator('main, body').first();
  await expect(tile).toContainText('Which accent colour should I use?');
  await expect(tile.getByRole('button', { name: 'Blue', exact: true })).toBeVisible();
  // Back to the backlog, and in again with the browser's back/forward.
  await page.getByRole('button', { name: 'Back to backlog', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/build/app/${projectId}$`));
  await row.click();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/build/app/${projectId}$`));

  // A message typed meanwhile goes to the orchestrator, not to the waiting task. The server does not
  // start the next task while this one waits.
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Add a footer');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => orchestrated.length).toBe(1);
  expect(orchestrated).toEqual(['Add a footer']);
  expect(chats).toEqual([]);
  await expect(
    page.getByText('Queued. It starts once the waiting task is answered.'),
  ).toBeVisible();
  await expect(page.getByRole('region', { name: 'Upcoming tasks', exact: true })).toContainText(
    'held while a task waits for your answer',
  );
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();

  await row.click();
  await page.getByLabel('Your answer').fill('Teal');
  await page.getByRole('button', { name: 'Answer', exact: true }).click();
  await expect.poll(() => chats.length).toBe(1);
  expect(chats[0]).toEqual({ message: 'Teal', taskId: waitingId });
  await expect(page.getByText('Applied Teal.')).toBeVisible();
  await expect(page.getByText('Which accent colour should I use?')).toHaveCount(0);
  // The answer joined the task's own thread instead of starting a new task.
  await expect(page.getByText('Teal').first()).toBeVisible();
  await page.getByRole('button', { name: 'Back to backlog', exact: true }).click();
  await expect(row).toContainText('Done');

  // A finished task takes a follow-up in its own thread (#1053).
  await row.click();
  await page.getByLabel('Follow up on this task').fill('Make the digits bigger');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => chats.length).toBe(2);
  expect(chats[1]).toEqual({ message: 'Make the digits bigger', taskId: waitingId });
  await expect(page.getByText('Applied Make the digits bigger.')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/build/app/${projectId}/task/${waitingId}$`));
  expect(errors).toEqual([]);
});

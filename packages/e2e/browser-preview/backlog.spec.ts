import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, type Page, test } from '@playwright/test';

// The orchestrator keeps the project's backlog on the server (#1044): a new app's first plan waits for
// approval, then the tasks run one at a time, and the tasks that have not started can be reordered.
// Every request is served locally; no account or provider is contacted.
const origin = 'https://console.freeappstore.online';
const api = 'https://api.freeappstore.online';
const agent = 'https://agent.freeappstore.online';
const assets = resolve(process.env.PREVIEW_ASSETS || '../../sites/console/web/public');
const projectId = 'c8540201-da4d-4f00-b0df-5dd636be90f5';
const now = 1_800_000_000_000;
const id = (n: number) => `30000000-0000-4000-8000-00000000000${n}`;
const item = (n: number, title: string, origin = 'orchestrator') => ({
  id: id(n),
  title,
  prompt: `Do the ${title} task`,
  origin,
  attempt: 1,
  createdAt: now,
});
const headers = {
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Headers': 'Authorization,Content-Type',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
};

type Item = ReturnType<typeof item>;
interface Server {
  items: Item[];
  awaitingApproval: boolean;
  messages: Array<{ role: string; content: string; at: number }>;
  active: boolean;
  tasks: Array<Record<string, unknown>>;
  /** The user paused the backlog (#1049). */
  paused?: boolean;
  /** Budget caps and use, as the orchestrator reports them (#1045). */
  budget?: Record<string, unknown>;
  /** Resolves the held stream of the running task. */
  release?: () => void;
}

async function serve(page: Page, server: Server, calls: Array<{ path: string; body: unknown }>) {
  const user = { id: 'backlog-owner', login: 'Backlog fixture', avatarUrl: null, aud: 'console' };
  const project = {
    id: projectId,
    name: 'New App',
    deployed: false,
    createdAt: now,
    updatedAt: now,
  };
  let lives = 0;
  const held = new Promise<void>((done) => {
    server.release = done;
  });
  const view = () => ({
    items: server.items,
    awaitingApproval: server.awaitingApproval,
    messages: server.messages,
    model: null,
    provider: null,
    active: server.active,
    waiting: [],
    paused: server.paused === true,
    budget: server.budget ?? null,
  });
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
    if (url.origin !== api && url.origin !== agent) return route.abort();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (url.origin === api) {
      const body =
        url.pathname === '/v1/auth/me'
          ? user
          : url.pathname === '/v1/agent/sessions'
            ? { sessions: [project] }
            : url.pathname === `/v1/agent/sessions/${projectId}`
              ? { session: { ...project, messages: [] } }
              : url.pathname === '/v1/keys/status'
                ? { keys: [{ provider: 'anthropic', configured: true }] }
                : url.pathname === '/v1/keys/usage'
                  ? { used: 0, limit: 1000, day: 'fixture' }
                  : { apps: [], devices: [], statuses: {}, ok: true };
      return route.fulfill({ json: body, headers });
    }
    const base = `/session/${projectId}`;
    if (url.pathname === `${base}/history`)
      return route.fulfill({
        json: {
          messages: server.tasks.map((task) => ({
            role: 'user',
            content: task.prompt,
            turnId: task.id,
          })),
          tasks: server.tasks,
          orchestrator: view(),
          appId: null,
        },
        headers,
      });
    if (url.pathname === `${base}/orchestrator` && method === 'GET')
      return route.fulfill({ json: view(), headers });
    if (url.pathname.startsWith(`${base}/orchestrator/`) && method === 'POST') {
      const path = url.pathname.slice(`${base}/orchestrator`.length);
      const body = route.request().postDataJSON() as Record<string, unknown>;
      calls.push({ path, body });
      if (path === '/message') {
        server.items = [item(1, 'Timer screen'), item(2, 'Alarm sound'), item(3, 'Settings page')];
        server.awaitingApproval = true;
        server.messages = [
          { role: 'user', content: String(body.message), at: now },
          { role: 'assistant', content: 'Here is a plan in three tasks.', at: now + 1 },
        ];
      } else if (path === '/reorder') {
        const order = body.order as string[];
        const byId = new Map(server.items.map((row) => [row.id, row]));
        server.items = [
          ...order.flatMap((key) => (byId.has(key) ? [byId.get(key) as Item] : [])),
          ...server.items.filter((row) => !order.includes(row.id)),
        ];
      } else if (path === '/remove') {
        server.items = server.items.filter((row) => row.id !== body.id);
      } else if (path === '/update') {
        server.items = server.items.map((row) =>
          row.id === body.id
            ? { ...row, title: String(body.title), prompt: String(body.prompt) }
            : row,
        );
      } else if (path === '/settings') {
        const settings = server.budget?.settings as Record<string, number>;
        server.budget = { ...server.budget, settings: { ...settings, ...(body.budget as object) } };
      } else if (path === '/pause' || path === '/resume') {
        server.paused = path === '/pause';
      } else if (path === '/publish') {
        server.messages = [{ role: 'assistant', content: 'Publishing the draft.', at: now }];
      } else if (path === '/approve') {
        // The first task starts; the rest wait their turn.
        const [first, ...rest] = server.items;
        server.items = rest;
        server.awaitingApproval = false;
        server.active = true;
        server.tasks = [
          {
            id: first?.id,
            prompt: first?.prompt,
            title: first?.title,
            status: 'running',
            startedAt: now + 10,
            activities: [],
            changedFiles: [],
          },
        ];
      }
      return route.fulfill({ json: view(), headers });
    }
    if (url.pathname === `${base}/live`) {
      const first = server.tasks[0] as Record<string, unknown>;
      // The first connection gets the task's start at once; a later one waits for the task to finish.
      if (!lives++)
        return route.fulfill({
          contentType: 'text/event-stream',
          headers,
          body: stream([{ type: 'task', data: JSON.stringify(first) }]),
        });
      await held;
      server.active = false;
      server.tasks = [
        { ...first, status: 'completed', completedAt: now + 20, result: 'Timer built.' },
      ];
      return route.fulfill({
        contentType: 'text/event-stream',
        headers,
        body: stream([
          { type: 'text', data: 'Timer built.' },
          { type: 'task', data: JSON.stringify(server.tasks[0]) },
        ]),
      });
    }
    if (url.pathname === `${base}/chat`)
      return route.fulfill({ status: 500, json: { error: 'unexpected' }, headers });
    if (url.pathname.endsWith('/workspace'))
      return route.fulfill({ status: 404, json: { error: 'No draft fixture' }, headers });
    return route.fulfill({ json: { state: 'idle', detail: 'Fixture' }, headers });
  });
  await page.addInitScript(
    ({ user, projectId }) => {
      if (location.origin !== 'https://console.freeappstore.online') return;
      localStorage.setItem('fas:session', JSON.stringify({ token: 'fixture-backlog-token', user }));
      localStorage.setItem('fas_current_project', projectId);
      localStorage.setItem('fas_provider', 'anthropic');
    },
    { user, projectId },
  );
}

const upcoming = (page: Page) => page.getByRole('region', { name: 'Upcoming tasks', exact: true });
const titles = (page: Page) => upcoming(page).locator('li > div > span.font-semibold:nth-child(2)');

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured first argument.
test.beforeEach(({}, testInfo) => {
  testInfo.skip(!existsSync(resolve(assets, 'index.html')), 'Requires the Actions-built console.');
});

test('a new app: the orchestrator proposes a backlog, the user edits and approves it, then the first task runs', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const calls: Array<{ path: string; body: unknown }> = [];
  const server: Server = {
    items: [],
    awaitingApproval: false,
    messages: [],
    active: false,
    tasks: [],
  };
  await serve(page, server, calls);
  await page.goto(`${origin}/build/app/${projectId}`);

  await page
    .getByRole('textbox', { name: 'Message', exact: true })
    .fill('A timer app with an alarm');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Here is a plan in three tasks.', { exact: true })).toBeVisible();
  await expect(upcoming(page)).toContainText('Proposed plan · 3 tasks');
  await expect(titles(page)).toHaveText(['Timer screen', 'Alarm sound', 'Settings page']);
  // Nothing runs before approval, and no task was started by the message itself.
  await expect(page.locator('button', { hasText: 'Timer screen' })).toHaveCount(0);

  // The user changes the plan first: edit a task, then move the last one up.
  await page.getByRole('button', { name: 'Edit upcoming task 2', exact: true }).click();
  await page
    .getByRole('textbox', { name: 'Title of upcoming task 2', exact: true })
    .fill('Alarm with a chime');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(titles(page)).toHaveText(['Timer screen', 'Alarm with a chime', 'Settings page']);
  await page.getByRole('button', { name: 'Move upcoming task 3 earlier', exact: true }).click();
  await expect(titles(page)).toHaveText(['Timer screen', 'Settings page', 'Alarm with a chime']);
  expect(calls.map((call) => call.path)).toEqual(['/message', '/update', '/reorder']);
  expect(calls[2]!.body).toEqual({ order: [id(1), id(3), id(2)] });

  await page.screenshot({ path: test.info().outputPath('proposed-backlog.png'), fullPage: true });
  await page.getByRole('button', { name: 'Approve backlog', exact: true }).click();
  await expect.poll(() => calls.at(-1)?.path).toBe('/approve');
  expect(calls.at(-1)?.body).toMatchObject({ aiConfig: { provider: 'anthropic' } });
  // The first task is now a running tile; the other two stay upcoming, in the chosen order.
  const tile = page.locator('button', { hasText: 'Timer screen' });
  await expect(tile).toContainText('Running');
  await expect(upcoming(page)).toContainText('Up next · 2');
  await expect(upcoming(page)).not.toContainText('Proposed plan');
  await expect(titles(page)).toHaveText(['Settings page', 'Alarm with a chime']);
  await expect(page.getByRole('button', { name: 'Approve backlog', exact: true })).toHaveCount(0);

  server.release?.();
  await expect(tile).toContainText('Done');
  await tile.click();
  await expect(page).toHaveURL(new RegExp(`/task/${id(1)}$`));
  await expect(page.getByText('Timer built.', { exact: true }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('reordering the upcoming tasks while one runs leaves the started task where it is', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const calls: Array<{ path: string; body: unknown }> = [];
  const server: Server = {
    items: [item(2, 'Alarm sound'), item(3, 'Settings page', 'fix'), item(4, 'Dark mode')],
    awaitingApproval: false,
    messages: [],
    active: true,
    tasks: [
      {
        id: id(1),
        prompt: 'Do the Timer screen task',
        title: 'Timer screen',
        status: 'running',
        startedAt: now,
        activities: [],
        changedFiles: [],
      },
    ],
  };
  await serve(page, server, calls);
  await page.goto(`${origin}/build/app/${projectId}`);

  const tile = page.locator('button', { hasText: 'Timer screen' });
  await expect(tile).toContainText('Running');
  await expect(upcoming(page)).toContainText('Up next · 3');
  await expect(titles(page)).toHaveText(['Alarm sound', 'Settings page', 'Dark mode']);
  await expect(upcoming(page).getByText('Fix 1', { exact: true })).toBeVisible();
  // The first upcoming task cannot move earlier; the running task has no reorder controls at all.
  await expect(
    page.getByRole('button', { name: 'Move upcoming task 1 earlier', exact: true }),
  ).toBeDisabled();

  await page.getByRole('button', { name: 'Move upcoming task 3 earlier', exact: true }).click();
  await expect(titles(page)).toHaveText(['Alarm sound', 'Dark mode', 'Settings page']);
  await page.getByRole('button', { name: 'Move upcoming task 2 earlier', exact: true }).click();
  await expect(titles(page)).toHaveText(['Dark mode', 'Alarm sound', 'Settings page']);
  expect(calls.map((call) => call.body)).toEqual([
    { order: [id(2), id(4), id(3)] },
    { order: [id(4), id(2), id(3)] },
  ]);
  await page.getByRole('button', { name: 'Remove upcoming task 3', exact: true }).click();
  await expect(titles(page)).toHaveText(['Dark mode', 'Alarm sound']);
  await expect(tile).toContainText('Running');
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    ),
  ).toBe(true);
  server.release?.();
  expect(errors).toEqual([]);
});

test('the Publish draft button goes to the orchestrator, and the menu shows and edits the budget', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const calls: Array<{ path: string; body: unknown }> = [];
  const server: Server = {
    items: [],
    awaitingApproval: false,
    messages: [],
    active: false,
    tasks: [
      {
        id: id(1),
        prompt: 'Do the Timer screen task',
        title: 'Timer screen',
        status: 'needs_input',
        startedAt: now,
        question:
          'I stopped this task because it used its step budget (25 of 25 model steps). Continue with more budget (one more allowance), or skip the task?',
        options: ['Continue with more budget', 'Skip this task'],
        budgetStop: true,
        steps: 25,
        activities: [],
        changedFiles: [],
      },
    ],
    budget: {
      settings: { taskSteps: 25, taskTokens: 1500000, projectSteps: 400, projectTokens: 10000000 },
      project: { steps: 25, tokens: 600000 },
      task: { id: id(1), steps: 25, tokens: 600000, stepCap: 25, tokenCap: 1500000 },
      paused: false,
    },
  };
  await serve(page, server, calls);
  await page.goto(`${origin}/build/app/${projectId}`);

  // A task that hit its cap waits for the user, with the reason and the two ways on.
  const tile = page.locator('button', { hasText: 'Timer screen' });
  await expect(tile).toContainText('Needs you');

  await page.getByRole('button', { name: 'Conversation menu', exact: true }).click();
  const budget = page.getByLabel('Budget', { exact: true });
  await expect(budget).toContainText('Steps per task (25 / 25 used)');
  await expect(budget).toContainText('Steps per project (25 / 400 used)');
  await expect(budget).toContainText('Tokens per project (600,000 / 10,000,000 used)');
  await budget.getByLabel('Steps per project', { exact: true }).fill('800');
  await budget.getByLabel('Steps per project', { exact: true }).blur();
  await expect.poll(() => calls.at(-1)?.path).toBe('/settings');
  expect(calls.at(-1)?.body).toMatchObject({
    budget: { projectSteps: 800 },
    aiConfig: { provider: 'anthropic' },
  });
  await expect(budget).toContainText('Steps per project (25 / 800 used)');
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  // Publish draft is the orchestrator's publish, not a prompt for a task.
  await page.getByRole('button', { name: 'Publish draft', exact: true }).click();
  await expect.poll(() => calls.at(-1)?.path).toBe('/publish');
  expect(calls.at(-1)?.body).toMatchObject({ aiConfig: { provider: 'anthropic' } });
  expect(calls.map((call) => call.path)).not.toContain('/add');
  expect(errors).toEqual([]);
});

test('the menu pauses the backlog, the backlog header shows Paused with Resume, and Resume starts it again', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const calls: Array<{ path: string; body: unknown }> = [];
  const server: Server = {
    items: [item(2, 'Alarm sound'), item(3, 'Settings page')],
    awaitingApproval: false,
    messages: [],
    active: false,
    tasks: [
      {
        id: id(1),
        prompt: 'Do the Timer screen task',
        title: 'Timer screen',
        status: 'completed',
        startedAt: now,
        completedAt: now + 5,
        activities: [],
        changedFiles: [],
      },
    ],
  };
  await serve(page, server, calls);
  await page.goto(`${origin}/build/app/${projectId}`);

  await expect(upcoming(page)).toContainText('Up next · 2');
  await expect(upcoming(page)).not.toContainText('Paused');
  // ⏸ on the bar pauses; it turns into ▶.
  await page.getByRole('button', { name: 'Pause the backlog', exact: true }).click();
  await expect.poll(() => calls.at(-1)?.path).toBe('/pause');
  await expect(page.getByRole('button', { name: 'Run the backlog', exact: true })).toBeVisible();

  // The backlog header says so and offers Resume.
  await expect(upcoming(page)).toContainText('Paused · Up next · 2');
  await upcoming(page).getByRole('button', { name: 'Resume backlog', exact: true }).click();
  await expect.poll(() => calls.at(-1)?.path).toBe('/resume');
  expect(calls.at(-1)?.body).toMatchObject({ aiConfig: { provider: 'anthropic' } });
  await expect(upcoming(page)).not.toContainText('Paused');
  await expect(page.getByRole('button', { name: 'Pause the backlog', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

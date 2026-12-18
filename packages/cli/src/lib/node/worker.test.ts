import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveState } from './client.js';

const fixtures = vi.hoisted(() => ({ claims: 0, generated: 0, disposed: 0 }));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  freemem: () => 4e9,
  loadavg: () => [0, 0, 0],
}));
vi.mock('./runtime.js', () => ({
  checkRuntime: () => {},
  createNodeRunner: async () => ({
    generate: async () => {
      fixtures.generated++;
      return { file: new Blob(['audio']), meta: {} };
    },
    dispose: () => fixtures.disposed++,
  }),
}));
vi.mock('./model.js', () => ({ modelInstalled: () => true }));
vi.mock('@freeappstore/sdk', () => ({
  Generation: class {
    async contribute(options: {
      generate: (job: unknown, lease: unknown) => Promise<unknown>;
      onProgress: (event: unknown) => void;
      signal: AbortSignal;
    }) {
      fixtures.claims++;
      await options.generate({ id: 'job123', appId: 'books' }, { renew: async () => {} });
      if (!options.signal.aborted) options.onProgress({ stage: 'submitted' });
      return { stopped: options.signal.aborted ? 'aborted' : 'limit' };
    }
  },
}));

import { runNode } from './worker.js';

let dir = '';
const reports: Record<string, unknown>[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fas-node-worker-'));
  await saveState(dir, {
    api: 'https://api.freeappstore.online',
    token: 'ndev_fixture',
    label: 'fixture',
    completed: 0,
    failed: 0,
  });
  fixtures.claims = fixtures.generated = fixtures.disposed = 0;
  reports.length = 0;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});
const options = () => ({
  dir,
  apps: ['books'],
  models: ['kokoro@v1.0'],
  mode: 'low' as const,
  once: true,
  signal: new AbortController().signal,
});
function reply(policy: unknown) {
  return new Response(JSON.stringify({ policy }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}
it('claims opted-in work and persists completed jobs with bounded metadata', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      reports.push(JSON.parse(init.body));
      return reply({ paused: false, mode: 'low', apps: ['books', 'unapproved'] });
    }),
  );
  await runNode(options());
  expect(fixtures.claims).toBe(1);
  expect(fixtures.generated).toBe(1);
  expect(fixtures.disposed).toBe(1);
  expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).completed).toBe(1);
  expect(reports.at(-1)?.completed).toBe(1);
  expect(JSON.stringify(reports)).not.toContain('ndev_fixture');
  expect(reports[1]?.current).toEqual({ appId: 'books', jobId: 'job123', completed: 0, total: 0 });
});
it('honors remote pause before any claim', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      reports.push(JSON.parse(init.body));
      return reply({ paused: true, mode: 'low', apps: ['books'] });
    }),
  );
  await runNode(options());
  expect(fixtures.claims).toBe(0);
  expect(reports.at(-1)?.status).toBe('paused');
  expect(reports.at(-1)?.effectivePolicy).toMatchObject({ paused: true });
});
it('does not generate or upload after revocation at a claim heartbeat', async () => {
  let calls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      ++calls === 1
        ? reply({ paused: false, mode: 'low', apps: ['books'] })
        : new Response('', { status: 401 }),
    ),
  );
  await expect(runNode(options())).rejects.toThrow('control connection lost');
  expect(fixtures.generated).toBe(0);
  expect(fixtures.disposed).toBe(1);
  expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).completed).toBe(0);
});
it('fails closed when activity observer missing even in low mode', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => reply({ paused: false, mode: 'low', apps: ['books'] })),
  );
  await runNode({ ...options(), activityFile: join(dir, 'missing.json') });
  expect(fixtures.claims).toBe(0);
});
it('remote idle requires activity monitor even when local policy allows low', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => reply({ paused: false, mode: 'idle', apps: ['books'] })),
  );
  await runNode(options());
  expect(fixtures.claims).toBe(0);
});

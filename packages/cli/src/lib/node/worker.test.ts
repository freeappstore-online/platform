import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveState } from './client.js';

const fixtures = vi.hoisted(() => ({
  claims: 0,
  generated: 0,
  disposed: 0,
  sets: [] as any[],
  selected: [] as string[],
  claimStatus: 0,
  discoveryStatus: 0,
  modelError: false,
}));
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
      if (fixtures.modelError) throw new Error('Native model failed');
      return { file: new Blob(['audio']), meta: {} };
    },
    dispose: () => fixtures.disposed++,
  }),
}));
vi.mock('./model.js', () => ({ modelInstalled: () => true }));
vi.mock('@freeappstore/sdk', () => ({
  Generation: class {
    async openWork() {
      if (fixtures.discoveryStatus)
        throw Object.assign(new Error('Discovery refused'), { status: fixtures.discoveryStatus });
      return fixtures.sets;
    }
    async contribute(options: {
      generate: (job: unknown, lease: unknown) => Promise<unknown>;
      onProgress: (event: unknown) => void;
      signal: AbortSignal;
      setId: string;
    }) {
      if (fixtures.claimStatus)
        throw Object.assign(new Error('Capacity refused'), { status: fixtures.claimStatus });
      fixtures.claims++;
      options.onProgress({ stage: 'generating' });
      fixtures.selected.push(options.setId);
      await options.generate({ id: 'job123', appId: 'books' }, { renew: async () => {} });
      if (!options.signal.aborted) options.onProgress({ stage: 'submitted' });
      return { stopped: options.signal.aborted ? 'aborted' : 'limit' };
    }
  },
}));

import { runNode } from './worker.js';

function speechSet(overrides: Record<string, unknown> = {}) {
  return {
    setId: 'english',
    kind: 'tts',
    model: 'kokoro',
    modelVersion: 'v1.0',
    params: { voice: 'af_heart' },
    language: 'en',
    formats: ['audio/mp4'],
    maxBytes: 25000000,
    open: 1,
    ...overrides,
  };
}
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
  fixtures.sets = [speechSet()];
  fixtures.selected = [];
  fixtures.claimStatus = fixtures.discoveryStatus = 0;
  fixtures.modelError = false;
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

it('skips unsupported French, Portuguese and Italian sets before claiming the exact English set', async () => {
  fixtures.sets = [
    speechSet({ setId: 'french', language: 'fr', params: { voice: 'ff_siwis' } }),
    speechSet({ setId: 'portuguese', language: 'pt', params: { voice: 'pf_dora' } }),
    speechSet({ setId: 'italian', language: 'it', params: { voice: 'if_sara' } }),
    speechSet(),
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => reply({ paused: false, mode: 'low', apps: ['books'] })),
  );
  await runNode(options());
  expect(fixtures.selected).toEqual(['english']);
  expect(fixtures.generated).toBe(1);
});
it('does not claim incompatible formats, parameters or a model version not locally selected', async () => {
  fixtures.sets = [
    speechSet({ formats: ['audio/wav'] }),
    speechSet({ params: { voice: 'af_heart', pitch: 2 } }),
    speechSet({ modelVersion: 'v1.1-zh', params: { voice: 'af_maple' } }),
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => reply({ paused: false, mode: 'low', apps: ['books'] })),
  );
  await runNode(options());
  expect(fixtures.claims).toBe(0);
  expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).failed).toBe(0);
});
it('can select a supported Spanish set while declining an earlier mismatched voice language', async () => {
  fixtures.sets = [
    speechSet({ setId: 'mismatch', language: 'es', params: { voice: 'af_heart' } }),
    speechSet({ setId: 'spanish', language: 'es', params: { voice: 'ef_dora' } }),
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => reply({ paused: false, mode: 'low', apps: ['books'] })),
  );
  await runNode(options());
  expect(fixtures.selected).toEqual(['spanish']);
});

it('holds account capacity without recording a model failure or synthesizing a job', async () => {
  fixtures.claimStatus = 429;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      reports.push(JSON.parse(init.body));
      return reply({ paused: false, mode: 'low', apps: ['books'] });
    }),
  );
  await runNode(options());
  expect(fixtures.generated).toBe(0);
  expect(fixtures.claims).toBe(0);
  expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).failed).toBe(0);
  expect(reports.at(-1)).toMatchObject({ status: 'paused', reason: 'load', failed: 0 });
});
it('blocked discovery neither claims work nor records a model failure', async () => {
  fixtures.discoveryStatus = 403;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      reports.push(JSON.parse(init.body));
      return reply({ paused: false, mode: 'low', apps: ['books'] });
    }),
  );
  await runNode(options());
  expect(fixtures.claims).toBe(0);
  expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).failed).toBe(0);
  expect(reports.at(-1)).toMatchObject({ status: 'paused', reason: 'local_pause', failed: 0 });
});

it('counts and reports a genuine post-claim native model failure', async () => {
  fixtures.modelError = true;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      reports.push(JSON.parse(init.body));
      return reply({ paused: false, mode: 'low', apps: ['books'] });
    }),
  );
  await runNode(options());
  expect(fixtures.claims).toBe(1);
  expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).failed).toBe(1);
  expect(reports.at(-1)).toMatchObject({ status: 'error', reason: 'model_error', failed: 1 });
});

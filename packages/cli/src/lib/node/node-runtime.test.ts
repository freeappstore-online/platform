import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activityHold, effectivePolicy, NodeApi, saveState } from './client.js';
import { VOICE_PACKAGES } from './voices.js';

it('keeps the CLI speech frontend and trusted manifest identical to Desktop', () => {
  for (const file of [
    'voices.ts',
    'kokoro.ts',
    'model.ts',
    'offline-tts.ts',
    'process-priority.ts',
    'audio-quality.ts',
  ]) {
    const copied = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      .split('\n')
      .slice(1)
      .join('\n')
      .replace(
        "new URL('../../../resources/', import.meta.url)",
        "new URL('../../resources/', import.meta.url)",
      );
    const source = readFileSync(
      new URL(`../../../../../desktop/src/main/${file}`, import.meta.url),
      'utf8',
    );
    expect(copied, file).toBe(source);
  }
});
it('pins every downloaded voice model to the approved catalogue', () => {
  const catalogue = JSON.parse(
    readFileSync(
      new URL('../../../../../packages/backend/config/generation-models.json', import.meta.url),
      'utf8',
    ),
  );
  const encoded = JSON.stringify(catalogue);
  for (const pkg of VOICE_PACKAGES) {
    expect(encoded).toContain(pkg.sha256);
    expect(pkg.url).toMatch(
      /^https:\/\/github.com\/k2-fsa\/sherpa-onnx\/releases\/download\/tts-models\//,
    );
  }
});
describe('local policy precedence', () => {
  const local = { paused: false, mode: 'idle' as const, apps: ['books', 'lingualisten'] };
  it('remote policy cannot relax idle or expand local app permission', () => {
    expect(
      effectivePolicy(local, { paused: false, mode: 'low', apps: ['books', 'other'] }),
    ).toEqual({ paused: false, mode: 'idle', apps: ['books'] });
  });
  it('honors remote pause and a more restrictive mode', () => {
    expect(
      effectivePolicy({ ...local, mode: 'low' }, { paused: true, mode: 'idle', apps: [] }),
    ).toEqual({ paused: true, mode: 'idle', apps: [] });
  });
});
describe('local activity freshness', () => {
  it.each([
    null,
    {},
    { busy: false, observedAt: 0 },
    { busy: false, observedAt: Infinity },
    { busy: false, observedAt: 110000 },
  ])('fails closed on stale or invalid observation %j', (data) =>
    expect(activityHold(data, 100000)).toBe('coder_busy'),
  );
  it('allows a fresh idle reading', () =>
    expect(activityHold({ busy: false, observedAt: 99999 }, 100000)).toBeNull());
  it('preserves CI priority', () =>
    expect(activityHold({ busy: true, reason: 'ci_busy', observedAt: 99999 }, 100000)).toBe(
      'ci_busy',
    ));
});
afterEach(() => vi.unstubAllGlobals());
it('stores credentials in a private profile without returning them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fas-node-test-'));
  try {
    await saveState(dir, {
      api: 'https://api.freeappstore.online',
      token: 'ndev_fixture',
      label: 'test',
      completed: 2,
      failed: 0,
    });
    expect((await stat(join(dir, 'state.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).completed).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('fails closed on credential revocation without disclosing response text', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('secret-server-details', { status: 401 })),
  );
  await expect(
    new NodeApi({ api: 'https://example.com', token: 'ndev_fixture' }).request('/native/me'),
  ).rejects.toThrow('expired or revoked');
});

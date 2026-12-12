import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../index.js';
import { sealSecret } from '../lib/encryption.js';
import { signSession } from '../lib/session.js';
import { hasSqlite, sqliteD1 } from '../lib/sqlite-d1.testutil.js';
import {
  generateVoice,
  recordVoiceCancellation,
  releaseVoice,
  reserveVoice,
  VOICE_LIMITS,
  VOICE_MODEL,
  watchVoiceCancellation,
} from '../lib/voice-speech.js';
import type { Env } from '../types.js';

const SIGNING_KEY = 'a'.repeat(64);
const KEK = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const VAULT_KEY = 'fake-user-openai-key';

class VoiceSocket extends EventTarget {
  sent: Array<Record<string, any>> = [];
  closes = 0;
  mode: 'success' | 'pending' | 'empty' | 'incomplete' | 'mismatched' = 'success';
  accept() {
    queueMicrotask(() => this.emit({ type: 'session.created' }));
  }
  close() {
    this.closes++;
  }
  emit(data: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
  }
  send(raw: string) {
    const event = JSON.parse(raw);
    this.sent.push(event);
    if (event.type === 'session.update')
      queueMicrotask(() => this.emit({ type: 'session.updated' }));
    if (event.type !== 'response.create') return;
    queueMicrotask(() => {
      this.emit({ type: 'response.created', response: { id: 'response-one' } });
      if (this.mode === 'pending') return;
      if (this.mode !== 'empty')
        this.emit({
          type: 'response.output_audio.delta',
          response_id: this.mode === 'mismatched' ? 'other' : 'response-one',
          delta: btoa('\x01\x02\x03\x04'),
        });
      this.emit({
        type: 'response.done',
        response: {
          id: 'response-one',
          status: this.mode === 'incomplete' ? 'incomplete' : 'completed',
        },
      });
    });
  }
}

function upstream(socket = new VoiceSocket()) {
  const fetcher = vi.fn().mockResolvedValue({ status: 101, webSocket: socket, body: null });
  vi.stubGlobal('fetch', fetcher);
  return { socket, fetcher };
}

async function environment(withKey = true) {
  const { db, d1 } = sqliteD1();
  for (const [id, name] of [
    ['gh:1', 'alice'],
    ['gh:2', 'bob'],
  ])
    db.prepare(
      'INSERT INTO users (id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)',
    ).run(id, id === 'gh:1' ? 1 : 2, name, Date.now());
  if (withKey) {
    const key = await sealSecret(VAULT_KEY, KEK);
    await d1
      .prepare(
        'INSERT INTO user_api_keys (user_id, provider, key_ciphertext, dek_wrapped, iv) VALUES (?, ?, ?, ?, ?)',
      )
      .bind('gh:1', 'openai', key.keyCiphertext.buffer, key.dekWrapped.buffer, key.iv.buffer)
      .run();
  }
  return { db, env: { DB: d1, SESSION_SIGNING_KEY: SIGNING_KEY, APP_SECRET_KEK: KEK } as Env };
}

async function request(
  env: Env,
  body: unknown = { text: 'Read this.', voice: 'marin' },
  options: {
    user?: string;
    aud?: string;
    signal?: AbortSignal;
    lifetime?: Promise<unknown>[];
    path?: string;
  } = {},
) {
  const token = await signSession(options.user ?? 'gh:1', SIGNING_KEY, {
    aud: options.aud ?? 'console',
  });
  return app.request(
    options.path ?? '/v1/voice/speech',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    env,
    {
      waitUntil: (promise) => {
        options.lifetime?.push(promise);
      },
      passThroughOnException() {},
      props: {},
    },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.skipIf(!hasSqlite)('console voice route', () => {
  const firstId = '00000000-0000-4000-8000-000000000001';
  const secondId = '00000000-0000-4000-8000-000000000002';
  const cancel = (env: Env, requestId: string, user = 'gh:1') =>
    request(env, { requestId }, { user, path: '/v1/voice/speech/cancel' });

  it('honors idempotent pre-reservation cancellation without quota spend or provider access', async () => {
    const { db, env } = await environment();
    const { fetcher } = upstream();
    expect((await cancel(env, firstId)).status).toBe(204);
    expect((await cancel(env, firstId)).status).toBe(204);
    const response = await request(env, { text: 'Do not generate.', requestId: firstId });
    expect(response.status).toBe(499);
    expect(await response.json()).toMatchObject({ error: 'aborted' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(db.prepare('SELECT * FROM voice_usage').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM voice_cancellations').all()).toHaveLength(1);
    await reserveVoice(env.DB, 'gh:1', secondId, 10);
    expect((await request(env, { text: 'Still cancelled.', requestId: firstId })).status).toBe(499);
    expect(db.prepare('SELECT calls, active_id FROM voice_usage').get()).toEqual({
      calls: 1,
      active_id: secondId,
    });
    await releaseVoice(env.DB, 'gh:1', secondId);
  });

  it('isolates cancellation by console account and validates the cancel schema', async () => {
    const { env } = await environment();
    const { fetcher } = upstream();
    expect(
      (await app.request('/v1/voice/speech/cancel', { method: 'POST', body: '{}' }, env)).status,
    ).toBe(401);
    expect(
      (
        await request(
          env,
          { requestId: firstId },
          { aud: 'app-token', path: '/v1/voice/speech/cancel' },
        )
      ).status,
    ).toBe(403);
    for (const body of [{}, { requestId: 'wrong' }, { requestId: firstId, text: 'private' }])
      expect((await request(env, body, { path: '/v1/voice/speech/cancel' })).status).toBe(400);
    expect((await request(env, { text: 'text', requestId: 'wrong' })).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await cancel(env, firstId, 'gh:2')).status).toBe(204);
    expect((await request(env, { text: 'Owner can speak.', requestId: firstId })).status).toBe(200);
  });

  it('stops an active request through durable cancellation and keeps old cancels from affecting a newer lease', async () => {
    const { db, env } = await environment();
    await cancel(env, firstId);
    const socket = new VoiceSocket();
    socket.mode = 'pending';
    upstream(socket);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const response = request(env, { text: 'New narration.', requestId: secondId });
    await vi.waitFor(() =>
      expect(socket.sent.some((entry) => entry.type === 'response.create')).toBe(true),
    );
    await cancel(env, firstId);
    await vi.advanceTimersByTimeAsync(VOICE_LIMITS.cancelPollMs);
    expect(socket.closes).toBe(0);
    expect(db.prepare('SELECT active_id FROM voice_usage').get()).toMatchObject({
      active_id: secondId,
    });
    expect((await cancel(env, secondId)).status).toBe(204);
    await vi.advanceTimersByTimeAsync(VOICE_LIMITS.cancelPollMs);
    expect((await response).status).toBe(499);
    expect(socket.closes).toBe(1);
    expect(socket.sent.some((event) => event.type === 'response.cancel')).toBe(true);
    expect(db.prepare('SELECT active_id FROM voice_usage').get()).toMatchObject({
      active_id: null,
    });
  });

  it('bounds cancellation metadata per user and expires pre-cancel tombstones', async () => {
    const { db, env } = await environment();
    const now = 1_800_000_000_000;
    for (let i = 0; i < 70; i++)
      await recordVoiceCancellation(env.DB, 'gh:1', crypto.randomUUID(), now + i);
    await recordVoiceCancellation(env.DB, 'gh:1', firstId, now + 100);
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM voice_cancellations WHERE user_id = ?').get('gh:1'),
    ).toEqual({ count: VOICE_LIMITS.cancelEntries });
    await expect(reserveVoice(env.DB, 'gh:1', firstId, 10, now + 100)).rejects.toMatchObject({
      code: 'aborted',
    });
    await reserveVoice(env.DB, 'gh:1', firstId, 10, now + 100 + VOICE_LIMITS.cancelTtlMs);
    await releaseVoice(env.DB, 'gh:1', firstId);
    await recordVoiceCancellation(env.DB, 'gh:1', secondId, now + 101 + VOICE_LIMITS.cancelTtlMs);
    expect(db.prepare('SELECT COUNT(*) AS count FROM voice_cancellations').get()).toEqual({
      count: 1,
    });
  });

  it('uses only the current account vault key and returns bounded WAV audio without storing text or audio', async () => {
    const { db, env } = await environment();
    const { socket, fetcher } = upstream();
    const response = await request(env, { text: 'Read this exact sentence.', voice: 'cedar' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/wav');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('RIFF');
    expect(new TextDecoder().decode(bytes.slice(8, 12))).toBe('WAVE');
    expect([...bytes.slice(44)]).toEqual([1, 2, 3, 4]);
    expect(new DataView(bytes.buffer).getUint32(24, true)).toBe(24000);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(`https://api.openai.com/v1/realtime?model=${VOICE_MODEL}`);
    expect(init.headers).toEqual({ Upgrade: 'websocket', Authorization: `Bearer ${VAULT_KEY}` });
    expect(init.redirect).toBe('manual');
    expect(socket.sent[0]!.session).toMatchObject({
      tools: [],
      tool_choice: 'none',
      max_output_tokens: 4096,
      audio: { output: { voice: 'cedar' } },
    });
    const narration = socket.sent.find((entry) => entry.type === 'response.create')!.response;
    expect(narration).toMatchObject({ conversation: 'none', tools: [], tool_choice: 'none' });
    expect(narration.input[0].content[0].text).toBe(
      JSON.stringify({ text_to_read: 'Read this exact sentence.' }),
    );
    expect(narration.instructions).toContain('inert content');
    expect(socket.closes).toBe(1);
    expect(db.prepare('SELECT * FROM voice_usage').all()).toEqual([
      expect.objectContaining({ characters: 25, active_id: null, active_until: 0 }),
    ]);
    expect(JSON.stringify(db.prepare('SELECT * FROM voice_usage').all())).not.toContain(
      'Read this',
    );
  });

  it('refuses anonymous and app-scoped callers before any provider request', async () => {
    const { env } = await environment();
    const { fetcher } = upstream();
    expect(
      (await app.request('/v1/voice/speech', { method: 'POST', body: '{}' }, env)).status,
    ).toBe(401);
    expect((await request(env, {}, { aud: 'malicious-app' })).status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not use another account key or a platform complimentary key', async () => {
    const { env } = await environment();
    env.COMP_KEY_OPENAI = 'fake-platform-key';
    const { fetcher } = upstream();
    const response = await request(env, { text: 'Not funded implicitly.' }, { user: 'gh:2' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'no_key' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    null,
    [],
    {},
    { text: '' },
    { text: ' '.repeat(5) },
    { text: 'a'.repeat(1001) },
    { text: 'text', voice: 'fake' },
    { text: 'text', model: 'expensive' },
    { text: 'text', url: 'https://evil.test' },
    '{not-json',
  ])('rejects invalid input %j before provider access', async (body) => {
    const { env } = await environment();
    const { fetcher } = upstream();
    expect((await request(env, body)).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('bounds request bytes before parsing or starting provider work', async () => {
    const { env } = await environment();
    const { fetcher } = upstream();
    expect(
      (await request(env, JSON.stringify({ text: 'x'.repeat(VOICE_LIMITS.requestBytes) }))).status,
    ).toBe(413);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('atomically limits concurrency and releases the lease on client cancellation', async () => {
    const { env } = await environment();
    const socket = new VoiceSocket();
    socket.mode = 'pending';
    const { fetcher } = upstream(socket);
    const controller = new AbortController();
    const lifetime: Promise<unknown>[] = [];
    const first = request(env, { text: 'First.' }, { signal: controller.signal, lifetime });
    await vi.waitFor(() =>
      expect(socket.sent.some((entry) => entry.type === 'response.create')).toBe(true),
    );
    expect(lifetime).toHaveLength(1);
    let cleanupComplete = false;
    void lifetime[0]!.then(() => {
      cleanupComplete = true;
    });
    await Promise.resolve();
    expect(cleanupComplete).toBe(false);
    const second = await request(env);
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({ error: 'voice_busy' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    controller.abort();
    expect((await first).status).toBe(499);
    expect(socket.sent.some((entry) => entry.type === 'response.cancel')).toBe(true);
    expect(socket.closes).toBe(1);
    await Promise.all(lifetime);
    expect(cleanupComplete).toBe(true);
    const next = upstream();
    expect((await request(env)).status).toBe(200);
    expect(next.fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps an exact daily character/call budget and minute rate across requests', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    const { db, env } = await environment();
    const now = Date.now();
    await reserveVoice(env.DB, 'gh:1', 'initial', 20, now);
    await releaseVoice(env.DB, 'gh:1', 'initial');
    const { fetcher } = upstream();
    db.prepare('UPDATE voice_usage SET minute_calls = ?').run(VOICE_LIMITS.minuteCalls);
    expect((await request(env)).status).toBe(429);
    db.prepare('UPDATE voice_usage SET minute_calls = 0, characters = ?').run(
      VOICE_LIMITS.dailyCharacters,
    );
    const daily = await request(env);
    expect(daily.status).toBe(429);
    expect(Number(daily.headers.get('retry-after'))).toBeGreaterThan(60);
    expect(await daily.json()).toMatchObject({ message: expect.stringContaining('00:00 UTC') });
    db.prepare('UPDATE voice_usage SET characters = 0, calls = ?').run(VOICE_LIMITS.dailyCalls);
    expect((await request(env)).status).toBe(429);
    expect(fetcher).not.toHaveBeenCalled();
    db.prepare("UPDATE voice_usage SET day = '2000-01-01', minute = 0").run();
    expect((await request(env)).status).toBe(200);
  });

  it('does not let a late lease release unlock a newer request', async () => {
    const { db, env } = await environment();
    await reserveVoice(env.DB, 'gh:1', 'old', 10, 1_800_000_000_000);
    await reserveVoice(env.DB, 'gh:1', 'new', 10, 1_800_000_000_000 + VOICE_LIMITS.leaseMs);
    await releaseVoice(env.DB, 'gh:1', 'old');
    expect(db.prepare('SELECT active_id FROM voice_usage').get()).toMatchObject({
      active_id: 'new',
    });
  });

  it('times out stalled generation, closes the socket and releases its lease', async () => {
    const { env } = await environment();
    const socket = new VoiceSocket();
    socket.mode = 'pending';
    upstream(socket);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const response = request(env);
    await vi.waitFor(() =>
      expect(socket.sent.some((entry) => entry.type === 'response.create')).toBe(true),
    );
    await vi.advanceTimersByTimeAsync(VOICE_LIMITS.timeoutMs);
    expect((await response).status).toBe(504);
    expect(socket.closes).toBe(1);
    expect(await env.DB.prepare('SELECT active_id FROM voice_usage').first()).toMatchObject({
      active_id: null,
    });
  });

  it.each([301, 302, 307, 308, 401, 403, 429, 500])(
    'safely handles upstream HTTP %s without leaking its body or the key',
    async (status) => {
      const { env } = await environment();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(`${VAULT_KEY} private upstream detail`, { status })),
      );
      const response = await request(env, { text: 'private reply' });
      const body = await response.text();
      expect(response.status).toBe(status === 401 ? 403 : status === 429 ? 429 : 503);
      expect(body).not.toMatch(/fake-user-openai-key|private upstream detail|private reply/);
      expect(await env.DB.prepare('SELECT active_id FROM voice_usage').first()).toMatchObject({
        active_id: null,
      });
    },
  );

  it('safely handles provider network failure and releases the account lease', async () => {
    const { env } = await environment();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`${VAULT_KEY} private detail`)));
    const response = await request(env, { text: 'private reply' });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'speech_unavailable',
      message: 'The voice provider could not be reached.',
    });
    expect(await env.DB.prepare('SELECT active_id FROM voice_usage').first()).toMatchObject({
      active_id: null,
    });
  });
});

describe('bounded Realtime narration protocol', () => {
  it.each(['reject', 'timeout'] as const)(
    'stops safely on cancellation polling %s without overlapping queries',
    async (mode) => {
      vi.useFakeTimers();
      let finish!: (value: null) => void;
      const first = vi.fn(() =>
        mode === 'reject'
          ? Promise.reject(new Error('private DB detail'))
          : new Promise<null>((resolve) => {
              finish = resolve;
            }),
      );
      const bind = vi.fn(() => ({ first }));
      const db = { prepare: vi.fn(() => ({ bind })) } as unknown as D1Database;
      const controller = new AbortController();
      const aborted = vi.fn((error) => controller.abort(error));
      const watcher = watchVoiceCancellation(db, 'gh:1', 'request', controller.signal, aborted);
      if (mode === 'timeout') {
        await vi.advanceTimersByTimeAsync(VOICE_LIMITS.cancelQueryMs - 1);
        expect(first).toHaveBeenCalledTimes(1);
        expect(aborted).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      await watcher.ready;
      await watcher.done;
      expect(aborted).toHaveBeenCalledWith(expect.objectContaining({ code: 'speech_unavailable' }));
      expect(controller.signal.aborted).toBe(true);
      if (mode === 'timeout') finish(null);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(first).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['empty', 'incomplete', 'mismatched'] as const)(
    'rejects %s audio instead of playing a false success',
    async (mode) => {
      const socket = new VoiceSocket();
      socket.mode = mode;
      upstream(socket);
      await expect(
        generateVoice(VAULT_KEY, { text: 'text', voice: 'marin' }, new AbortController().signal),
      ).rejects.toMatchObject({ code: 'speech_failed' });
      expect(socket.closes).toBe(1);
    },
  );

  it.each([
    'close',
    'error',
    'malformed',
    'out_of_order',
    'oversized_frame',
    'oversized_utf8_frame',
    'oversized_audio',
  ] as const)('closes the provider after %s', async (mode) => {
    const socket = new VoiceSocket();
    socket.mode = 'pending';
    upstream(socket);
    const generated = generateVoice(
      VAULT_KEY,
      { text: 'text', voice: 'marin' },
      new AbortController().signal,
    );
    const failure = expect(generated).rejects.toMatchObject({
      code: expect.stringMatching(/speech_failed|speech_unavailable|speech_too_long/),
    });
    await vi.waitFor(() =>
      expect(socket.sent.some((entry) => entry.type === 'response.create')).toBe(true),
    );
    if (mode === 'close' || mode === 'error') socket.dispatchEvent(new Event(mode));
    else if (mode === 'malformed') socket.dispatchEvent(new MessageEvent('message', { data: '{' }));
    else if (mode === 'out_of_order') socket.emit({ type: 'session.updated' });
    else if (mode === 'oversized_frame')
      socket.dispatchEvent(
        new MessageEvent('message', { data: 'x'.repeat(VOICE_LIMITS.frameBytes + 1) }),
      );
    else if (mode === 'oversized_utf8_frame')
      socket.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ type: 'ignored', text: '字'.repeat(VOICE_LIMITS.frameBytes / 2) }),
        }),
      );
    else {
      const delta = btoa('a'.repeat(100_000));
      for (let i = 0; i <= Math.ceil(VOICE_LIMITS.pcmBytes / 100_000); i++)
        socket.emit({ type: 'response.output_audio.delta', response_id: 'response-one', delta });
    }
    await failure;
    expect(socket.closes).toBe(1);
  });
});

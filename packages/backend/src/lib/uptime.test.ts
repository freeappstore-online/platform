import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { burstCheck, burstSample, checkUrl, TARGETS } from './uptime.js';

describe('checkUrl', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it('returns ok=true for a 200', async () => {
    let t = 1000;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const result = await checkUrl('https://example.com', () => (t += 50));
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.error).toBeNull();
    expect(result.durationMs).toBeGreaterThan(0);
  });

  it('counts 4xx as ok (origin is reachable, just returning 4xx)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 404 }));
    const result = await checkUrl('https://example.com');
    expect(result.ok).toBe(true);
    expect(result.status).toBe(404);
    expect(result.error).toBeNull();
  });

  it('counts 5xx as not ok', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 503 }));
    const result = await checkUrl('https://example.com');
    expect(result.ok).toBe(false);
    expect(result.status).toBe(503);
    expect(result.error).toBe('http 503');
  });

  it.each([200, 404, 503])('releases the unused streaming body for HTTP %s', async (status) => {
    const cancel = vi.fn();
    // A body that never finishes must neither keep streaming nor delay a
    // headers-only probe. This exercises real Response/ReadableStream cleanup.
    const body = new ReadableStream({ cancel });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(body, { status }));

    const result = await checkUrl('https://example.com');

    expect(cancel).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: status < 500, status });
  });

  it('keeps a headers-only response successful if body cancellation rejects', async () => {
    const body = new ReadableStream({
      cancel: () => Promise.reject(new Error('stream already failed')),
    });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(body, { status: 200 }));

    await expect(checkUrl('https://example.com')).resolves.toMatchObject({
      ok: true,
      status: 200,
      error: null,
    });
  });

  it('does not wait for body cancellation to finish', async () => {
    const body = new ReadableStream({ cancel: () => new Promise<void>(() => {}) });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(body, { status: 200 }));
    await expect(checkUrl('https://example.com')).resolves.toMatchObject({
      ok: true,
      status: 200,
    });
  });

  it('supports a response without a body', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await expect(checkUrl('https://example.com')).resolves.toMatchObject({
      ok: true,
      status: 204,
    });
  });

  it('reports network errors with the error message', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
    const result = await checkUrl('https://example.com');
    expect(result.ok).toBe(false);
    expect(result.status).toBeNull();
    expect(result.error).toContain('ENOTFOUND');
  });

  it('reports timeout-shaped errors as a timeout message', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError'));
    const result = await checkUrl('https://example.com');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timeout/);
  });
});

describe('burstSample (#642)', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'run'];

  it('always includes run and rotates a window through the other apps', () => {
    expect(burstSample(ids, 0, 2)).toEqual(['run', 'a', 'b']);
    expect(burstSample(ids, 1, 2)).toEqual(['run', 'c', 'd']);
    expect(burstSample(ids, 2, 2)).toEqual(['run', 'e', 'f']);
    expect(burstSample(ids, 3, 2)).toEqual(['run', 'a', 'b']);
    expect(burstSample(['f', 'e', 'd', 'c', 'b', 'a'], 5, 4)).toEqual(['run', 'c', 'd', 'e', 'f']);
  });

  it('takes every app when there are fewer than the sample, and run alone without a registry', () => {
    expect(burstSample(['b', 'a', 'a'], 7, 4)).toEqual(['run', 'a', 'b']);
    expect(burstSample([], 7)).toEqual(['run']);
  });
});

describe('burstCheck (#642)', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('sends the requests concurrently and passes when all answer', async () => {
    let open = 0;
    let peak = 0;
    globalThis.fetch = vi.fn(async () => {
      open++;
      peak = Math.max(peak, open);
      await new Promise((r) => setTimeout(r, 5));
      open--;
      return new Response('', { status: 200 });
    });
    const result = await burstCheck('https://run.freeappstore.online/', 6);
    expect(globalThis.fetch).toHaveBeenCalledTimes(6);
    expect(peak).toBe(6);
    expect(result).toMatchObject({ ok: true, status: 200, error: null });
  });

  it('fails when any request in the burst returns a 5xx (the 1101 shape)', async () => {
    let n = 0;
    globalThis.fetch = vi.fn(
      async () => new Response('error code: 1101', { status: ++n % 2 === 0 ? 500 : 200 }),
    );
    const result = await burstCheck('https://run.freeappstore.online/', 6);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(500);
    expect(result.error).toBe('3/6 failed: http 500');
  });
});

describe('TARGETS', () => {
  it('lists only live registry apps (a removed app answers 404, which counts as up)', () => {
    const registry = JSON.parse(
      readFileSync(new URL('../../../../sites/storefront/registry.json', import.meta.url), 'utf8'),
    ) as { apps: { id: string }[] };
    const ids = new Set(registry.apps.map((a) => a.id));
    const missing = TARGETS.filter((t) => t.id !== 'freeappstore' && !ids.has(t.id)).map(
      (t) => t.id,
    );
    expect(missing).toEqual([]);
  });
});

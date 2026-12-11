import { type IDBDatabase, IDBFactory } from 'fake-indexeddb';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import { analyticsRoutes, buildLoaderJs } from './analytics.js';

interface BufferedEvent {
  id?: number;
  app: string;
  kind: string;
  path: string;
  t: number;
  props?: Record<string, string>;
}

const event = (n: number): BufferedEvent => ({
  app: 'myapp',
  kind: 'pageview',
  path: `/page-${n}`,
  t: 1_800_000_000_000 + n,
});

async function outbox(events: BufferedEvent[]) {
  const indexedDB = new IDBFactory();
  const db = await new Promise<InstanceType<typeof IDBDatabase>>((resolve, reject) => {
    const request = indexedDB.open('fasA', 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore('outbox', { keyPath: 'id', autoIncrement: true });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const add = (rows: BufferedEvent[]) =>
    new Promise<void>((resolve, reject) => {
      const tx = db.transaction('outbox', 'readwrite');
      for (const row of rows) tx.objectStore('outbox').add(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  const read = () =>
    new Promise<BufferedEvent[]>((resolve, reject) => {
      const request = db.transaction('outbox').objectStore('outbox').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  await add(events);
  return { indexedDB, add, read };
}

function manualTimers() {
  let id = 0;
  const pending = new Map<number, { callback: () => void; delay: number }>();
  return {
    pending,
    setTimeout(callback: () => void, delay: number) {
      pending.set(++id, { callback, delay });
      return id;
    },
    clearTimeout(timer: number) {
      pending.delete(timer);
    },
    runNext() {
      const first = pending.entries().next().value;
      if (!first) throw new Error('no scheduled replay');
      pending.delete(first[0]);
      first[1].callback();
      return first[1].delay;
    },
  };
}

function acknowledge(events: unknown[], retryAfterMs = 0, indices?: number[]) {
  return Response.json({
    acknowledged: indices ?? Array.from({ length: events.length }, (_, i) => i),
    retryAfterMs,
  });
}

function runLoader(
  indexedDB: InstanceType<typeof IDBFactory>,
  fetch: typeof globalThis.fetch,
  timers = manualTimers(),
) {
  const listeners = new Map<string, Array<() => void>>();
  const beacons: Array<{ events?: BufferedEvent[] }> = [];
  const window = {
    addEventListener(name: string, callback: () => void) {
      listeners.set(name, [...(listeners.get(name) ?? []), callback]);
    },
  };
  new Function(
    'window',
    'navigator',
    'indexedDB',
    'location',
    'document',
    'history',
    'fetch',
    'setTimeout',
    'clearTimeout',
    buildLoaderJs(null, 'myapp'),
  )(
    window,
    {
      onLine: true,
      sendBeacon: (_url: string, body: string) => {
        beacons.push(JSON.parse(body));
        return true;
      },
    },
    indexedDB,
    { pathname: '/' },
    { referrer: '' },
    { pushState() {}, replaceState() {} },
    fetch,
    timers.setTimeout,
    timers.clearTimeout,
  );
  return {
    beacons,
    timers,
    online: () => {
      for (const listener of listeners.get('online') ?? []) listener();
    },
  };
}

describe('analytics offline replay delivery (#991)', () => {
  afterEach(() => vi.restoreAllMocks());
  it('delivers a 150-row outbox in server-sized chunks before removing its rows', async () => {
    const stored = Array.from({ length: 150 }, (_, i) => event(i));
    stored[1] = { ...event(1), kind: 'buy', props: { size: 'small' } };
    const box = await outbox(stored);
    const batches: BufferedEvent[][] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const { events, replay } = JSON.parse(String(init?.body));
      expect(replay).toBe(true);
      batches.push(events);
      return acknowledge(events);
    });
    const loader = runLoader(box.indexedDB, fetch);

    await vi.waitFor(async () => expect(await box.read()).toEqual([]));

    expect(batches.map((batch) => batch.length)).toEqual([100, 50]);
    expect(batches.flat()).toEqual(stored);
    expect(loader.beacons).toHaveLength(1); // Only the ordinary online page view.
    expect(loader.beacons.some((body) => body.events)).toBe(false);
    expect(loader.timers.pending.size).toBe(0);
  });

  it.each(['network rejection', 'HTTP failure'])('retains rows after %s', async (failure) => {
    const box = await outbox([event(1), event(2)]);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      if (failure === 'network rejection') throw new Error('offline');
      return new Response(null, { status: 503 });
    });
    const loader = runLoader(box.indexedDB, fetch);

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(await box.read()).toEqual([
      { ...event(1), id: 1 },
      { ...event(2), id: 2 },
    ]);
    // A queued beacon is not a server acknowledgement of these replay rows.
    expect(loader.beacons.some((body) => body.events)).toBe(false);
    fetch.mockImplementation(async (_url, init) =>
      acknowledge(JSON.parse(String(init?.body)).events),
    );
    loader.online();
    await vi.waitFor(async () => expect(await box.read()).toEqual([]));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent drains and preserves a row added while acknowledgement is pending', async () => {
    const box = await outbox(Array.from({ length: 100 }, (_, i) => event(i)));
    let acknowledge!: (response: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>(
      () => new Promise<Response>((resolve) => (acknowledge = resolve)),
    );
    const loader = runLoader(box.indexedDB, fetch);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await box.add([event(101)]);
    loader.online();
    loader.online();
    expect(await box.read()).toHaveLength(101);

    acknowledge(
      Response.json({ acknowledged: Array.from({ length: 100 }, (_, i) => i), retryAfterMs: 0 }),
    );

    await vi.waitFor(async () => expect(await box.read()).toEqual([{ ...event(101), id: 101 }]));
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('deletes only the acknowledged first chunk when the next chunk fails', async () => {
    const box = await outbox(Array.from({ length: 150 }, (_, i) => event(i)));
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(acknowledge(Array(100)))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    runLoader(box.indexedDB, fetch);

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(await box.read()).toEqual(
      Array.from({ length: 50 }, (_, i) => ({ ...event(i + 100), id: i + 101 })),
    );
  });

  it('can replay a large valid batch without the fetch keepalive byte limit', async () => {
    const stored = Array.from({ length: 100 }, (_, i) => ({
      ...event(i),
      props: Object.fromEntries(Array.from({ length: 8 }, (_, j) => [`key-${j}`, '文'.repeat(64)])),
    }));
    const box = await outbox(stored);
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const bytes = new TextEncoder().encode(String(init?.body)).byteLength;
      if ((init as { keepalive?: boolean })?.keepalive && bytes > 65_536)
        throw new TypeError('keepalive body too large');
      expect(bytes).toBeGreaterThan(65_536);
      return acknowledge(JSON.parse(String(init?.body)).events);
    });
    runLoader(box.indexedDB, fetch);

    await vi.waitFor(async () => expect(await box.read()).toEqual([]));
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    { acknowledged: [0, 0], retryAfterMs: 0 },
    { acknowledged: [-1], retryAfterMs: 0 },
    { acknowledged: [2], retryAfterMs: 0 },
    { acknowledged: ['0'], retryAfterMs: 0 },
    { acknowledged: [0], retryAfterMs: -1 },
    { acknowledged: [0], retryAfterMs: 10_001 },
    { acknowledged: 'all', retryAfterMs: 0 },
    null,
  ])('retains rows for invalid acknowledgement %j', async (receipt) => {
    const box = await outbox([event(1), event(2)]);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(receipt));
    const loader = runLoader(box.indexedDB, fetch);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(await box.read()).toHaveLength(2);
    expect(loader.timers.pending.size).toBe(0);
  });

  it.each([200, 204])('retains rows when HTTP %s has no replay receipt', async (status) => {
    const box = await outbox([event(1)]);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status }));
    runLoader(box.indexedDB, fetch);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(await box.read()).toHaveLength(1);
  });

  it('deletes acknowledged indices rather than assuming they form a prefix', async () => {
    const box = await outbox([event(1), event(2), event(3)]);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => acknowledge(Array(3), 0, [1]));
    const loader = runLoader(box.indexedDB, fetch);

    await vi.waitFor(async () =>
      expect(await box.read()).toEqual([
        { ...event(1), id: 1 },
        { ...event(3), id: 3 },
      ]),
    );
    expect(loader.timers.pending.size).toBe(0);
  });

  it.each(['missing dataset', 'binding failure'])('retains replay rows for %s', async (failure) => {
    const box = await outbox([{ ...event(1), app: 'replay-unavailable' }]);
    const ingest = new Hono<{ Bindings: Env }>()
      .route('/v1', analyticsRoutes)
      .onError(() => new Response(null, { status: 500 }));
    const env =
      failure === 'missing dataset'
        ? {}
        : {
            ANALYTICS: {
              writeDataPoint() {
                throw new Error('dataset unavailable');
              },
            },
          };
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
      ingest.request(
        '/v1/analytics/event',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
          body: String(init?.body),
        },
        env as unknown as Env,
      ),
    );
    const loader = runLoader(box.indexedDB, fetch);

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(await box.read()).toHaveLength(1);
    expect(loader.timers.pending.size).toBe(0);
  });

  it('acknowledges terminal malformed entries but writes only valid event data', async () => {
    const points: Array<{ blobs: string[] }> = [];
    const ingest = new Hono<{ Bindings: Env }>().route('/v1', analyticsRoutes);
    const result = await ingest.request(
      '/v1/analytics/event',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
        body: JSON.stringify({
          replay: true,
          events: [
            null,
            7,
            { app: 42 },
            { app: 'replay-invalid', kind: 5 },
            { app: 'replay-invalid' },
          ],
        }),
      },
      {
        ANALYTICS: { writeDataPoint: (point: { blobs: string[] }) => points.push(point) },
      } as unknown as Env,
    );

    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ acknowledged: [0, 1, 2, 3, 4], retryAfterMs: 0 });
    expect(result.headers.get('x-events-accepted')).toBe('1');
    expect(points).toHaveLength(1);
  });

  it('bounds automatic retry attempts while preserving rate-limited rows', async () => {
    const box = await outbox([event(1)]);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => acknowledge([], 10_000));
    const loader = runLoader(box.indexedDB, fetch);
    for (let attempt = 0; attempt < 4; attempt++) {
      await vi.waitFor(() => expect(loader.timers.pending.size).toBe(1));
      expect(loader.timers.runNext()).toBe(10_000);
    }
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(5));
    expect(await box.read()).toHaveLength(1);
    expect(loader.timers.pending.size).toBe(0);
  });

  it('delivers all 150 rows through real ingest across the unchanged 50-event rate windows', async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const stored = Array.from({ length: 150 }, (_, i) => ({
      ...event(i),
      app: 'replay-integration',
    }));
    const box = await outbox(stored);
    const points: Array<{ blobs: string[] }> = [];
    const env = {
      ANALYTICS: { writeDataPoint: (point: { blobs: string[] }) => points.push(point) },
    } as unknown as Env;
    const ingest = new Hono<{ Bindings: Env }>().route('/v1', analyticsRoutes);
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
      ingest.request(
        '/v1/analytics/event',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'Mozilla/5.0',
            'cf-connecting-ip': '192.0.2.91',
          },
          body: String(init?.body),
        },
        env,
      ),
    );
    const loader = runLoader(box.indexedDB, fetch);

    for (const delivered of [50, 100]) {
      await vi.waitFor(async () => {
        expect(points).toHaveLength(delivered);
        expect(await box.read()).toHaveLength(150 - delivered);
        expect(loader.timers.pending.size).toBe(1);
      });
      now += 10_000;
      expect(loader.timers.runNext()).toBe(10_000);
    }
    await vi.waitFor(async () => expect(await box.read()).toEqual([]));

    expect(points).toHaveLength(150);
    expect(points.map((point) => point.blobs[2])).toEqual(stored.map((row) => row.path));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(loader.timers.pending.size).toBe(0);
  });
});

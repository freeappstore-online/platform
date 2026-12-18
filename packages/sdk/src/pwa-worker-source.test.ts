import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { pwaWorkerLifecycleSource } from './pwa-worker-source.js';

it('keeps a legacy SKIP_WAITING request alive until activation is accepted (#1071)', async () => {
  let listener!: (event: unknown) => void;
  let finish!: () => void;
  const accepted = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const skipWaiting = vi.fn(() => accepted);
  runInNewContext(pwaWorkerLifecycleSource, {
    self: {
      skipWaiting,
      addEventListener: (_type: string, handle: typeof listener) => {
        listener = handle;
      },
    },
  });
  const event = {
    data: { type: 'SKIP_WAITING' }, // Existing installed clients use this exact payload.
    waitUntil: vi.fn(),
    stopImmediatePropagation: vi.fn(),
  };
  listener(event);
  expect(skipWaiting).toHaveBeenCalledOnce();
  expect(event.waitUntil).toHaveBeenCalledWith(accepted);
  expect(event.stopImmediatePropagation).toHaveBeenCalledOnce();
  finish();
  await accepted;
});

it('leaves unrelated worker messages untouched and never navigates other windows (#1071)', () => {
  let listener!: (event: unknown) => void;
  const skipWaiting = vi.fn();
  runInNewContext(pwaWorkerLifecycleSource, {
    self: {
      skipWaiting,
      addEventListener: (_type: string, handle: typeof listener) => {
        listener = handle;
      },
    },
  });
  const event = { data: { type: 'OTHER' }, waitUntil: vi.fn(), stopImmediatePropagation: vi.fn() };
  listener(event);
  expect(skipWaiting).not.toHaveBeenCalled();
  expect(event.waitUntil).not.toHaveBeenCalled();
  expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
  expect(pwaWorkerLifecycleSource).not.toMatch(/navigate|caches|unregister|clients/);
});

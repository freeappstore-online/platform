// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import {
  getPwaInstallState,
  getPwaUpdateAvailable,
  mountPwaUpdates,
  offlineAssets,
  requestPwaInstall,
  startPwa,
  subscribePwaInstall,
} from './pwa.js';
import { pwaOptions } from './pwa-config.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});
async function setup({ controller = {} as ServiceWorker | null, reloadOnActivate = false } = {}) {
  const serviceWorker = new EventTarget() as ServiceWorkerContainer;
  Object.defineProperty(serviceWorker, 'controller', { value: controller, writable: true });
  const waiting = Object.assign(new EventTarget(), { postMessage: vi.fn(), state: 'installed' });
  const registration = Object.assign(new EventTarget(), { waiting, installing: null });
  Object.assign(serviceWorker, { register: vi.fn().mockResolvedValue(registration) });
  Object.defineProperty(navigator, 'serviceWorker', { value: serviceWorker, configurable: true });
  const reload = vi.fn();
  const onError = vi.fn();
  const pwa = startPwa({ reload, reloadOnActivate, onError });
  cleanups.push(pwa.dispose);
  const settings = document.createElement('section');
  document.body.append(settings);
  cleanups.push(mountPwaUpdates(settings));
  await pwa.ready;
  return { pwa, serviceWorker, waiting, registration, reload, onError };
}
it('defers activation with dirty forms and active recordings, and checks again before reload', async () => {
  const { pwa, serviceWorker, waiting, reload } = await setup();
  let dirty = true;
  let recording = false;
  pwa.addBusyGuard(() => dirty);
  pwa.addBusyGuard(() => recording);
  expect(pwa.activate()).toBe(false);
  dirty = false;
  recording = true;
  expect(pwa.activate()).toBe(false);
  expect(waiting.postMessage).not.toHaveBeenCalled();
  recording = false;
  expect(pwa.activate()).toBe(true);
  expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
  expect(pwa.reload()).toBe(false);
  Object.defineProperty(serviceWorker, 'controller', { value: {}, writable: true });
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  expect(reload).not.toHaveBeenCalled();
  dirty = true;
  expect(pwa.reload()).toBe(false);
  dirty = false;
  expect(pwa.reload()).toBe(true);
  expect(reload).toHaveBeenCalledOnce();
});
it('offers a reload after an update activated from a page that started uncontrolled (#602)', async () => {
  const { pwa, serviceWorker } = await setup({ controller: null });
  const [action] = document.body.querySelectorAll('button');
  expect(pwa.activate()).toBe(true);
  expect(action?.disabled).toBe(true);
  Object.defineProperty(serviceWorker, 'controller', { value: {}, writable: true });
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  expect(action?.disabled).toBe(false);
  expect(action?.textContent).toBe('Reload app');
  expect(pwa.reload()).toBe(true);
});
it('offers a reload when the worker activates without handing over this page (#605)', async () => {
  const { pwa, waiting } = await setup({ controller: null });
  const [action] = document.body.querySelectorAll('button');
  expect(pwa.activate()).toBe(true);
  waiting.state = 'activated';
  waiting.dispatchEvent(new Event('statechange'));
  expect(action?.disabled).toBe(false);
  expect(action?.textContent).toBe('Reload app');
});
it('lets the user retry when the worker has not activated after 10 seconds (#605)', async () => {
  vi.useFakeTimers();
  try {
    const { pwa, waiting } = await setup();
    const [action] = document.body.querySelectorAll('button');
    expect(pwa.activate()).toBe(true);
    expect(action?.disabled).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(action?.disabled).toBe(false);
    expect(action?.textContent).toBe('Activate update');
    expect(pwa.activate()).toBe(true);
    expect(waiting.postMessage).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});
it('says why a click did nothing while a busy guard is set (#602)', async () => {
  const { pwa, waiting } = await setup();
  let dirty = true;
  pwa.addBusyGuard(() => dirty);
  const [action] = document.body.querySelectorAll('button');
  action?.click();
  expect(waiting.postMessage).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Save or finish what you are doing');
  dirty = false;
  action?.click();
  expect(waiting.postMessage).toHaveBeenCalledOnce();
});
it('does not reload when a legacy autoUpdate worker or another tab activates', async () => {
  const { serviceWorker, reload } = await setup();
  Object.defineProperty(serviceWorker, 'controller', { value: {} });
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  expect(reload).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Reload when your work is saved');
});
it('keeps update checks available in Settings after state changes', async () => {
  const { serviceWorker } = await setup();
  const panel = document.body.querySelector('aside') as HTMLElement;
  expect(panel.hidden).toBe(false);
  expect(panel.querySelector('[aria-label="Check for updates"]')).not.toBeNull();
  expect(panel.textContent).not.toContain('Later');
  Object.defineProperty(serviceWorker, 'controller', { value: {} });
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  expect(panel.hidden).toBe(false);
});
it('checks for a new build when the tab becomes visible and stops after dispose (#580)', async () => {
  const { pwa, serviceWorker } = await setup();
  const registration = await (serviceWorker.register as ReturnType<typeof vi.fn>).mock.results[0]
    ?.value;
  registration.update = vi.fn().mockResolvedValue(undefined);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(registration.update).toHaveBeenCalledOnce();
  pwa.dispose();
  document.dispatchEvent(new Event('visibilitychange'));
  expect(registration.update).toHaveBeenCalledOnce();
});
it('blocks actions when a busy guard throws and cleans up listeners', async () => {
  const { pwa, serviceWorker } = await setup();
  const remove = pwa.addBusyGuard(() => {
    throw new Error('unavailable');
  });
  expect(pwa.activate()).toBe(false);
  remove();
  expect(pwa.activate()).toBe(true);
  pwa.dispose();
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  expect(document.body.querySelectorAll('aside')).toHaveLength(0);
});
it('enforces prompt activation and preserves custom cache/denylist settings', () => {
  const runtimeCaching = [{ handler: 'NetworkOnly', urlPattern: /^\/private/ }];
  const config = pwaOptions({
    registerType: 'autoUpdate',
    workbox: { skipWaiting: true, runtimeCaching, navigateFallbackDenylist: [/^\/oauth/] },
  });
  expect(config.registerType).toBe('prompt');
  expect(config.injectRegister).toBe(false);
  expect(config.workbox.skipWaiting).toBe(false);
  expect(config.workbox.runtimeCaching).toEqual(runtimeCaching);
  expect(config.workbox.navigateFallbackDenylist.some((rule) => rule.test('/api/private'))).toBe(
    true,
  );
  expect(config.workbox.navigateFallbackDenylist.some((rule) => rule.test('/oauth'))).toBe(true);
  expect(config.workbox.globPatterns.join()).not.toMatch(/json|wasm|mp4/);
});
it('reports optional assets ready only when every asset is cached and refuses private responses', async () => {
  const entries = new Map<string, Response>();
  const cache = {
    match: vi.fn(async (url: string) => entries.get(url)),
    put: vi.fn(async (url: string, response: Response) => {
      entries.set(url, response);
    }),
  };
  vi.stubGlobal('caches', { open: async () => cache, delete: async () => entries.clear() });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('asset')));
  const assets = offlineAssets('model-v1', ['/model.bin', '/vocab.txt']);
  expect(await assets.ready()).toBe(false);
  await assets.download();
  expect(await assets.ready()).toBe(true);
  expect(fetch).toHaveBeenCalledWith(expect.any(String), {
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
  });
  entries.delete(new URL('/model.bin', location.href).href);
  expect(await assets.ready()).toBe(false);
  vi.mocked(fetch).mockResolvedValue(
    new Response('secret', { headers: { 'cache-control': 'private' } }),
  );
  await expect(assets.download()).rejects.toThrow('not publicly cacheable');
  expect(() => offlineAssets('bad', ['https://elsewhere.test/model'])).toThrow('same-origin');
  expect(() => offlineAssets('bad', ['/model?token=secret'])).toThrow('queries');
});

it('allows retry after a worker rejects the activation message', async () => {
  const { pwa, waiting } = await setup();
  waiting.postMessage.mockImplementationOnce(() => {
    throw new Error('worker gone');
  });
  expect(pwa.activate()).toBe(false);
  expect(pwa.activate()).toBe(true);
});

it('keeps default installation and offline promotion out of the app footer', async () => {
  await setup();
  vi.mocked(navigator.serviceWorker.register).mockResolvedValue(
    Object.assign(new EventTarget(), {
      waiting: null,
      installing: null,
    }) as unknown as ServiceWorkerRegistration,
  );
  const pwa = startPwa();
  cleanups.push(pwa.dispose);
  const settings = document.createElement('section');
  document.body.append(settings);
  cleanups.push(mountPwaUpdates(settings));
  await pwa.ready;
  const panel = document.querySelector('aside:last-child') as HTMLElement;
  expect(panel.hidden).toBe(false);
  const event = new Event('beforeinstallprompt', { cancelable: true });
  const prompt = vi.fn().mockResolvedValue(undefined);
  Object.assign(event, { prompt });
  const changed = vi.fn();
  const unsubscribe = subscribePwaInstall(changed);
  window.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(getPwaInstallState()).toBe('available');
  expect(panel.hidden).toBe(false);
  expect(document.body.textContent).not.toContain('Install this app');
  expect(await requestPwaInstall()).toBe(true);
  expect(await requestPwaInstall()).toBe(false);
  expect(prompt).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalled();
  expect(getPwaInstallState()).toBe('unavailable');
  unsubscribe();
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  window.dispatchEvent(new Event('offline'));
  expect(panel.hidden).toBe(false); // Shell/custom frames own neutral connectivity feedback.
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
});

it('shows only app-declared offline feature descriptions', async () => {
  await setup();
  vi.mocked(navigator.serviceWorker.register).mockResolvedValue(
    Object.assign(new EventTarget(), {
      waiting: null,
      installing: null,
    }) as unknown as ServiceWorkerRegistration,
  );
  const pwa = startPwa({ offlineFeatures: ['saved notes'] });
  cleanups.push(pwa.dispose);
  const settings = document.createElement('section');
  document.body.append(settings);
  cleanups.push(mountPwaUpdates(settings));
  await pwa.ready;
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  window.dispatchEvent(new Event('offline'));
  const panel = document.querySelector('aside:last-child') as HTMLElement;
  expect(panel.hidden).toBe(false);
  expect(panel.textContent).toContain('Available: saved notes.');
  expect(panel.textContent).not.toContain('Cloud, media');
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
});

it('clears a failed install prompt and notifies its owning controller', async () => {
  await setup();
  const onError = vi.fn();
  const pwa = startPwa({ onError });
  cleanups.push(pwa.dispose);
  const settings = document.createElement('section');
  document.body.append(settings);
  cleanups.push(mountPwaUpdates(settings));
  const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
    prompt: vi.fn().mockRejectedValue(new Error('prompt unavailable')),
  });
  window.dispatchEvent(event);
  expect(await requestPwaInstall()).toBe(false);
  expect(onError).toHaveBeenCalledOnce();
  expect(getPwaInstallState()).toBe('unavailable');
});

it('does not offer installation in an already installed app', async () => {
  await setup();
  const media = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
  try {
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: vi.fn(),
    });
    window.dispatchEvent(event);
    expect(getPwaInstallState()).toBe('unavailable');
    expect(await requestPwaInstall()).toBe(false);
    expect(event.prompt).not.toHaveBeenCalled();
  } finally {
    media.mockRestore();
  }
});

it('drops a disposed controller prompt without clearing a newer install offer', async () => {
  const first = await setup();
  let finish!: () => void;
  window.dispatchEvent(
    Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    }),
  );
  const pending = requestPwaInstall();
  expect(getPwaInstallState()).toBe('prompting');
  first.pwa.dispose();
  expect(getPwaInstallState()).toBe('unavailable');
  const second = await setup();
  window.dispatchEvent(
    Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: vi.fn().mockResolvedValue(undefined),
    }),
  );
  finish();
  await pending;
  expect(getPwaInstallState()).toBe('available');
  window.dispatchEvent(new Event('appinstalled'));
  expect(getPwaInstallState()).toBe('unavailable');
  second.pwa.dispose();
});

it.each(['private', 'no-store', 'vary-cookie', 'vary-authorization', 'vary-*'])(
  'rejects unsafe asset policy %s',
  async (policy) => {
    const put = vi.fn();
    vi.stubGlobal('caches', { open: async () => ({ put }) });
    const headers = policy.startsWith('vary-')
      ? { vary: policy.slice(5) }
      : { 'cache-control': policy };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('secret', { headers })));
    await expect(offlineAssets('unsafe', ['/asset']).download()).rejects.toThrow(
      'not publicly cacheable',
    );
    expect(put).not.toHaveBeenCalled();
  },
);

it('keeps partial downloads unready and propagates quota failures', async () => {
  const entries = new Map();
  const cache = {
    match: async (url: string) => entries.get(url),
    put: vi.fn(async (url: string, response: Response) => {
      entries.set(url, response);
    }),
  };
  vi.stubGlobal('caches', { open: async () => cache });
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(new Response('first'))
      .mockRejectedValueOnce(new Error('offline')),
  );
  const assets = offlineAssets('partial', ['/one', '/two']);
  await expect(assets.download()).rejects.toThrow('offline');
  expect(await assets.ready()).toBe(false);
  vi.mocked(fetch).mockResolvedValue(new Response('retry'));
  cache.put.mockRejectedValueOnce(new Error('quota'));
  await expect(assets.download()).rejects.toThrow('quota');
  expect(await assets.ready()).toBe(false);
});

it('routes unvisited deep links to the shell while excluding API and custom paths', () => {
  const config = pwaOptions({ workbox: { navigateFallbackDenylist: [/^\/oauth/] } });
  const denied = (path: string) =>
    config.workbox!.navigateFallbackDenylist!.some((rule) => rule.test(path));
  expect(config.workbox!.navigateFallback).toBe('/index.html');
  expect(denied('/never-visited/deep-link')).toBe(false);
  for (const path of ['/api', '/api/private', '/v1/account', '/oauth/callback'])
    expect(denied(path)).toBe(true);
  expect(config.workbox!.runtimeCaching).toHaveLength(2);
  for (const rule of config.workbox!.runtimeCaching!) {
    expect((rule.urlPattern as RegExp).test('https://api.freeappstore.online/v1/private')).toBe(
      false,
    );
  }
  expect(() => pwaOptions({ strategies: 'injectManifest' })).toThrow('generateSW');
});

it('can be disabled without DOM, registration or install listeners while preserving controller methods', async () => {
  const register = vi.fn();
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { register } });
  const pwa = startPwa({ enabled: false });
  await pwa.ready;
  expect(register).not.toHaveBeenCalled();
  expect(document.body.querySelectorAll('aside')).toHaveLength(0);
  const event = new Event('beforeinstallprompt', { cancelable: true });
  window.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(pwa.activate()).toBe(false);
  expect(pwa.reload()).toBe(false);
  const guard = vi.fn();
  pwa.addBusyGuard(guard)();
  expect(guard).not.toHaveBeenCalled();
  pwa.dispose();
});

it('surfaces a stalled activation and reports it without clearing user data (#910)', async () => {
  vi.useFakeTimers();
  const { pwa, waiting, onError, reload } = await setup({ reloadOnActivate: true });
  pwa.activate();
  vi.advanceTimersByTime(10_000);
  expect(document.body.textContent).toContain('The update did not start');
  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'PWA update activation timed out.' }),
  );
  waiting.state = 'activated';
  waiting.dispatchEvent(new Event('statechange'));
  expect(reload).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain('The update did not start');
  expect(document.querySelector('button')?.textContent).toBe('Reload app');
  expect(pwa.reload()).toBe(true);
});

it('shows send failures and allows an explicitly accepted retry (#910)', async () => {
  const { pwa, waiting, onError } = await setup();
  waiting.postMessage.mockImplementationOnce(() => {
    throw new Error('worker gone');
  });
  expect(pwa.activate()).toBe(false);
  expect(document.body.textContent).toContain('The update could not start');
  expect(onError).toHaveBeenCalledOnce();
  expect(pwa.activate()).toBe(true);
});

it('opts into one reload after accepted activation, deduplicating both browser signals', async () => {
  const { pwa, waiting, serviceWorker, reload } = await setup({ reloadOnActivate: true });
  expect(pwa.activate()).toBe(true);
  expect(reload).not.toHaveBeenCalled();
  waiting.state = 'activated';
  waiting.dispatchEvent(new Event('statechange'));
  Object.defineProperty(serviceWorker, 'controller', { value: {} });
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  expect(reload).toHaveBeenCalledOnce();
});

it('rechecks busy guards before an opted-in reload and never reloads later automatically', async () => {
  const { pwa, waiting, reload } = await setup({ reloadOnActivate: true });
  let busy = false;
  pwa.addBusyGuard(() => busy);
  pwa.activate();
  busy = true;
  waiting.state = 'activated';
  waiting.dispatchEvent(new Event('statechange'));
  expect(reload).not.toHaveBeenCalled();
  busy = false;
  expect(reload).not.toHaveBeenCalled();
  expect(pwa.reload()).toBe(true);
});

it('does not opt an unrelated tab activation into automatic reload', async () => {
  const { serviceWorker, reload } = await setup({ reloadOnActivate: true });
  Object.defineProperty(serviceWorker, 'controller', { value: {} });
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  expect(reload).not.toHaveBeenCalled();
});

it('keeps update actions in Settings and exposes availability without a functional-screen banner', async () => {
  const { pwa } = await setup();
  expect(getPwaUpdateAvailable()).toBe(true);
  const settings = document.body.querySelector('section')!;
  expect(settings.querySelector('aside')).not.toBeNull();
  settings.remove();
  expect(document.body.querySelector('aside')).toBeNull();
  expect(getPwaUpdateAvailable()).toBe(true);
  pwa.dispose();
  expect(getPwaUpdateAvailable()).toBe(false);
});

it('keeps the Settings update row themed and offers one visible action (#1069)', async () => {
  await setup();
  const panel = document.querySelector('aside')!;
  expect(panel.querySelector('h2')?.textContent).toBe('App updates');
  expect(panel.style.margin).toBe('0px');
  expect(panel.style.background).toContain('--panel');
  expect(
    [...panel.querySelectorAll('button')]
      .filter((button) => !button.hidden)
      .map((button) => button.textContent),
  ).toEqual(['Activate update']);
});

it('recognizes a worker that already activated without waiting for another event (#1071)', async () => {
  vi.useFakeTimers();
  const { pwa, waiting, reload, onError } = await setup({ reloadOnActivate: true });
  waiting.state = 'activated';
  expect(pwa.activate()).toBe(true);
  expect(reload).toHaveBeenCalledOnce();
  expect(waiting.postMessage).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10_000);
  expect(onError).not.toHaveBeenCalled();
});

it('reconciles lost activation events before timing out (#1071)', async () => {
  vi.useFakeTimers();
  const { pwa, waiting, reload, onError } = await setup({ reloadOnActivate: true });
  pwa.activate();
  waiting.state = 'activated'; // WebKit/page suspension: no statechange/controllerchange delivered.
  vi.advanceTimersByTime(10_000);
  expect(reload).toHaveBeenCalledOnce();
  expect(onError).not.toHaveBeenCalled();
});

it('retries a dropped wake-up and does not abort on an installed-state notification (#1071)', async () => {
  vi.useFakeTimers();
  const { pwa, waiting, reload } = await setup({ reloadOnActivate: true });
  pwa.activate();
  waiting.dispatchEvent(new Event('statechange'));
  expect(document.querySelector('button')?.disabled).toBe(true);
  waiting.postMessage.mockImplementation(() => {
    waiting.state = 'activated';
  });
  vi.advanceTimersByTime(2_000);
  expect(waiting.postMessage).toHaveBeenCalledTimes(2);
  expect(reload).toHaveBeenCalledOnce();
});

it('ignores obsolete worker signals after following a replacement (#1071)', async () => {
  vi.useFakeTimers();
  const { pwa, registration, waiting, reload } = await setup({ reloadOnActivate: true });
  pwa.activate();
  const replacement = Object.assign(new EventTarget(), {
    state: 'installed',
    postMessage: vi.fn(),
  });
  registration.waiting = replacement;
  waiting.state = 'redundant';
  waiting.dispatchEvent(new Event('statechange'));
  expect(replacement.postMessage).toHaveBeenCalledOnce();
  waiting.dispatchEvent(new Event('statechange'));
  expect(document.querySelector('button')?.disabled).toBe(true);
  replacement.state = 'activated';
  replacement.dispatchEvent(new Event('statechange'));
  expect(reload).toHaveBeenCalledOnce();
});

it('does not treat loss of the old controller as activation (#1071)', async () => {
  const { pwa, serviceWorker, reload } = await setup({ reloadOnActivate: true });
  pwa.activate();
  Object.defineProperty(serviceWorker, 'controller', { value: null });
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  expect(reload).not.toHaveBeenCalled();
});

it('never retries an activation message while new work is busy (#1071)', async () => {
  vi.useFakeTimers();
  const { pwa, waiting, reload } = await setup({ reloadOnActivate: true });
  let busy = false;
  pwa.addBusyGuard(() => busy);
  pwa.activate();
  busy = true;
  vi.advanceTimersByTime(4_000);
  expect(waiting.postMessage).toHaveBeenCalledOnce();
  waiting.state = 'activated';
  vi.advanceTimersByTime(500);
  expect(reload).not.toHaveBeenCalled();
  busy = false;
  vi.advanceTimersByTime(10_000);
  expect(reload).not.toHaveBeenCalled();
});

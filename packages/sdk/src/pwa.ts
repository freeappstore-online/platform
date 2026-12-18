/** Updates require an explicit action; apps may opt into a guarded reload after activation. */
export interface PwaOptions {
  /** Disable initialization in development or other non-PWA contexts. Defaults to true. */
  enabled?: boolean;
  swUrl?: string;
  /** Reload only after this tab accepts an update and its busy guards permit it. */
  reloadOnActivate?: boolean;
  /** Describe only features which actually work without a server. */
  offlineFeatures?: string[];
  /** Called at the moment of each action. Throwing also blocks the action. */
  isBusy?: () => boolean;
  onError?: (error: unknown) => void;
  reload?: () => void;
}

interface InstallPrompt extends Event {
  prompt(): Promise<unknown>;
}

type InstallState = 'unavailable' | 'available' | 'prompting';
let installOffer:
  | { event: InstallPrompt; owner: symbol; onError?: PwaOptions['onError'] }
  | undefined;
let installState: InstallState = 'unavailable';
let activeInstall: { owner: symbol; operation: symbol } | undefined;
const installListeners = new Set<() => void>();
function notifyInstall(state: InstallState) {
  installState = state;
  for (const listener of installListeners) listener();
}

/** Shared installation state; Profile and custom frames use the existing controller. */
export function getPwaInstallState(): InstallState {
  return installState;
}
export function subscribePwaInstall(listener: () => void): () => void {
  installListeners.add(listener);
  return () => {
    installListeners.delete(listener);
  };
}

/** True means the browser prompt opened, not that the user installed the app. */
export async function requestPwaInstall(): Promise<boolean> {
  const offer = installOffer;
  if (!offer || installState !== 'available') return false;
  installOffer = undefined;
  const operation = Symbol('install prompt');
  activeInstall = { owner: offer.owner, operation };
  notifyInstall('prompting');
  try {
    await offer.event.prompt();
    return true;
  } catch (error) {
    offer.onError?.(error);
    return false;
  } finally {
    if (activeInstall?.operation === operation) {
      activeInstall = undefined;
      notifyInstall('unavailable');
    }
  }
}

const updateListeners = new Set<() => void>();
let updateAvailable = false;
let updatePanel: HTMLElement | undefined;
const updateMounts = new Set<HTMLElement>();
export const getPwaUpdateAvailable = () => updateAvailable;
export function subscribePwaUpdates(listener: () => void) {
  updateListeners.add(listener);
  return () => {
    updateListeners.delete(listener);
  };
}
/** Mount only inside Settings/Profile; the controller never adds functional-screen UI. */
export function mountPwaUpdates(target: HTMLElement) {
  updateMounts.add(target);
  if (updatePanel) target.replaceChildren(updatePanel);
  else target.textContent = 'Updates are unavailable in this environment.';
  return () => {
    updateMounts.delete(target);
    if (updatePanel?.parentElement === target) {
      updatePanel.remove();
      const remaining = [...updateMounts].at(-1);
      if (remaining) remaining.append(updatePanel);
    }
  };
}
function notifyUpdates(available: boolean) {
  updateAvailable = available;
  for (const listener of updateListeners) listener();
}

export function startPwa(options: PwaOptions = {}) {
  if (options.enabled === false)
    return {
      ready: Promise.resolve(),
      activate: () => false,
      reload: () => false,
      addBusyGuard: (_guard: () => boolean) => () => {},
      dispose() {},
    };
  const guards = new Set<() => boolean>();
  if (options.isBusy) guards.add(options.isBusy);
  let registration: ServiceWorkerRegistration | undefined;
  let disposed = false;
  let activated = false;
  let activating = false;
  let reloadRequested = false;
  let activationError = '';
  const installOwner = Symbol('PWA controller');
  let controller = navigator.serviceWorker?.controller;
  const panel = document.createElement('aside');
  panel.setAttribute('aria-label', 'App installation and updates');
  // Mounted in Settings only; use the app's semantic theme and wrap on narrow screens.
  panel.style.cssText =
    'display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin:0;box-sizing:border-box;padding:12px;border:1px solid var(--line,ButtonBorder);border-radius:12px;background:var(--panel,Canvas);color:var(--ink,CanvasText);overflow-wrap:anywhere;font:inherit';
  const copy = document.createElement('div');
  copy.style.cssText = 'flex:1 1 7rem;min-width:0';
  const title = document.createElement('h2');
  title.textContent = 'App updates';
  title.style.cssText = 'margin:0;font-size:0.875rem;line-height:1.4;font-weight:600';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.style.cssText =
    'margin:3px 0 0;font-size:0.8125rem;line-height:1.4;color:var(--muted,GrayText)';
  copy.append(title, status);
  const action = document.createElement('button');
  action.type = 'button';
  action.style.cssText =
    'font:inherit;font-size:0.8125rem;font-weight:600;min-height:44px;max-width:100%;padding:8px 12px;border:1px solid var(--line,ButtonBorder);border-radius:8px;background:var(--paper,Canvas);color:var(--accent,LinkText);white-space:normal;cursor:pointer';
  panel.append(copy, action);
  updatePanel?.remove();
  updatePanel = panel;
  const mount = [...updateMounts].at(-1);
  if (mount) mount.replaceChildren(panel);
  const check = document.createElement('button');
  check.type = 'button';
  check.textContent = '↻';
  check.setAttribute('aria-label', 'Check for updates');
  check.title = 'Check for updates';
  check.style.cssText = `${action.style.cssText};width:44px;flex:0 0 44px;padding:8px;font-size:22px;line-height:1`;
  check.onclick = async () => {
    check.disabled = true;
    activationError = '';
    check.textContent = '…';
    check.setAttribute('aria-busy', 'true');
    try {
      await registration?.update();
    } catch (error) {
      activationError = 'Could not check for updates. Try again online.';
      options.onError?.(error);
    } finally {
      check.disabled = false;
      check.textContent = '↻';
      check.removeAttribute('aria-busy');
      render();
    }
  };
  panel.append(check);
  /** The last click was refused by a busy guard. */
  let blocked = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const busy = () => {
    try {
      return [...guards].some((guard) => guard());
    } catch {
      return true;
    }
  };
  function render() {
    if (disposed) return;
    const waiting = Boolean(registration?.waiting);
    panel.hidden = false;
    check.disabled = !registration || activating;
    check.hidden = waiting || activated;
    if (updatePanel === panel) notifyUpdates(waiting || activated || Boolean(activationError));
    status.textContent = !navigator.serviceWorker
      ? 'Updates are unavailable in this browser.'
      : !registration && !activationError
        ? 'Checking for updates…'
        : blocked
          ? 'Save or finish what you are doing, then try again.'
          : activationError
            ? activationError
            : activated
              ? 'Update activated. Reload when your work is saved.'
              : waiting
                ? 'Update ready. Finish your work before updating.'
                : navigator.onLine
                  ? 'Up to date.'
                  : options.offlineFeatures?.length
                    ? `Offline. Available: ${options.offlineFeatures.join(', ')}.`
                    : '';
    action.hidden = !waiting && !activated;
    action.textContent = activated
      ? 'Reload app'
      : activating
        ? 'Activating update…'
        : 'Activate update';
    action.disabled = activating;
  }
  let requestedWorker: ServiceWorker | undefined;
  let activationStarted = 0;
  let activationRetries = 0;
  const activationWorkers = new Set<ServiceWorker>();
  function observeActivation(worker: ServiceWorker) {
    if (activationWorkers.has(worker)) return;
    activationWorkers.add(worker);
    worker.addEventListener('statechange', reconcileActivation);
  }
  function activationFailed(message: string, error: unknown) {
    activating = false;
    reloadRequested = false;
    clearTimeout(retryTimer);
    activationError = message;
    options.onError?.(error);
    render();
  }
  function reconcileActivation() {
    if (disposed || !requestedWorker) return;
    // A resumed/frozen page can miss both lifecycle events. Read the actual
    // state before reporting a timeout or sending another activation message.
    if (requestedWorker.state === 'activated') {
      activated = true;
      activating = false;
      activationError = '';
      clearTimeout(retryTimer);
      changedState();
      finishActivation();
    } else if (activating && requestedWorker.state === 'redundant') {
      const replacement = registration?.waiting;
      if (replacement && replacement !== requestedWorker && replacement.state !== 'redundant') {
        requestedWorker = replacement;
        observeActivation(replacement);
        sendActivation();
        reconcileActivation();
      } else {
        activationFailed(
          'This update was replaced. Check for updates and try again.',
          new Error('PWA update worker became redundant.'),
        );
        registration?.update().catch(() => {});
      }
    }
  }
  function sendActivation() {
    // A replacement/retry must respect work started since the original click.
    if (busy()) return;
    try {
      requestedWorker?.postMessage({ type: 'SKIP_WAITING' });
    } catch (error) {
      activationFailed('The update could not start. Try again.', error);
    }
  }
  function pollActivation() {
    reconcileActivation();
    if (!activating) return;
    const elapsed = Date.now() - activationStarted;
    if (elapsed >= 10_000) {
      activationFailed(
        'The update did not start. Try again.',
        new Error('PWA update activation timed out.'),
      );
      return;
    }
    // A suspended waiting worker may drop the first wake-up. Retry the same
    // idempotent request, never an unregister/cache reset or a forced navigation.
    if (elapsed >= 2_000 * (activationRetries + 1) && activationRetries < 2) {
      activationRetries++;
      sendActivation();
      reconcileActivation();
    }
    if (activating) retryTimer = setTimeout(pollActivation, 500);
  }
  function activate() {
    if (disposed || activating || busy()) return false;
    const worker = registration?.waiting;
    if (!worker || worker.state === 'redundant') {
      // Another window may already have activated the update while this page
      // was suspended. Acknowledge only a genuinely newer active controller.
      const active = registration?.active;
      if (active?.state !== 'activated' || !controller || active === controller) return false;
      requestedWorker = active;
    } else requestedWorker = worker;
    activating = true;
    reloadRequested = Boolean(options.reloadOnActivate);
    activationError = '';
    activationStarted = Date.now();
    activationRetries = 0;
    observeActivation(requestedWorker);
    reconcileActivation();
    if (activating) {
      sendActivation();
      reconcileActivation();
    }
    if (activating) retryTimer = setTimeout(pollActivation, 500);
    render();
    return !activationError;
  }
  function finishActivation() {
    if (!activated || !reloadRequested) return;
    reloadRequested = false;
    activationError = '';
    clearTimeout(retryTimer);
    // Another tab, a failed attempt or a later-unblocked guard must never trigger a surprise reload.
    reload();
  }
  function reload() {
    if (disposed || !activated || busy()) return false;
    (options.reload ?? (() => window.location.reload()))();
    return true;
  }
  action.onclick = () => {
    blocked = busy();
    if (blocked) render();
    else if (activated) reload();
    else activate();
  };
  const changedState = () => {
    blocked = false;
    render();
  };
  const changed = () => {
    // Also handles an old autoUpdate worker taking control. Never reload here.
    const next = navigator.serviceWorker.controller;
    // A hard-reloaded page starts with no controller; the update it asked for
    // still counts, or `activating` would disable the button for good (#602).
    if (next && (activating || (controller && next !== controller))) {
      activated = true;
      activating = false;
      activationError = '';
    }
    controller = next;
    changedState();
    finishActivation();
  };
  const watched = new Set<ServiceWorker>();
  const watch = () => {
    const worker = registration?.installing;
    if (worker && !watched.has(worker)) {
      watched.add(worker);
      worker.addEventListener('statechange', changedState);
    }
    render();
  };
  // A long-lived tab or installed app otherwise only looks for a new build on
  // navigation, so it can run an old one for days (#580).
  const checkForUpdate = () => {
    if (document.visibilityState !== 'visible') return;
    reconcileActivation();
    registration?.update().catch(() => {});
  };
  document.addEventListener('visibilitychange', checkForUpdate);
  const updateTimer = setInterval(checkForUpdate, 60 * 60 * 1000);
  window.addEventListener('online', changedState);
  window.addEventListener('offline', changedState);
  const beforeInstall = (event: Event) => {
    if (
      window.matchMedia?.('(display-mode: standalone)').matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone ||
      installState === 'prompting'
    )
      return;
    event.preventDefault();
    installOffer = { event: event as InstallPrompt, owner: installOwner, onError: options.onError };
    notifyInstall('available');
  };
  const installed = () => {
    installOffer = undefined;
    activeInstall = undefined;
    notifyInstall('unavailable');
  };
  window.addEventListener('beforeinstallprompt', beforeInstall);
  window.addEventListener('appinstalled', installed);
  navigator.serviceWorker?.addEventListener('controllerchange', changed);
  const ready = navigator.serviceWorker
    ? navigator.serviceWorker
        .register(options.swUrl ?? '/sw.js', { updateViaCache: 'none' })
        .then((value) => {
          if (disposed) return;
          registration = value;
          registration.addEventListener('updatefound', watch);
          watch();
        })
        .catch((error: unknown) => {
          activationError = 'Could not set up app updates. Reopen the app online to try again.';
          options.onError?.(error);
          render();
        })
    : Promise.resolve();
  render();
  return {
    ready,
    activate,
    reload,
    /** Register dirty forms, active recorders, transfers or other work. */
    addBusyGuard(guard: () => boolean) {
      guards.add(guard);
      return () => {
        guards.delete(guard);
      };
    },
    dispose() {
      disposed = true;
      if (installOffer?.owner === installOwner || activeInstall?.owner === installOwner) {
        if (installOffer?.owner === installOwner) installOffer = undefined;
        if (activeInstall?.owner === installOwner) activeInstall = undefined;
        notifyInstall('unavailable');
      }
      panel.remove();
      if (updatePanel === panel) {
        updatePanel = undefined;
        notifyUpdates(false);
      }
      document.removeEventListener('visibilitychange', checkForUpdate);
      clearInterval(updateTimer);
      clearTimeout(retryTimer);
      window.removeEventListener('online', changedState);
      window.removeEventListener('offline', changedState);
      window.removeEventListener('beforeinstallprompt', beforeInstall);
      window.removeEventListener('appinstalled', installed);
      navigator.serviceWorker?.removeEventListener('controllerchange', changed);
      registration?.removeEventListener('updatefound', watch);
      for (const worker of watched) worker.removeEventListener('statechange', changedState);
      for (const worker of activationWorkers)
        worker.removeEventListener('statechange', reconcileActivation);
    },
  };
}

/** Optional public assets only. Readiness is checked against actual cached bytes. */
export function offlineAssets(id: string, paths: string[]) {
  const name = `fas-offline-${encodeURIComponent(id)}`;
  const urls = paths.map((path) => {
    const url = new URL(path, location.href);
    if (url.origin !== location.origin || url.username || url.password || url.search || url.hash)
      throw new Error(
        'Offline assets must be public same-origin URLs without credentials or queries.',
      );
    return url.href;
  });
  if (!urls.length) throw new Error('Declare at least one offline asset.');
  return {
    async ready() {
      const cache = await caches.open(name);
      return (await Promise.all(urls.map((url) => cache.match(url)))).every(Boolean);
    },
    async download() {
      const cache = await caches.open(name);
      for (const url of urls) {
        const response = await fetch(url, {
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
        });
        if (
          !response.ok ||
          response.type === 'opaque' ||
          /private|no-store/i.test(response.headers.get('cache-control') ?? '') ||
          /cookie|authorization|\*/i.test(response.headers.get('vary') ?? '')
        )
          throw new Error(`Asset is not publicly cacheable: ${url}`);
        await cache.put(url, response);
      }
    },
    async read(path: string) {
      const url = new URL(path, location.href).href;
      if (!urls.includes(url)) throw new Error('Undeclared offline asset.');
      return (await caches.open(name)).match(url);
    },
    remove: () => caches.delete(name),
  };
}

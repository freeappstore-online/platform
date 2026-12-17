import { useEffect, useState } from 'react';
import type { LocalTaskAction, LocalTaskConfig, LocalTaskState } from '../main/local-tasks.js';
import type { RegistryApp } from './desktop.js';

const button =
  'rounded-control border border-line bg-panel px-3 py-2 font-semibold cursor-pointer disabled:opacity-50';
const input = 'mt-1 w-full rounded-control border border-line bg-paper p-2 text-ink';
const taskActions: { action: LocalTaskAction; label: string; statuses: string[] }[] = [
  { action: 'pause', label: 'Pause', statuses: ['queued', 'running'] },
  { action: 'resume', label: 'Resume', statuses: ['paused'] },
  { action: 'cancel', label: 'Cancel', statuses: ['queued', 'running', 'paused'] },
  { action: 'retry', label: 'Retry', statuses: ['failed', 'cancelled'] },
  {
    action: 'remove',
    label: 'Delete task and result',
    statuses: ['completed', 'failed', 'cancelled'],
  },
];

export function LocalTasks() {
  const [state, setState] = useState<LocalTaskState | null>(null);
  const [config, setConfig] = useState<LocalTaskConfig | null>(null);
  const [apps, setApps] = useState<RegistryApp[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const next = await window.fasDesktop.localTasks.state();
        if (active) {
          setState(next);
          setConfig((current) => current ?? next.config);
        }
      } catch (err) {
        if (active) setError(String(err));
      } finally {
        pending = false;
      }
    };
    void refresh();
    void window.fasDesktop.registry().then(
      ({ apps }) => active && setApps(apps),
      () => {},
    );
    const timer = setInterval(() => void refresh(), 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  const run = async (operation: () => Promise<LocalTaskState>) => {
    setBusy(true);
    setError('');
    try {
      setState(await operation());
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  if (!state || !config) return <p role="status">{error || 'Loading local AI settings…'}</p>;
  const known = new Map(apps.map((app) => [app.id, app.name]));
  for (const id of config.apps) if (!known.has(id)) known.set(id, id);
  const action = (appId: string, id: string, value: LocalTaskAction) =>
    void run(() => window.fasDesktop.localTasks.action(appId, id, value));
  return (
    <div className="space-y-6">
      <h1 className="m-0 text-3xl font-extrabold">Local AI</h1>
      <p className="max-w-2xl text-muted">
        Let approved apps queue translations on this computer. Install and start a local model
        server, then enter a model you have already downloaded. Tasks and results stay here. Keep
        FreeAppStore Desktop and the model server running. Work waits while this computer sleeps;
        saved progress survives restarts.
      </p>
      <form
        className="rounded-card border border-line bg-panel p-5 space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void run(() => window.fasDesktop.localTasks.configure(config));
        }}
      >
        <h2 className="m-0 text-xl font-bold">Model connection</h2>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(event) => setConfig({ ...config, enabled: event.target.checked })}
          />
          Process queued tasks
        </label>
        <p className="text-sm text-muted">
          Turn this off and save to pause processing. One sentence runs at a time. Resource use also
          depends on your model server settings.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <label>
            Provider
            <select
              className={input}
              value={config.provider}
              onChange={(event) => {
                const provider = event.target.value as LocalTaskConfig['provider'];
                setConfig({
                  ...config,
                  provider,
                  endpoint:
                    provider === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:8080',
                });
              }}
            >
              <option value="ollama">Ollama</option>
              <option value="openai">llama.cpp / OpenAI compatible</option>
            </select>
          </label>
          <label>
            Local server URL
            <input
              className={input}
              required
              type="url"
              value={config.endpoint}
              onChange={(event) => setConfig({ ...config, endpoint: event.target.value })}
            />
          </label>
          <label>
            Installed model name
            <input
              className={input}
              required={config.enabled}
              value={config.model}
              onChange={(event) => setConfig({ ...config, model: event.target.value })}
            />
          </label>
        </div>
        <fieldset className="rounded-control border border-line p-3">
          <legend className="px-1 font-semibold">Apps allowed to use this model</legend>
          <p className="mt-0 text-sm text-muted">
            Open an approved app in a FreeAppStore desktop window.
          </p>
          <div className="grid max-h-60 gap-2 overflow-y-auto sm:grid-cols-2">
            {[...known]
              .sort((a, b) => a[1].localeCompare(b[1]))
              .map(([id, name]) => (
                <label key={id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={config.apps.includes(id)}
                    onChange={(event) =>
                      setConfig({
                        ...config,
                        apps: event.target.checked
                          ? [...config.apps, id]
                          : config.apps.filter((app) => app !== id),
                      })
                    }
                  />
                  {name}
                </label>
              ))}
          </div>
        </fieldset>
        <button className={button} type="submit" disabled={busy}>
          Save connection
        </button>
        <span className="ml-3 text-sm text-muted" role="status">
          {state.config.enabled ? 'Processing enabled' : 'Processing paused'}
        </span>
      </form>
      {error && <p role="alert">{error}</p>}
      {state.error && <p role="alert">{state.error}</p>}
      <section aria-label="Local task queue" className="space-y-3">
        <h2 className="text-xl font-bold">Tasks on this computer</h2>
        {state.tasks.length === 0 && <p className="text-muted">No tasks yet.</p>}
        {state.tasks.map((task) => (
          <article
            key={`${task.appId}:${task.id}`}
            className="rounded-card border border-line bg-panel p-4"
          >
            <h3 className="m-0 font-bold">{known.get(task.appId) ?? task.appId}</h3>
            <p className="text-sm" role="status">
              {task.sourceLanguage} → {task.targetLanguage} · {task.status} · {task.result.length}/
              {task.sentences.length} sentences
            </p>
            {task.error && <p role="alert">{task.error}</p>}
            <div className="flex flex-wrap gap-2">
              {taskActions
                .filter(({ statuses }) => statuses.includes(task.status))
                .map(({ action: value, label }) => (
                  <button
                    key={value}
                    type="button"
                    className={button}
                    disabled={busy}
                    onClick={() => action(task.appId, task.id, value)}
                  >
                    {label}
                  </button>
                ))}
            </div>
          </article>
        ))}
      </section>
    </div>
  );
}

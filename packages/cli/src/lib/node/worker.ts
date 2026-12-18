import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const CLI_VERSION = JSON.parse(
  readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
).version as string;

import { cpus, freemem, loadavg, platform } from 'node:os';
import { join } from 'node:path';
import { Generation } from '@freeappstore/sdk';
import { lockWorker } from '../local-ai-worker.js';
import {
  activityHold,
  effectivePolicy,
  loadState,
  NodeApi,
  type NodePolicy,
  saveState,
} from './client.js';
import { kokoroProblem } from './kokoro.js';
import { modelInstalled } from './model.js';
import { checkRuntime, createNodeRunner } from './runtime.js';
import { packageById } from './voices.js';
export interface RunNodeOptions {
  dir: string;
  apps: string[];
  models: string[];
  mode: 'idle' | 'low';
  activityFile?: string;
  once?: boolean;
  signal: AbortSignal;
}
export async function runNode(options: RunNodeOptions): Promise<void> {
  if (!options.apps.length || options.apps.some((app) => !/^[a-z0-9][a-z0-9-]{0,62}$/.test(app)))
    throw new Error('Provide at least one valid --app allowlist entry.');
  if (!['idle', 'low'].includes(options.mode)) throw new Error('Mode must be idle or low.');
  if (options.mode === 'idle' && !options.activityFile)
    throw new Error('Idle mode requires --activity-file from a local activity monitor.');
  const packages = options.models.map(packageById);
  if (!packages.length) throw new Error('Select an installed model.');
  for (const pkg of packages)
    if (!modelInstalled(join(options.dir, 'models', pkg.dir)))
      throw new Error(`Install ${pkg.id} first: fas node install --model ${pkg.id}`);
  checkRuntime();
  const state = await loadState(options.dir);
  const unlock = lockWorker(join(options.dir, 'worker'));
  const api = new NodeApi(state);
  const local: NodePolicy = { paused: false, apps: [...new Set(options.apps)], mode: options.mode };
  let desired = local;
  let status = 'idle';
  let reason = 'none';
  let current: { appId: string; jobId: string; completed: number; total: number } | null = null;
  let active: AbortController | undefined;
  let lastHeartbeat = 0;
  let fatal = false;
  const stop = () => active?.abort();
  options.signal.addEventListener('abort', stop);
  async function hold(): Promise<string | null> {
    if (desired.paused) return 'remote_pause';
    if (desired.mode === 'idle' && !options.activityFile) return 'coder_busy';
    if (freemem() < 1_000_000_000) return 'load';
    if (options.activityFile) {
      try {
        const held = activityHold(JSON.parse(await readFile(options.activityFile, 'utf8')));
        if (held) return held;
      } catch {
        return 'coder_busy';
      }
    }
    if (desired.mode === 'idle' && loadavg()[0]! > cpus().length * 0.6) return 'load';
    return null;
  }
  async function heartbeat() {
    try {
      const response = await api.request('/native/generation-node/heartbeat', {
        version: CLI_VERSION,
        platform: platform(),
        capabilities: packages.map((p) => p.id),
        status,
        reason,
        current,
        completed: state.completed,
        failed: state.failed,
        effectivePolicy: {
          paused: status === 'paused' || desired.paused,
          mode: desired.mode,
          apps: desired.apps,
        },
      });
      const previousMode = desired.mode;
      desired = effectivePolicy(local, response.policy as NodePolicy);
      if (previousMode !== desired.mode) active?.abort();
      lastHeartbeat = Date.now();
      if (desired.mode === 'idle' && !options.activityFile) active?.abort();
      if (desired.paused || (current && !desired.apps.includes(current.appId))) active?.abort();
    } catch (error) {
      reason = 'network';
      status = 'paused';
      active?.abort();
      // Fail closed: no fresh policy or revoked credentials means no generation.
      fatal = true;
      throw error;
    }
  }
  let polling = false;
  const timer = setInterval(() => {
    if (polling) return;
    polling = true;
    void (async () => {
      const held = await hold();
      if (held) {
        reason = held;
        active?.abort();
      }
      if (Date.now() - lastHeartbeat >= 30000) await heartbeat();
    })()
      .catch(() => {})
      .finally(() => {
        polling = false;
      });
  }, 2000);
  try {
    await heartbeat();
    while (!options.signal.aborted && !fatal) {
      reason = (await hold()) ?? 'none';
      if (reason !== 'none' || !desired.apps.length) {
        status = 'paused';
        if (reason === 'none') reason = 'local_pause';
        if (options.once || Date.now() - lastHeartbeat >= 30000) await heartbeat();
        if (options.once) break;
        await delay(2000, undefined, { signal: options.signal }).catch(() => {});
        continue;
      }
      let worked = false;
      let retryReason: string | null = null;
      let modelFailed = false;
      let retryMs = 30000;
      for (const appId of desired.apps) {
        if (options.signal.aborted || fatal || (await hold())) break;
        active = new AbortController();
        const controller = active;
        const auth = {
          token: state.token as string | null,
          handleUnauthorized: () => {
            fatal = true;
            controller.abort();
          },
        };
        const generation = new Generation(appId, state.api, auth);
        if (controller.signal.aborted || options.signal.aborted || fatal) continue;
        let runner: Awaited<ReturnType<typeof createNodeRunner>> | undefined;
        let claimed = false;
        try {
          // Discovery is read-only. Never spend a contributor retry on a set this native
          // frontend cannot speak, even when it uses an otherwise installed model.
          const sets = await generation.openWork();
          const set = sets.find(
            (candidate) =>
              candidate.open > 0 &&
              packages.some(
                (p) => p.model === candidate.model && p.version === candidate.modelVersion,
              ) &&
              kokoroProblem(candidate) === null,
          );
          if (!set) {
            active = undefined;
            continue;
          }
          if (
            controller.signal.aborted ||
            options.signal.aborted ||
            fatal ||
            !desired.apps.includes(appId) ||
            (await hold())
          ) {
            active = undefined;
            continue;
          }
          runner = await createNodeRunner(join(options.dir, 'models'), {
            signal: controller.signal,
            mode: desired.mode,
          });
          const result = await generation.contribute({
            setId: set.setId,
            models: packages.map((p) => ({ model: p.model, modelVersion: p.version })),
            limit: 1,
            signal: controller.signal,
            generate: async (job, lease) => {
              current = { appId, jobId: job.id, completed: 0, total: 0 };
              status = 'running';
              reason = 'none';
              await heartbeat();
              if (controller.signal.aborted) throw new Error('Generation paused');
              return runner!.generate(job, {
                signal: controller.signal,
                onProgress: (progress) => {
                  if (current) {
                    current.completed = progress.sentence;
                    current.total = progress.sentences;
                  }
                  void lease.renew().catch(() => {});
                },
              });
            },
            onProgress: (progress) => {
              if (progress.stage === 'generating') claimed = true;
              if (progress.stage === 'submitted') {
                state.completed++;
                worked = true;
              }
            },
          });
          if (result.stopped === 'aborted') status = 'paused';
        } catch (error) {
          if (!controller.signal.aborted && !options.signal.aborted) {
            const httpStatus = error instanceof Error && 'status' in error ? error.status : null;
            if (httpStatus === 429) {
              // Capacity and daily budgets do not mean a model failed. Leave the
              // existing account cap intact and back off before asking again.
              retryReason = 'load';
              retryMs = 60000;
              status = 'paused';
            } else if (!claimed) {
              retryReason = httpStatus === 403 ? 'local_pause' : 'network';
              status = 'paused';
            } else {
              state.failed++;
              modelFailed = true;
              reason = 'model_error';
              status = 'error';
            }
          }
        } finally {
          runner?.dispose();
          current = null;
          active = undefined;
          await saveState(options.dir, state);
        }
        if (fatal) break;
      }
      if (fatal)
        throw new Error(
          'Node control connection lost or credential revoked. Restart after checking the node account.',
        );
      status = modelFailed ? 'error' : retryReason ? 'paused' : 'idle';
      reason = modelFailed ? 'model_error' : (retryReason ?? (worked ? 'none' : 'no_work'));
      await heartbeat();
      if (options.once) break;
      await delay(retryReason ? retryMs : worked ? 2000 : 30000, undefined, {
        signal: options.signal,
      }).catch(() => {});
    }
  } finally {
    clearInterval(timer);
    active?.abort();
    options.signal.removeEventListener('abort', stop);
    unlock();
  }
}

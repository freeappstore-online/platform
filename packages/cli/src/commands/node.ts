import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { lockWorker } from '../lib/local-ai-worker.js';
import { loadState, NodeApi, pairNode } from '../lib/node/client.js';

const defaultDir = join(homedir(), '.fas', 'node');
const collect = (value: string, previous: string[]) => [...previous, value];
export const nodeCommand = new Command('node').description(
  'Pair and run an account-owned headless community generation node.',
);
nodeCommand
  .command('pair')
  .option('--label <name>', 'Name shown in your FAS account')
  .option('--state-dir <path>', 'Private node profile', defaultDir)
  .action(async (options) => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
    const unlock = lockWorker(join(options.stateDir, 'worker'));
    try {
      await pairNode(options.stateDir, options.label, (url) =>
        process.stdout.write(`Approve this node in your FAS account:\n${url}\n`),
      );
    } finally {
      unlock();
    }
    process.stdout.write(
      'Node paired. Install a voice model, then run with an explicit app allowlist.\n',
    );
  });
nodeCommand
  .command('install')
  .option('--model <id>', 'Pinned catalogue voice package', 'kokoro@v1.0')
  .option('--state-dir <path>', 'Private node profile', defaultDir)
  .action(async (options) => {
    const { ensureModel, checkRuntime } = await import('../lib/node/runtime.js');
    checkRuntime();
    await ensureModel(join(options.stateDir, 'models'), options.model);
    process.stdout.write(`Installed ${options.model}.\n`);
  });
nodeCommand
  .command('run')
  .requiredOption('--app <id>', 'Permitted public community app (repeatable)', collect, [])
  .option('--model <id>', 'Installed voice package (repeatable)', collect, [])
  .option('--mode <mode>', 'idle or low; local policy is authoritative', 'idle')
  .option('--activity-file <path>', 'Fresh local activity monitor JSON; required for idle')
  .option('--state-dir <path>', 'Private node profile', defaultDir)
  .option('--once', 'Try at most one job per permitted app, then exit')
  .action(async (options) => {
    const { runNode } = await import('../lib/node/worker.js');
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    try {
      await runNode({
        dir: options.stateDir,
        apps: options.app,
        models: options.model.length ? options.model : ['kokoro@v1.0'],
        mode: options.mode,
        activityFile: options.activityFile,
        once: options.once,
        signal: controller.signal,
      });
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  });
nodeCommand
  .command('status')
  .option('--state-dir <path>', 'Private node profile', defaultDir)
  .action(async (options) => {
    const state = await loadState(options.stateDir);
    const profile = await new NodeApi(state).request('/native/me');
    process.stdout.write(
      JSON.stringify(
        { device: profile.device, completed: state.completed, failed: state.failed },
        null,
        2,
      ) + '\n',
    );
  });
nodeCommand
  .command('remove')
  .option('--state-dir <path>', 'Private node profile', defaultDir)
  .action(async (options) => {
    const state = await loadState(options.stateDir);
    const unlock = lockWorker(join(options.stateDir, 'worker'));
    try {
      await new NodeApi(state).request('/native/device', undefined, 'DELETE');
      await rm(join(options.stateDir, 'state.json'));
    } finally {
      unlock();
    }
    process.stdout.write('Node credential revoked. Installed models were retained.\n');
  });

import { homedir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { validateConfig } from '../lib/local-ai-model.js';
import {
  desktopQueue,
  desktopUserData,
  LocalAiWorker,
  lockWorker,
} from '../lib/local-ai-worker.js';

export const localAiCommand = new Command('local-ai').description(
  'Run private app translation tasks through an installed local model.',
);
localAiCommand
  .command('run')
  .requiredOption('--app <id>', 'One app permitted to provide tasks')
  .requiredOption('--model <name>', 'Already installed local model name')
  .option('--provider <provider>', 'ollama or openai', 'ollama')
  .option('--endpoint <url>', 'Local model HTTP origin', 'http://127.0.0.1:11434')
  .option('--desktop-user-data <path>', 'Desktop profile containing its local connection token')
  .option('--desktop-port <port>', 'Desktop local MCP port', '47821')
  .option('--state-file <path>', 'Private worker checkpoint file')
  .option('--once', 'Claim and process at most one task, then exit')
  .action(
    async (options: {
      app: string;
      model: string;
      provider: string;
      endpoint: string;
      desktopUserData?: string;
      desktopPort: string;
      stateFile?: string;
      once?: boolean;
    }) => {
      const config = validateConfig({
        enabled: true,
        model: options.model,
        provider: options.provider,
        endpoint: options.endpoint,
        apps: [options.app],
      });
      const file = options.stateFile ?? join(homedir(), '.fas', 'local-ai', `${options.app}.json`);
      const call = desktopQueue(
        options.app,
        options.desktopUserData ?? process.env.FAS_DESKTOP_USER_DATA ?? desktopUserData(),
        Number(options.desktopPort),
      );
      const unlock = lockWorker(file);
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      try {
        const worker = new LocalAiWorker(file, options.app, config, call);
        let previous = '';
        process.stdout.write(
          `Local AI worker for ${options.app}. Open the app and enable local worker access. Ctrl-C stops safely.\n`,
        );
        while (!controller.signal.aborted) {
          const status = await worker.step(controller.signal);
          if (status !== previous) {
            process.stdout.write(`Local AI: ${status}\n`);
            previous = status;
          }
          if (
            options.once &&
            ['idle', 'delivered', 'revoked', 'paused', 'pending', 'failed'].includes(status)
          )
            break;
          await new Promise<void>((resolve) => {
            if (controller.signal.aborted) {
              resolve();
              return;
            }
            const timer = setTimeout(done, status === 'progress' ? 1000 : 5000);
            function done() {
              clearTimeout(timer);
              controller.signal.removeEventListener('abort', done);
              resolve();
            }
            controller.signal.addEventListener('abort', done, { once: true });
          });
        }
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        unlock();
      }
    },
  );

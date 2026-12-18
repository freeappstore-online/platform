import 'fake-indexeddb/auto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteDB } from 'idb';
import { expect, it, vi } from 'vitest';
import { Hub, type Peer } from '../../../desktop/src/main/hub.js';
import { startServer } from '../../../desktop/src/main/server.js';
import { desktopQueue, LocalAiWorker } from '../../cli/src/lib/local-ai-worker.js';
import { exposeLocalTaskQueue, type LocalTaskQueueClient } from './local-task-queue.js';

it('hands a task through the existing desktop MCP bridge, runs while the app is closed, and delivers after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fas-cli-queue-integration-'));
  const hub = new Hub();
  let receiver: ((text: string) => void) | undefined;
  const peer: Peer = {
    id: 'desktop:queue-fixture',
    source: 'desktop',
    resolveAppId: () => ({ appId: 'cli-queue-fixture' }),
    send: (text) => receiver?.(text),
    reject: () => {
      throw new Error('Rejected test app');
    },
  };
  let desktop: Server | undefined;
  let model: Server | undefined;
  let queue: LocalTaskQueueClient | undefined;
  const sources: string[] = [];
  try {
    vi.stubGlobal('fasDesktopBridge', {
      send: (text: string) => hub.receive(peer, text),
      onMessage: (listener: (text: string) => void) => {
        receiver = listener;
      },
    });
    writeFileSync(join(dir, 'mcp-token'), 'test-local-token', { mode: 0o600 });
    desktop = await startServer({
      hub,
      port: 0,
      token: () => 'test-local-token',
      dev: true,
      openApp() {},
    });
    model = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      const request = JSON.parse(body);
      const source = JSON.parse(request.messages[1].content).source;
      sources.push(source);
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          done: true,
          message: { content: JSON.stringify({ translation: `Translated ${source.trim()}` }) },
        }),
      );
    });
    await new Promise<void>((resolve) => model!.listen(0, '127.0.0.1', resolve));
    queue = exposeLocalTaskQueue({ appId: 'cli-queue-fixture', enabled: true });
    const input = {
      id: 'story',
      sentences: ['First. ', 'Second.'],
      sourceLanguage: 'en',
      targetLanguage: 'es',
    };
    await queue.translate(input);
    const file = join(dir, 'worker.json');
    const config = {
      enabled: true,
      provider: 'ollama' as const,
      endpoint: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
      model: 'local-fixture',
      apps: ['cli-queue-fixture'],
    };
    const call = desktopQueue('cli-queue-fixture', dir, (desktop.address() as AddressInfo).port);
    const worker = new LocalAiWorker(file, 'cli-queue-fixture', config, call);
    const signal = new AbortController().signal;
    expect(await worker.step(signal)).toBe('progress');
    expect((await queue.get('story')).result).toEqual(['Translated First.']);
    queue.close();
    queue = undefined;
    const resumed = new LocalAiWorker(file, 'cli-queue-fixture', config, call);
    expect(await resumed.step(signal)).toBe('progress');
    expect(await resumed.step(signal)).toBe('pending');
    expect(JSON.parse(readFileSync(file, 'utf8')).task.result).toHaveLength(2);
    queue = exposeLocalTaskQueue({ appId: 'cli-queue-fixture', enabled: true });
    expect(await resumed.step(signal)).toBe('delivered');
    expect(await queue.get('story')).toMatchObject({
      sentences: input.sentences,
      result: ['Translated First.', 'Translated Second.'],
      status: 'completed',
    });
    expect(sources).toEqual(input.sentences);
    expect(JSON.parse(readFileSync(file, 'utf8')).task).toBeUndefined();
  } finally {
    queue?.close();
    vi.unstubAllGlobals();
    for (const server of [desktop, model])
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    await deleteDB('fas:cli-queue-fixture:local-task-queue');
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

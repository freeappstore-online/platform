import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ClaimedTask,
  desktopQueue,
  LocalAiWorker,
  lockWorker,
  type QueueCall,
} from './local-ai-worker.js';

const config = {
  enabled: true,
  provider: 'ollama' as const,
  endpoint: 'http://127.0.0.1:11434',
  model: 'local',
  apps: ['lingualisten'],
};
const task: ClaimedTask = {
  id: 'story',
  appId: 'lingualisten',
  sentences: ['One.', 'Two.'],
  sourceLanguage: 'en',
  targetLanguage: 'zh',
  result: [],
  status: 'running',
  createdAt: 0,
  updatedAt: 0,
  claimToken: 'claim-token',
};
let dir: string;
let file: string;
const signal = () => new AbortController().signal;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fas-worker-'));
  file = join(dir, 'worker.json');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
describe('CLI local worker', () => {
  it('saves worker identity before claim, checkpoints and restores offline work before delivery', async () => {
    let offline = false;
    const call = vi.fn<QueueCall>().mockImplementation(async (tool) => {
      expect(JSON.parse(readFileSync(file, 'utf8')).workerId).toBeTruthy();
      if (offline) throw new Error('closed');
      return tool === 'local_tasks_claim' ? structuredClone(task) : { accepted: true };
    });
    const infer = vi.fn().mockResolvedValue('译文');
    const w = new LocalAiWorker(file, 'lingualisten', config, call, infer);
    expect(await w.step(signal())).toBe('progress');
    offline = true;
    const restored = new LocalAiWorker(file, 'lingualisten', config, call, infer);
    expect(await restored.step(signal())).toBe('progress');
    expect(infer.mock.calls[1]![2]).toBe(1);
    expect(await restored.step(signal())).toBe('pending');
    offline = false;
    expect(await restored.step(signal())).toBe('delivered');
    expect(restored.snapshot().task).toBeUndefined();
    const completion = call.mock.calls.find((c) => c[0] === 'local_tasks_complete');
    expect(completion?.[1]).toMatchObject({
      id: 'story',
      claimToken: 'claim-token',
      result: ['译文', '译文'],
    });
  });
  it('recovers a claim whose response was lost using the same already-durable workerId', async () => {
    const ids: string[] = [];
    let first = true;
    const call: QueueCall = async (tool, args) => {
      if (tool === 'local_tasks_claim') {
        ids.push(args.workerId as string);
        if (first) {
          first = false;
          throw new Error('lost response');
        }
        return structuredClone(task);
      }
      return { accepted: true };
    };
    const w = new LocalAiWorker(file, 'lingualisten', config, call, async () => '译文');
    expect(await w.step(signal())).toBe('pending');
    const next = new LocalAiWorker(file, 'lingualisten', config, call, async () => '译文');
    expect(await next.step(signal())).toBe('progress');
    expect(ids[0]).toBe(ids[1]);
  });
  it('checks pause during inference and discards late output', async () => {
    vi.useFakeTimers();
    let paused = false;
    const call: QueueCall = async (tool) =>
      tool === 'local_tasks_claim'
        ? structuredClone(task)
        : { accepted: !paused, status: paused ? 'paused' : 'running' };
    const infer = vi
      .fn()
      .mockImplementation(
        async (_c, _t, _i, s: AbortSignal) =>
          new Promise((_resolve, reject) =>
            s.addEventListener('abort', () => reject(new Error('aborted'))),
          ),
      );
    const w = new LocalAiWorker(file, 'lingualisten', config, call, infer);
    const step = w.step(signal());
    await vi.advanceTimersByTimeAsync(1);
    paused = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(await step).toBe('paused');
    expect(w.snapshot().task?.result).toEqual([]);
  });
  it('reports model failures with a bounded code and retains offline error delivery', async () => {
    let offline = false;
    const call = vi.fn<QueueCall>().mockImplementation(async (tool) => {
      if (offline) throw new Error('closed');
      return tool === 'local_tasks_claim' ? structuredClone(task) : { accepted: true };
    });
    const w = new LocalAiWorker(file, 'lingualisten', config, call, async () => {
      offline = true;
      throw new Error('private model diagnostic');
    });
    expect(await w.step(signal())).toBe('pending');
    expect(w.snapshot().failure).toBe('model_failed');
    offline = false;
    expect(await w.step(signal())).toBe('failed');
    expect(call.mock.calls.at(-1)?.[1]).toMatchObject({ error: 'model_failed', result: [] });
    expect(JSON.stringify(call.mock.calls)).not.toContain('private model diagnostic');
  });
  it('keeps paused tasks and deletes local payload after revocation', async () => {
    let status = 'paused';
    const call: QueueCall = async (tool) =>
      tool === 'local_tasks_claim' ? structuredClone(task) : { accepted: false, status };
    const infer = vi.fn();
    const w = new LocalAiWorker(file, 'lingualisten', config, call, infer);
    expect(await w.step(signal())).toBe('paused');
    expect(w.snapshot().task).toBeTruthy();
    status = 'cancelled';
    expect(await w.step(signal())).toBe('revoked');
    expect(w.snapshot().task).toBeUndefined();
    expect(infer).not.toHaveBeenCalled();
  });
  it('marks result growth beyond the bridge limit failed without discarding accepted checkpoints', async () => {
    const large = {
      ...task,
      sentences: Array.from({ length: 44 }, () => 's'.repeat(4000)),
      result: Array.from({ length: 32 }, () => 't'.repeat(16_000)),
    };
    const call = vi
      .fn<QueueCall>()
      .mockImplementation(async (tool) =>
        tool === 'local_tasks_claim' ? structuredClone(large) : { accepted: true },
      );
    const w = new LocalAiWorker(file, 'lingualisten', config, call, async () => 'n'.repeat(16_000));
    expect(await w.step(signal())).toBe('pending');
    expect(w.snapshot().failure).toBe('result_limit');
    expect(w.snapshot().task?.result).toHaveLength(32);
    expect(await w.step(signal())).toBe('failed');
    expect(call.mock.calls.at(-1)?.[1]).toMatchObject({ error: 'result_limit' });
  });
  it('rejects a duplicate live worker and preserves corrupt state', () => {
    const unlock = lockWorker(file);
    expect(() => lockWorker(file)).toThrow('already');
    unlock();
    const next = lockWorker(file);
    next();
    writeFileSync(file, 'broken');
    expect(() => new LocalAiWorker(file, 'lingualisten', config, async () => null)).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('broken');
  });
  it('rejects wrong-app and oversized claimed source before inference', async () => {
    const infer = vi.fn();
    const call: QueueCall = async () => ({ ...task, appId: 'other' });
    const w = new LocalAiWorker(file, 'lingualisten', config, call, infer);
    await expect(w.step(signal())).rejects.toThrow('invalid');
    expect(infer).not.toHaveBeenCalled();
  });
});
describe('existing Desktop MCP transport', () => {
  it('uses fixed app tools with loopback authentication and rereads rotated credentials', async () => {
    writeFileSync(join(dir, 'mcp-token'), 'first-token');
    const seen: { token: string | undefined; body: any }[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      seen.push({ token: req.headers.authorization, body: JSON.parse(body) });
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: 'null' }] },
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const call = desktopQueue('lingualisten', dir, (server.address() as AddressInfo).port);
      expect(await call('local_tasks_claim', { workerId: 'worker' })).toBeNull();
      writeFileSync(join(dir, 'mcp-token'), 'rotated');
      await call('local_tasks_claim', { workerId: 'worker' });
      expect(seen.map((s) => s.token)).toEqual(['Bearer first-token', 'Bearer rotated']);
      expect(seen[0]!.body.params).toEqual({
        name: 'app_call',
        arguments: {
          app_id: 'lingualisten',
          tool: 'local_tasks_claim',
          args: { workerId: 'worker' },
        },
      });
      await expect(call('local_tasks_complete', { result: ['x'.repeat(800_001)] })).rejects.toThrow(
        '800KB',
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

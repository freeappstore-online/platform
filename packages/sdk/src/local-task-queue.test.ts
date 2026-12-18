// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { deleteDB, openDB } from 'idb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExposeToolsOptions } from './bridge.js';
import { exposeLocalTaskQueue, type LocalTaskQueueClient } from './local-task-queue.js';

const host = vi.hoisted(() => ({ options: undefined as ExposeToolsOptions | undefined }));
vi.mock('./bridge.js', () => ({
  exposeTools(options: ExposeToolsOptions) {
    host.options = options;
    let enabled = options.enabled ?? true;
    return {
      get status() {
        return enabled ? 'connected' : 'off';
      },
      setEnabled(value: boolean) {
        enabled = value;
      },
      close() {},
    };
  },
}));
const input = {
  id: 'story',
  sentences: [' Hello. ', 'Goodbye.'],
  sourceLanguage: 'en',
  targetLanguage: 'zh',
};
const clients: LocalTaskQueueClient[] = [];
const names = new Set<string>();
function queue(appId = 'lingualisten', enabled = true) {
  names.add(appId);
  const client = exposeLocalTaskQueue({ appId, enabled });
  clients.push(client);
  const tools = host.options!.tools;
  const call = (name: string, args: Record<string, unknown>) =>
    Promise.resolve(tools.find((tool) => tool.name === name)!.handler(args));
  return { client, call };
}
afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const name of names) await deleteDB(`fas:${name}:local-task-queue`);
  names.clear();
});
describe('CLI worker app queue', () => {
  it('rejects missing claim credentials before touching an unclaimed task', async () => {
    const q = queue();
    await q.client.translate(input);
    await expect(
      q.call('local_tasks_progress', { id: input.id, result: ['invalid'] }),
    ).rejects.toThrow('identity');
    expect((await q.client.get(input.id)).result).toEqual([]);
  });
  it('reports bounded failure and keeps accepted checkpoints for a user retry', async () => {
    const q = queue();
    await q.client.translate(input);
    const claim = await q.call('local_tasks_claim', { workerId: 'worker' });
    const update = {
      workerId: 'worker',
      id: claim.id,
      claimToken: claim.claimToken,
      result: ['你好。'],
    };
    expect(await q.call('local_tasks_progress', { ...update, error: 'model_failed' })).toEqual({
      accepted: true,
      status: 'failed',
    });
    await q.client.action(input.id, 'retry');
    const fresh = await q.call('local_tasks_claim', { workerId: 'worker' });
    expect(fresh.result).toEqual(update.result);
    expect(fresh.claimToken).not.toBe(claim.claimToken);
  });
  it('rolls back oversized results and preserves damaged records', async () => {
    const q = queue();
    const sentences = Array.from({ length: 50 }, () => '中'.repeat(4000));
    await q.client.translate({ ...input, sentences });
    const claim = await q.call('local_tasks_claim', { workerId: 'worker' });
    expect(
      await q.call('local_tasks_progress', {
        workerId: 'worker',
        id: claim.id,
        claimToken: claim.claimToken,
        result: sentences,
      }),
    ).toEqual({ accepted: false, status: 'failed' });
    expect((await q.client.get(input.id)).result).toEqual([]);
    const db = await openDB('fas:lingualisten:local-task-queue');
    await db.put('tasks', { task: { id: 'damaged' } }, 'damaged');
    db.close();
    await expect(q.client.list()).rejects.toThrow();
    await expect(q.client.translate({ ...input, id: 'new' })).rejects.toThrow();
  });
  it('assigns a task once across simultaneous clients and scopes stores by app', async () => {
    const first = queue();
    const second = queue();
    const other = queue('books');
    await first.client.translate(input);
    const results = await Promise.all([
      first.call('local_tasks_claim', { workerId: 'one' }),
      second.call('local_tasks_claim', { workerId: 'two' }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await other.client.list()).toEqual([]);
  });
  it('accepts append-only checkpoints and idempotent delivery after reconnecting', async () => {
    const q = queue();
    await q.client.translate(input);
    const claim = await q.call('local_tasks_claim', { workerId: 'worker' });
    const credentials = { workerId: 'worker', id: claim.id, claimToken: claim.claimToken };
    expect(await q.call('local_tasks_progress', { ...credentials, result: ['你好。'] })).toEqual({
      accepted: true,
      status: 'running',
    });
    q.client.close();
    const reopened = queue();
    const recovered = await reopened.call('local_tasks_claim', { workerId: 'worker' });
    expect(recovered.claimToken).toBe(claim.claimToken);
    expect(recovered.result).toEqual(['你好。']);
    await expect(
      reopened.call('local_tasks_progress', { ...credentials, result: ['rewritten'] }),
    ).rejects.toThrow('checkpoint');
    const completion = { ...credentials, result: ['你好。', '再见。'] };
    expect(await reopened.call('local_tasks_complete', completion)).toEqual({
      accepted: true,
      status: 'completed',
    });
    expect(await reopened.call('local_tasks_complete', completion)).toEqual({
      accepted: true,
      status: 'completed',
    });
    expect((await reopened.client.get(input.id)).sentences).toEqual(input.sentences);
  });
  it('respects pause, revokes claims on retry, and refuses cancelled or deleted results', async () => {
    const q = queue();
    await q.client.translate(input);
    const claim = await q.call('local_tasks_claim', { workerId: 'worker' });
    const update = { workerId: 'worker', id: claim.id, claimToken: claim.claimToken, result: [] };
    await q.client.action(input.id, 'pause');
    expect(await q.call('local_tasks_progress', update)).toEqual({
      accepted: false,
      status: 'paused',
    });
    await q.client.action(input.id, 'resume');
    expect((await q.call('local_tasks_progress', update)).accepted).toBe(true);
    await q.client.action(input.id, 'retry');
    expect(await q.call('local_tasks_progress', update)).toEqual({ accepted: false });
    const fresh = await q.call('local_tasks_claim', { workerId: 'new-worker' });
    expect(fresh.claimToken).not.toBe(claim.claimToken);
    await q.client.action(input.id, 'cancel');
    expect(
      await q.call('local_tasks_progress', {
        ...update,
        workerId: 'new-worker',
        claimToken: fresh.claimToken,
      }),
    ).toEqual({ accepted: false, status: 'cancelled' });
    await q.client.action(input.id, 'remove');
    expect(
      await q.call('local_tasks_complete', { ...update, result: ['你好。', '再见。'] }),
    ).toEqual({ accepted: false });
  });
  it('starts disabled, preserves exact input across reopening, and requires activation', async () => {
    const client = exposeLocalTaskQueue({ appId: 'lingualisten' });
    clients.push(client);
    names.add('lingualisten');
    expect(client.status).toBe('off');
    expect(host.options!.enabled).toBe(false);
    await client.translate(input);
    await expect(host.options!.tools[0].handler({ workerId: 'worker' })).rejects.toThrow(
      'access is off',
    );
    client.close();
    const next = queue();
    expect((await next.client.list())[0]).toMatchObject({
      sentences: input.sentences,
      status: 'queued',
    });
    const claim = await next.call('local_tasks_claim', { workerId: 'worker' });
    expect(claim.sentences).toEqual(input.sentences);
    expect((await next.call('local_tasks_claim', { workerId: 'worker' })).claimToken).toBe(
      claim.claimToken,
    );
    expect(await next.call('local_tasks_claim', { workerId: 'other-worker' })).toBeNull();
  });
});

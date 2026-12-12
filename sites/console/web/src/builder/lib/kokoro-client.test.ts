import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKokoroClient } from './kokoro-client';
import type { KokoroReply, KokoroRequest } from './kokoro-protocol';

class FakeWorker {
  onmessage: ((event: MessageEvent<KokoroReply>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  sent: KokoroRequest[] = [];
  terminated = false;
  postMessage(message: KokoroRequest) {
    this.sent.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  reply(message: KokoroReply) {
    this.onmessage?.({ data: message } as MessageEvent<KokoroReply>);
  }
}
const voices = [{ id: 'af_heart', name: 'Heart', language: 'en-us' }];
function fixture() {
  const workers: FakeWorker[] = [];
  const onState = vi.fn();
  const client = createKokoroClient({
    onState,
    workerFactory: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  const load = async () => {
    const result = client.load('wasm');
    const worker = workers.at(-1)!;
    worker.reply({ type: 'ready', id: worker.sent.at(-1)!.id, device: 'wasm', voices });
    await result;
    return worker;
  };
  return { client, workers, onState, load };
}
afterEach(() => {
  vi.useRealTimers();
});
describe('explicit local Kokoro lifecycle', () => {
  it('does not create a worker until load and retains a warm model after completed playback', async () => {
    const { client, workers, load } = fixture();
    expect(client.state.status).toBe('idle');
    await expect(client.synthesize('Hello.', 'af_heart')).rejects.toThrow('Load Kokoro');
    expect(workers).toHaveLength(0);
    const worker = await load();
    const audio = client.synthesize('Hello.', 'af_heart');
    worker.reply({
      type: 'audio',
      id: worker.sent.at(-1)!.id,
      audio: new Float32Array([0.1, 0.2]),
      sampleRate: 24000,
    });
    expect((await audio).audio).toHaveLength(2);
    client.cancel();
    expect(worker.terminated).toBe(false);
    expect(client.ready).toBe(true);
    await client.load('wasm');
    expect(workers).toHaveLength(1);
    expect(worker.sent).toHaveLength(2);
    client.dispose();
    expect(worker.terminated).toBe(true);
    expect(client.ready).toBe(false);
  });
  it('terminates a download immediately and ignores late messages from the old worker', async () => {
    const { client, workers, load } = fixture();
    const result = client.load('webgpu');
    const old = workers[0]!;
    const late = old.onmessage!;
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    client.cancel();
    await rejected;
    expect(old.terminated).toBe(true);
    expect(client.state.status).toBe('idle');
    await load();
    late({ data: { type: 'error', id: 1, message: 'late error' } } as MessageEvent<KokoroReply>);
    expect(client.ready).toBe(true);
    client.dispose();
  });
  it('aborts an inference by terminating its worker and requires explicit reload', async () => {
    const { client, load, workers } = fixture();
    const worker = await load();
    const controller = new AbortController();
    const result = client.synthesize('Hello.', 'af_heart', controller.signal);
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejected;
    expect(worker.terminated).toBe(true);
    expect(client.busy).toBe(false);
    await expect(client.synthesize('Retry.', 'af_heart')).rejects.toThrow('Load Kokoro');
    expect(workers).toHaveLength(1);
  });
  it('does not silently download WASM after WebGPU fails', async () => {
    const { client, workers } = fixture();
    const result = client.load('webgpu');
    const rejected = expect(result).rejects.toThrow('choose another compute');
    workers[0]!.reply({ type: 'error', id: 1, message: 'device unavailable' });
    await rejected;
    expect(workers).toHaveLength(1);
    expect(workers[0]!.sent).toEqual([{ type: 'load', id: 1, device: 'webgpu' }]);
    expect(client.state.status).toBe('error');
  });
  it('bounds input, ignores unmatched replies and rejects invalid audio', async () => {
    const { client, load } = fixture();
    const worker = await load();
    await expect(client.synthesize('x'.repeat(1001), 'af_heart')).rejects.toThrow('1,000');
    const result = client.synthesize('Hello.', 'af_heart');
    const rejected = expect(result).rejects.toThrow('invalid audio');
    worker.reply({ type: 'audio', id: 999, audio: new Float32Array([0.1]), sampleRate: 24000 });
    expect(client.busy).toBe(true);
    worker.reply({
      type: 'audio',
      id: worker.sent.at(-1)!.id,
      audio: new Float32Array([Number.NaN]),
      sampleRate: 24000,
    });
    await rejected;
    expect(worker.terminated).toBe(true);
  });
  it('times out stalled synthesis with an actionable fallback and clears its timer on cancel', async () => {
    const { client, load } = fixture();
    const worker = await load();
    vi.useFakeTimers();
    const result = client.synthesize('Hello.', 'af_heart');
    const rejected = expect(result).rejects.toThrow('too long');
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(worker.terminated).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

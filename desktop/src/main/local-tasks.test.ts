import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LocalTasks,
  translateSentence,
  validateConfig,
  validateTranslation,
} from './local-tasks.js';

const input = {
  id: 'story',
  sentences: ['Hello. ', 'Goodbye.'],
  sourceLanguage: 'en',
  targetLanguage: 'zh',
};
const config = {
  enabled: true,
  provider: 'ollama' as const,
  endpoint: 'http://127.0.0.1:11434',
  model: 'local-model',
  apps: ['lingualisten'],
};
let dir: string;
let queues: LocalTasks[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fas-local-tasks-'));
  queues = [];
  vi.useFakeTimers();
});
afterEach(() => {
  for (const q of queues) q.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
function queue(inference?: typeof translateSentence) {
  const q = new LocalTasks(dir, inference);
  queues.push(q);
  return q;
}
describe('local task durable queue', () => {
  it('requires owner permission and isolates app reads and mutations', () => {
    const q = queue();
    expect(() => q.submit('lingualisten', input)).toThrow('Allow this app');
    q.configure(config);
    q.submit('lingualisten', input);
    expect(q.list('books')).toEqual([]);
    expect(() => q.get('books', 'story')).toThrow('Unknown');
    expect(() => q.action('books', 'story', 'cancel')).toThrow('Unknown');
    expect(q.submit('lingualisten', input).id).toBe('story');
    expect(q.list('lingualisten')).toHaveLength(1);
    expect(() => q.submit('lingualisten', { ...input, targetLanguage: 'fr' })).toThrow(
      'different input',
    );
  });
  it('checkpoints one source sentence at a time and resumes after restart', async () => {
    const infer = vi.fn<typeof translateSentence>().mockResolvedValue('你好。');
    const q = queue(infer);
    q.configure(config);
    q.submit('lingualisten', input);
    await vi.advanceTimersByTimeAsync(1);
    expect(q.get('lingualisten', 'story').result).toEqual(['你好。']);
    q.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(JSON.parse(readFileSync(join(dir, 'local-tasks.json'), 'utf8')).tasks[0].result).toEqual(
      ['你好。'],
    );
    const nextInfer = vi.fn<typeof translateSentence>().mockResolvedValue('再见。');
    const next = queue(nextInfer);
    await vi.advanceTimersByTimeAsync(1);
    expect(nextInfer.mock.calls[0][2]).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(next.get('lingualisten', 'story')).toMatchObject({
      status: 'completed',
      sentences: input.sentences,
      result: ['你好。', '再见。'],
    });
  });
  it('discards late inference after cancel and lets retry resume previous checkpoints', async () => {
    let finish!: (value: string) => void;
    const infer = vi.fn<typeof translateSentence>().mockImplementation(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    );
    const q = queue(infer);
    q.configure(config);
    q.submit('lingualisten', input);
    await vi.advanceTimersByTimeAsync(1);
    q.action('lingualisten', 'story', 'cancel');
    finish('stale');
    await vi.advanceTimersByTimeAsync(1);
    expect(q.get('lingualisten', 'story')).toMatchObject({ status: 'cancelled', result: [] });
    q.action('lingualisten', 'story', 'retry');
    await vi.advanceTimersByTimeAsync(1);
    expect(infer).toHaveBeenCalledTimes(2);
  });
  it('pauses running work when permission or global enable is removed', async () => {
    let signal: AbortSignal | undefined;
    const q = queue(async (_c, _t, _i, s) => {
      signal = s;
      return new Promise(() => {});
    });
    q.configure(config);
    q.submit('lingualisten', input);
    await vi.advanceTimersByTimeAsync(1);
    q.configure({ ...config, enabled: false, apps: [] });
    expect(signal?.aborted).toBe(true);
    expect(q.list('lingualisten')[0].result).toEqual([]);
  });
  it('fails closed on corrupt persistence and preserves the damaged file', () => {
    writeFileSync(join(dir, 'local-tasks.json'), 'broken');
    const q = queue();
    expect(q.state().error).toContain('Cannot read');
    expect(() => q.configure(config)).toThrow('Cannot read');
    expect(readFileSync(join(dir, 'local-tasks.json'), 'utf8')).toBe('broken');
  });
});
describe('model boundary', () => {
  it('uses local OpenAI-compatible structured output and rejects incomplete completions', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: '{"translation":"Bonjour."}' } }],
        }),
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const task = {
      ...input,
      id: 'story',
      appId: 'lingualisten',
      status: 'running' as const,
      result: [],
      createdAt: 0,
      updatedAt: 0,
    };
    const local = { ...config, provider: 'openai' as const, endpoint: 'http://127.0.0.1:8080' };
    await expect(translateSentence(local, task, 0, new AbortController().signal)).resolves.toBe(
      'Bonjour.',
    );
    expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:8080/v1/chat/completions');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
      response_format: { type: 'json_object' },
      max_tokens: 2048,
      stream: false,
    });
    fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            { finish_reason: 'length', message: { content: '{"translation":"Bonjour."}' } },
          ],
        }),
      ),
    );
    await expect(translateSentence(local, task, 0, new AbortController().signal)).rejects.toThrow(
      'incomplete',
    );
  });

  it('rejects DNS, LAN addresses, credentials, endpoint paths and invalid source', () => {
    for (const endpoint of [
      'http://localhost:11434',
      'http://192.168.1.2:11434',
      'https://example.com',
      'http://user:pass@127.0.0.1:11434',
      'http://127.0.0.1:11434/api',
    ])
      expect(() => validateConfig({ ...config, endpoint })).toThrow();
    for (const model of ['model:cloud', 'model-cloud:latest'])
      expect(() => validateConfig({ ...config, model })).toThrow();
    expect(() => validateTranslation({ ...input, sentences: [''] })).toThrow();
    expect(() => validateTranslation({ ...input, sentences: ['a'.repeat(4001)] })).toThrow();
  });
  it('asks for structured local output and rejects malformed or truncated translations', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ done: true, message: { content: '{"translation":"你好。"}' } }),
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const task = {
      ...input,
      id: 'story',
      appId: 'lingualisten',
      status: 'running' as const,
      result: [],
      createdAt: 0,
      updatedAt: 0,
    };
    await expect(translateSentence(config, task, 0, new AbortController().signal)).resolves.toBe(
      '你好。',
    );
    const options = fetch.mock.calls[0][1];
    expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:11434/api/chat');
    expect(options.redirect).toBe('error');
    expect(JSON.parse(options.body).options.num_thread).toBe(1);
    fetch.mockResolvedValue(
      new Response(
        JSON.stringify({ done: true, message: { content: '{"translation":"","extra":"bad"}' } }),
      ),
    );
    await expect(translateSentence(config, task, 0, new AbortController().signal)).rejects.toThrow(
      'invalid',
    );
    fetch.mockResolvedValue(
      new Response(
        JSON.stringify({ done: false, message: { content: '{"translation":"你好。"}' } }),
      ),
    );
    await expect(translateSentence(config, task, 0, new AbortController().signal)).rejects.toThrow(
      'incomplete',
    );
  });
});

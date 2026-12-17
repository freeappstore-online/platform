import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalTasks, splitSentences } from './local-tasks.js';

afterEach(() => vi.unstubAllGlobals());
describe('desktop local tasks', () => {
  it('fails explicitly without opening any browser connection', async () => {
    const client = createLocalTasks();
    expect(client.available).toBe(false);
    await expect(client.list()).rejects.toThrow('FreeAppStore Desktop');
  });
  it('routes requests without accepting an app ID or endpoint', async () => {
    const request = vi.fn().mockResolvedValue({ id: 'story' });
    vi.stubGlobal('fasLocalTasks', { request });
    const client = createLocalTasks();
    expect(client.available).toBe(true);
    const input = {
      id: 'story',
      sentences: ['Hello.'],
      sourceLanguage: 'en',
      targetLanguage: 'zh',
    };
    await client.translate(input);
    await client.get('story');
    await client.action('story', 'pause');
    expect(request.mock.calls).toEqual([
      ['translate', input],
      ['get', { id: 'story' }],
      ['action', { id: 'story', action: 'pause' }],
    ]);
  });
  it('keeps sentence order and exact text including multilingual spacing', () => {
    for (const source of [' Hello.  World!\n', '你好。世界！', '\nDr. Jones walks. He stops.']) {
      const sentences = splitSentences(source);
      expect(sentences.join('')).toBe(source);
      expect(sentences.every((s) => s.trim())).toBe(true);
    }
    expect(splitSentences('  ')).toEqual([]);
  });
});

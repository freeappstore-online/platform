import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ENGLISH_LEXICON,
  MANDARIN_LEXICON,
  missingNativeEnglishWords,
  nativeEnglishPronunciationInput,
  type OfflineTts,
  offlineLexicons,
  speakOffline,
} from './offline-tts.js';

import { packageById } from './voices.js';

describe('English dictionary configuration (#940)', () => {
  it('supplements English while original entries win and Spanish stays unchanged', () => {
    const resources = mkdtempSync(join(tmpdir(), 'fas-lexicon-'));
    try {
      writeFileSync(join(resources, ENGLISH_LEXICON), 'fixture');
      const pkg = packageById('kokoro@v1.0');
      const original = [
        join('installed', 'lexicon-us-en.txt'),
        join('installed', 'lexicon-zh.txt'),
      ];
      expect(offlineLexicons(pkg, 'installed', 'en', resources)).toEqual([
        join(resources, ENGLISH_LEXICON),
        ...original,
      ]);
      expect(offlineLexicons(pkg, 'installed', 'es', resources)).toEqual(original);
      expect(() => offlineLexicons(pkg, 'installed', 'en', join(resources, 'missing'))).toThrow(
        'dictionary is missing',
      );
    } finally {
      rmSync(resources, { recursive: true, force: true });
    }
  });
});

describe('Mandarin phrase pronunciation (#1070)', () => {
  it('limits the bundled correction to the complete reach phrase', () => {
    expect(
      readFileSync(new URL(`../../resources/${MANDARIN_LEXICON}`, import.meta.url), 'utf8'),
    ).toBe('够不着 k o u ↘ p u ↘ ꭧ a u ↗\n');
  });
  it('loads reviewed phrase overrides after the original lexicons and requires the resource', () => {
    const resources = mkdtempSync(join(tmpdir(), 'fas-zh-lexicon-'));
    try {
      writeFileSync(join(resources, MANDARIN_LEXICON), '够不着 k o u ↘ p u ↘ ꭧ a u ↗\n');
      const pkg = packageById('kokoro@v1.0');
      expect(offlineLexicons(pkg, 'installed', 'zh', resources)).toEqual([
        join('installed', 'lexicon-us-en.txt'),
        join('installed', 'lexicon-zh.txt'),
        join(resources, MANDARIN_LEXICON),
      ]);
      expect(() => offlineLexicons(pkg, 'installed', 'zh', join(resources, 'missing'))).toThrow(
        'Mandarin pronunciation dictionary is missing',
      );
    } finally {
      rmSync(resources, { recursive: true, force: true });
    }
  });

  it('passes the exact canonical Mandarin text to the native engine with voice and speed unchanged', () => {
    const generate = vi.fn<OfflineTts['generate']>(() => ({
      samples: new Float32Array([0.1]),
      sampleRate: 24_000,
    }));
    const text = '她费了很大的劲，却还是够不着。为了排解心中的懊恼，她说道：';
    speakOffline({ generate }, text, 51, 1, 'zh');
    expect(generate).toHaveBeenCalledWith({
      text,
      generationConfig: { sid: 51, speed: 1 },
      enableExternalBuffer: false,
    });
  });
});

describe('safe native synthesis (#931)', () => {
  it('separates Unicode clauses and keeps internal compound hyphens only in English', () => {
    const generate = vi.fn<OfflineTts['generate']>(() => ({
      samples: new Float32Array([0.1]),
      sampleRate: 24_000,
    }));
    const text = 'mouthful—she said… Red‑Cap–well-known';
    speakOffline({ generate }, text, 3, 1, 'en');
    expect(generate.mock.calls[0]?.[0].text).toBe('mouthful, she said... Red-Cap, well-known');
    speakOffline({ generate }, text, 3, 1, 'zh');
    expect(generate.mock.lastCall?.[0].text).toBe(text);
  });
  it('finds unknown words inside otherwise speakable English without rejecting hyphens or numbers', () => {
    const words = new Set(['hello', 'good', 'day', 'my', "grandmother's"]);
    expect(missingNativeEnglishWords('hello Qzxqzx hello', words)).toEqual(['qzxqzx']);
    expect(missingNativeEnglishWords('“Good-day, my grandmother’s.” 12 3.5 21st', words)).toEqual(
      [],
    );
  });
  it('normalizes English typographic quotes only at the native speech boundary', () => {
    const generate = vi.fn<OfflineTts['generate']>(() => ({
      samples: new Float32Array([0.1]),
      sampleRate: 24_000,
    }));
    const text = '“To my grandmother’s.”';
    speakOffline({ generate }, text, 3, 1, 'en');
    expect(generate.mock.calls[0]?.[0].text).toBe(" To my grandmother's. ");
    for (const language of ['zh', 'es'] as const) {
      speakOffline({ generate }, '“你好，奶奶！”', 3, 1, language);
      expect(generate.mock.lastCall?.[0].text).toBe('“你好，奶奶！”');
    }
    expect(text).toBe('“To my grandmother’s.”');
  });
  it('does not send the Kokoro article alias to an engine without its dictionary', () => {
    const generate = vi.fn<OfflineTts['generate']>(() => ({
      samples: new Float32Array([0.1]),
      sampleRate: 24_000,
    }));
    speakOffline({ generate }, '“What a fine day!”', 0, 1, 'en');
    expect(generate.mock.calls[0]?.[0].text).toBe(' What a fine day! ');
  });
  it('uses the null-checked configuration API with the requested voice and speed', () => {
    const audio = { samples: new Float32Array([0.1]), sampleRate: 24_000 };
    const generate = vi.fn(() => audio);
    expect(speakOffline({ generate }, '你好。', 51, 1.25)).toBe(audio);
    expect(generate).toHaveBeenCalledWith({
      text: '你好。',
      generationConfig: { sid: 51, speed: 1.25 },
      enableExternalBuffer: false,
    });
  });

  it('reports an unpronounceable word and can speak the next request on the same model', () => {
    const generate = vi
      .fn<OfflineTts['generate']>()
      .mockReturnValueOnce({ samples: new Float32Array(), sampleRate: 0 })
      .mockReturnValueOnce({ samples: new Float32Array([0.1]), sampleRate: 24_000 });
    const tts = { generate };
    expect(() => speakOffline(tts, 'bookshop', 3, 1)).toThrow('could not pronounce');
    expect(speakOffline(tts, 'hello', 3, 1).samples).toHaveLength(1);
  });

  it('does not send punctuation-only input or invalid parameters into native code', () => {
    const generate = vi.fn<OfflineTts['generate']>();
    expect(speakOffline({ generate }, '?! … 😀', 3, 1).samples).toHaveLength(0);
    for (const [sid, speed] of [
      [-1, 1],
      [0.5, 1],
      [3, NaN],
      [3, 0],
    ])
      expect(() => speakOffline({ generate }, 'hello', sid!, speed!)).toThrow('Invalid voice');
    expect(generate).not.toHaveBeenCalled();
  });
});

it('selects reduced article phonemes only in declared contexts and preserves letters', () => {
  expect(nativeEnglishPronunciationInput('what a terrible mouth')).toBe(
    'what fasarticlea terrible mouth',
  );
  expect(nativeEnglishPronunciationInput('Such a fine day')).toBe('Such fasarticlea fine day');
  for (const text of ['Grade A', 'Plan A', 'letter a', 'what A means', 'a', 'Vitamin A'])
    expect(nativeEnglishPronunciationInput(text)).toBe(text);
  expect(nativeEnglishPronunciationInput('what “a” means')).not.toContain('fasarticlea');
  expect(missingNativeEnglishWords('fasarticlea', new Set(['fasarticlea']))).toEqual([
    'fasarticlea',
  ]);
});

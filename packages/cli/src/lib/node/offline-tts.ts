// Shared Desktop speech implementation snapshot; parity is checked by node-runtime.test.ts.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from './kokoro.js';
import type { VoicePackage } from './voices.js';

export interface OfflineTts {
  generate(request: {
    text: string;
    generationConfig: { sid: number; speed: number };
    enableExternalBuffer: boolean;
  }): {
    samples: Float32Array;
    sampleRate: number;
  };
}

/**
 * The legacy node addon dereferences a null audio result when no token can be generated (#931).
 * Its configuration API checks that result and returns empty audio instead. Use that API for
 * every native request, and fail the attempt normally when the model cannot pronounce its input.
 */
export function normalizeNativeEnglish(text: string): string {
  return text
    .replace(/[—–]/gu, ', ')
    .replace(/[‐‑]/gu, '-')
    .replace(/…/gu, '...')
    .replace(/[‘’]/gu, "'")
    .replace(/["“”]/gu, ' ')
    .replace(/'/gu, (mark, offset, source) =>
      /\p{L}/u.test(source[offset - 1] ?? '') && /\p{L}/u.test(source[offset + 1] ?? '')
        ? mark
        : ' ',
    );
}

const englishCoverage = new WeakMap<OfflineTts, ReadonlySet<string>>();
const ARTICLE_TOKEN = 'fasarticlea';

/** Unambiguous article contexts only; letters, grades and quoted "a" stay intact. */
export function nativeEnglishPronunciationInput(text: string): string {
  return normalizeNativeEnglish(
    text.replace(
      /\b([Ww]hat|[Ss]uch|[Qq]uite|[Rr]ather)([ \t]+)a(?=[ \t]+\p{L})/gu,
      `$1$2${ARTICLE_TOKEN}`,
    ),
  );
}

/** Word coverage only, not a semantic or pronunciation quality certification. */
export function missingNativeEnglishWords(text: string, lexicon: ReadonlySet<string>): string[] {
  const words =
    normalizeNativeEnglish(text)
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:'[\p{L}\p{M}\p{N}]+)*/gu) ?? [];
  return [
    ...new Set(
      words.filter(
        (word) =>
          word === ARTICLE_TOKEN || (!/^\d+(?:st|nd|rd|th)?$/u.test(word) && !lexicon.has(word)),
      ),
    ),
  ];
}

export function speakOffline(
  tts: OfflineTts,
  text: string,
  sid: number,
  speed: number,
  language?: Language,
) {
  if (!Number.isInteger(sid) || sid < 0 || !Number.isFinite(speed) || speed < 0.5 || speed > 2)
    throw new Error('Invalid voice or speech speed.');
  // Punctuation alone is a boundary, not speech; some models generate noise for it.
  if (!/[\p{L}\p{N}]/u.test(text)) return { samples: new Float32Array(), sampleRate: 24_000 };
  const coverage = language === 'en' ? englishCoverage.get(tts) : undefined;
  const missing = coverage ? missingNativeEnglishWords(text, coverage) : [];
  if (missing.length)
    throw new Error(
      `English pronunciation dictionary does not cover: ${missing.join(', ')}. The complete text was not generated.`,
    );
  const nativeText =
    language === 'en'
      ? coverage
        ? nativeEnglishPronunciationInput(text)
        : normalizeNativeEnglish(text)
      : text;
  if (coverage && nativeText.includes(ARTICLE_TOKEN) && !coverage.has(ARTICLE_TOKEN))
    throw new Error('The English article pronunciation resource is missing. Update FreeAppStore.');
  const audio = tts.generate({
    text: nativeText,
    generationConfig: { sid, speed },
    enableExternalBuffer: false, // Electron's V8 refuses buffers it does not own.
  });
  if (!audio.samples.length || !Number.isFinite(audio.sampleRate) || audio.sampleRate <= 0)
    throw new Error('The voice model could not pronounce this text.');
  return audio;
}

/**
 * As android `KokoroSynthesizer.load`: no dataDir (sherpa-onnx 2.x phonemizes through the lexicons;
 * Mandarin is looked up in lexicon-zh), and the Mandarin number and date rules only for Mandarin,
 * where they would otherwise read digits in English text as Chinese. MeloTTS is a VITS model with
 * one lexicon for Mandarin and English.
 */
export function loadOfflineTts(
  pkg: VoicePackage,
  modelRoot: string,
  language: Language,
  threads: number,
): OfflineTts {
  const sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as {
    OfflineTts: new (config: unknown) => OfflineTts;
  };
  const file = (name: string) => join(modelRoot, name);
  const model =
    pkg.engine === 'melo'
      ? {
          vits: {
            model: file('model.onnx'),
            lexicon: file('lexicon.txt'),
            tokens: file('tokens.txt'),
            dictDir: file('dict'),
          },
        }
      : {
          kokoro: {
            model: file('model.onnx'),
            voices: file('voices.bin'),
            tokens: file('tokens.txt'),
            lexicon: offlineLexicons(pkg, modelRoot, language).join(','),
            dictDir: file('dict'),
          },
        };
  const tts = new sherpa.OfflineTts({
    model: { ...model, numThreads: threads, provider: 'cpu' },
    ruleFsts: language === 'zh' ? pkg.rules.map(file).join(',') : '',
  });
  if (language === 'en' && pkg.engine === 'kokoro') {
    const words = new Set<string>();
    for (const path of offlineLexicons(pkg, modelRoot, language)) {
      for (const line of readFileSync(path, 'utf8').split(/\r?\n/u)) {
        const word = line.trim().split(/\s/u)[0];
        if (word && !word.startsWith('#')) words.add(word.toLowerCase());
      }
    }
    englishCoverage.set(tts, words);
  }
  return tts;
}

/** Pinned build resource; it supplements installed weights without another model download. */
export const ENGLISH_LEXICON = 'lexicon-en-us-cmudict-74790861-kokoro-v1.txt';
/** Phrase-specific polyphones; the original source text is still passed to the model. */
export const MANDARIN_LEXICON = 'lexicon-zh-pronunciation-v1.txt';

export function offlineLexicons(
  pkg: VoicePackage,
  modelRoot: string,
  language: Language,
  resources = speechResources(language === 'zh' ? MANDARIN_LEXICON : ENGLISH_LEXICON),
): string[] {
  const original = ['lexicon-us-en.txt', 'lexicon-zh.txt'].map((name) => join(modelRoot, name));
  if (pkg.engine === 'kokoro' && language === 'zh') {
    const overrides = join(resources, MANDARIN_LEXICON);
    if (!existsSync(overrides))
      throw new Error(
        'The bundled Mandarin pronunciation dictionary is missing. Reinstall or update FreeAppStore.',
      );
    // Longest phrase wins; loaded last so only explicit, reviewed overrides replace originals.
    return [...original, overrides];
  }
  if (pkg.engine !== 'kokoro' || language !== 'en') return original;
  const supplement = join(resources, ENGLISH_LEXICON);
  if (!existsSync(supplement))
    throw new Error(
      'The bundled English pronunciation dictionary is missing. Reinstall or update FreeAppStore.',
    );
  // sherpa loads in order: original entries overwrite the supplement, preserving existing audio.
  return [supplement, ...original];
}

function speechResources(required = ENGLISH_LEXICON): string {
  const packaged = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  // In development Electron's resourcesPath belongs to Electron itself, not this app.
  if (packaged && existsSync(join(packaged, required))) return packaged;
  return fileURLToPath(new URL('../../../resources/', import.meta.url));
}

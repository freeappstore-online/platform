// Actual native original/repaired comparisons, retained for independent listening/alignment.
// A changed waveform is not a pronunciation quality certificate (#1070 / LinguaListen #55).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { AudioBurstCheck } from '../dist/main/audio-quality.js';
import { loadOfflineTts, MANDARIN_LEXICON, speakOffline } from '../dist/main/offline-tts.js';
import { packageById } from '../dist/main/voices.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run native inference on GitHub Actions');
const [modelRoot, output] = process.argv.slice(2);
const repairedOnly = process.argv.includes('--repaired-only');
const pkg = packageById('kokoro@v1.0');
const voice = 'zm_yunxi';
const sid = pkg.voices.indexOf(voice);
assert(sid >= 0);
const sourceLexicon = await readFile(join(modelRoot, 'lexicon-zh.txt'), 'utf8');
assert(!/^够不着\s/mu.test(sourceLexicon), 'Review the correction if upstream now supplies it');
const overrides = await readFile(
  new URL(`../resources/${MANDARIN_LEXICON}`, import.meta.url),
  'utf8',
);
const tokenAlphabet = new Set(
  (await readFile(join(modelRoot, 'tokens.txt'), 'utf8'))
    .split(/\r?\n/u)
    .map((line) => line.split(/\s/u)[0]),
);
for (const token of overrides.trim().split(/\s/u).slice(1))
  assert(tokenAlphabet.has(token), `Mandarin override has unknown model token: ${token}`);

const { OfflineTts } = createRequire(import.meta.url)('sherpa-onnx-node');
const original = repairedOnly
  ? null
  : new OfflineTts({
      model: {
        kokoro: {
          model: join(modelRoot, 'model.onnx'),
          voices: join(modelRoot, 'voices.bin'),
          tokens: join(modelRoot, 'tokens.txt'),
          lexicon: ['lexicon-us-en.txt', 'lexicon-zh.txt']
            .map((name) => join(modelRoot, name))
            .join(','),
          dictDir: join(modelRoot, 'dict'),
        },
        numThreads: 2,
        provider: 'cpu',
      },
      ruleFsts: pkg.rules.map((name) => join(modelRoot, name)).join(','),
    });
const repaired = loadOfflineTts(pkg, modelRoot, 'zh', 2);
await mkdir(output, { recursive: true });
const results = [];
for (const [id, text] of [
  ['reach', '够不着。'],
  ['fox', '她费了很大的劲，却还是够不着。为了排解心中的懊恼，她说道：'],
  ['aesop-fox', '她使尽各种办法去够葡萄，却只是白白累坏了自己，因为她够不着。'],
  ['crow', '到了跟前，他才难过地发现，罐里的水少得可怜，他根本够不着。'],
  ['durative-control', '她看着葡萄，他站着。'],
]) {
  if (repairedOnly && ['reach', 'durative-control'].includes(id)) continue;
  for (const [frontend, tts] of repairedOnly
    ? [['phrase-override', repaired]]
    : [
        ['original', original],
        ['phrase-override', repaired],
      ]) {
    const { samples, sampleRate } = speakOffline(tts, text, sid, 1, 'zh');
    assert.equal(sampleRate, 24_000);
    assert(samples.length > 2400, `${id}: speech too short`);
    new AudioBurstCheck(sampleRate).scan(samples);
    const wav = Buffer.alloc(44 + samples.length * 2);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(samples.length * 2, 40);
    for (let i = 0; i < samples.length; i++) {
      assert(Number.isFinite(samples[i]));
      wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
    }
    const file = `${id}-${frontend}.wav`;
    await writeFile(join(output, file), wav);
    results.push({
      id,
      text,
      frontend,
      file,
      key: `s1-${createHash('sha256').update(text.normalize('NFC').trim()).digest('hex')}`,
      sampleRate,
      duration: samples.length / sampleRate,
      sha256: createHash('sha256').update(wav).digest('hex'),
    });
  }
}
await writeFile(
  join(output, 'manifest.json'),
  `${JSON.stringify(
    {
      platformSourceCommit: process.env.GITHUB_SHA,
      model: pkg.model,
      modelVersion: pkg.version,
      voice,
      speed: 1,
      override: { phrase: '够不着', pinyin: 'gòu bù zháo', lexicon: MANDARIN_LEXICON },
      purpose: 'Original versus repaired native audio; independent pronunciation review required',
      cases: results,
    },
    null,
    2,
  )}\n`,
);
console.log(
  JSON.stringify(
    results.map(({ id, frontend, duration, sha256 }) => ({ id, frontend, duration, sha256 })),
  ),
);

// Public curated fixture only. No account credentials, leases or publication here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AudioBurstCheck, AudioQualityError } from '../dist/main/audio-quality.js';
import { loadOfflineTts, speakOffline } from '../dist/main/offline-tts.js';
import { packageById } from '../dist/main/voices.js';
import { assertCompleteCoverage, fixtureName, selectCases } from './curated-speech-plan.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run native inference on GitHub Actions');
const [modelRoot, language, output] = process.argv.slice(2);
assert(['en', 'zh'].includes(language));
const scope = process.argv[5] || 'curated';
const fixture = JSON.parse(
  await readFile(new URL(`./${fixtureName(scope)}`, import.meta.url), 'utf8'),
);
const selected = selectCases(fixture, language, scope);
const pkg = packageById('kokoro@v1.0');
const voice = language === 'en' ? 'af_heart' : 'zm_yunxi';
const sid = pkg.voices.indexOf(voice);
const tts = loadOfflineTts(pkg, modelRoot, language, 2);
await mkdir(output, { recursive: true });
const results = [];
for (const item of selected) {
  assert.equal(item.model, pkg.model);
  assert.equal(item.modelVersion, pkg.version);
  assert.equal(item.voice, voice);
  assert.equal(item.speed, 1);
  assert.equal(
    item.key,
    `s1-${createHash('sha256').update(item.text.normalize('NFC').trim()).digest('hex')}`,
  );
  let audio;
  try {
    audio = speakOffline(tts, item.text, sid, 1, language);
    new AudioBurstCheck(audio.sampleRate).scan(audio.samples);
  } catch (error) {
    const status = error instanceof AudioQualityError ? 'failed' : 'skipped';
    results.push({ ...item, status, reason: error.message });
    console.log(JSON.stringify({ id: item.id, status, reason: error.message }));
    continue;
  }
  const { samples, sampleRate } = audio;
  const sourcePcm = Buffer.alloc(samples.length * 4);
  let sourcePeak = 0;
  let sourceOvershoot = 0;
  for (let i = 0; i < samples.length; i++) {
    sourcePcm.writeFloatLE(samples[i], i * 4);
    sourcePeak = Math.max(sourcePeak, Math.abs(samples[i]));
    if (Math.abs(samples[i]) > 1) sourceOvershoot++;
  }
  const sourcePcmFile = `${language}-${item.key}.f32`;
  await writeFile(join(output, sourcePcmFile), sourcePcm);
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
  const file = `${language}-${item.key}.wav`;
  await writeFile(join(output, file), wav);
  results.push({
    ...item,
    status: 'rendered',
    sourcePcm: {
      file: sourcePcmFile,
      format: 'f32le',
      channels: 1,
      sampleRate,
      sampleCount: samples.length,
      peakMagnitude: sourcePeak,
      samplesAboveFullScale: sourceOvershoot,
      sha256: createHash('sha256').update(sourcePcm).digest('hex'),
      signalCheck: 'passed',
    },
    file,
    sampleRate,
    duration: samples.length / sampleRate,
    sha256: createHash('sha256').update(wav).digest('hex'),
  });
}
await writeFile(
  join(output, 'manifest.json'),
  JSON.stringify(
    {
      appSourceCommit: fixture.appSourceCommit,
      sourceAudit: fixture.sourceAudit,
      scope,
      expectedCases: selected.length,
      renderedCases: results.filter((item) => item.status === 'rendered').length,
      skippedCases: results.filter((item) => item.status === 'skipped').length,
      failedCases: results.filter((item) => item.status === 'failed').length,
      platformSourceCommit: process.env.GITHUB_SHA,
      language,
      model: pkg.model,
      modelVersion: pkg.version,
      voice,
      speed: 1,
      purpose:
        'Public speech repair diagnostics; requires independent coverage checks and owner publication',
      cases: results,
    },
    null,
    2,
  ),
);

assert(
  !results.some((item) => item.status === 'failed'),
  'Pre-AAC signal check failed; see manifest',
);
if (scope === 'rapunzel-zh-repairs') assertCompleteCoverage(selected, results);

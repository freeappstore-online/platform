// Public curated fixture only. No account credentials, leases or publication here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AudioBurstCheck } from '../dist/main/audio-quality.js';
import { loadOfflineTts, speakOffline } from '../dist/main/offline-tts.js';
import { packageById } from '../dist/main/voices.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run native inference on GitHub Actions');
const [modelRoot, language, output] = process.argv.slice(2);
assert(['en', 'zh'].includes(language));
const fixture = JSON.parse(
  await readFile(new URL('./curated-speech-repair.json', import.meta.url), 'utf8'),
);
const pkg = packageById('kokoro@v1.0');
const voice = language === 'en' ? 'af_heart' : 'zm_yunxi';
const sid = pkg.voices.indexOf(voice);
const tts = loadOfflineTts(pkg, modelRoot, language, 2);
await mkdir(output, { recursive: true });
const results = [];
const repairsOnly = process.argv[5] === 'english-repairs';
const needsRepair = (text) =>
  /\b(?:entreated|imputations|plowlands|dainties|skilfully)\b|\bshoemaker['’]s\b|[—–‐‑…]/u.test(
    text,
  );
for (const item of fixture.cases.filter(
  (item) => item.language === language && (!repairsOnly || needsRepair(item.text)),
)) {
  assert.equal(item.model, pkg.model);
  assert.equal(item.modelVersion, pkg.version);
  assert.equal(item.voice, voice);
  assert.equal(item.speed, 1);
  assert.equal(
    item.key,
    's1-' + createHash('sha256').update(item.text.normalize('NFC').trim()).digest('hex'),
  );
  let audio;
  try {
    audio = speakOffline(tts, item.text, sid, 1, language);
  } catch (error) {
    results.push({ ...item, status: 'skipped', reason: error.message });
    console.log(JSON.stringify({ id: item.id, status: 'skipped', reason: error.message }));
    continue;
  }
  const { samples, sampleRate } = audio;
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
  const file = `${language}-${item.key}.wav`;
  await writeFile(join(output, file), wav);
  results.push({
    ...item,
    status: 'rendered',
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

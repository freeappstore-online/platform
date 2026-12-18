// Real native model regression, executed only on GitHub Actions (#940).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOfflineTts, normalizeNativeEnglish, speakOffline } from '../dist/main/offline-tts.js';
import { packageById } from '../dist/main/voices.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run native inference on GitHub Actions');
const pkg = packageById('kokoro@v1.0');
const tts = loadOfflineTts(pkg, process.argv[2], 'en', 2);
const sid = pkg.voices.indexOf('af_heart');
for (const text of [
  'bookshop',
  'atm',
  'chopsticks',
  'vegetables',
  'parents',
  'congratulations',
  'BOOKSHOP',
  'Congratulations!',
  'grandma',
  'curtains',
  'lived',
  'remembered',
  'devoured',
  'sunbeams',
  'entreated',
  'imputations',
  'plowlands',
  'dainties',
  "shoemaker's",
  'skilfully',
]) {
  const { samples, sampleRate } = speakOffline(tts, text, sid, 1);
  assert.equal(sampleRate, 24_000);
  assert(samples.length > 2400, `${text}: speech too short`);
  let energy = 0;
  for (const sample of samples) {
    assert(Number.isFinite(sample), `${text}: non-finite audio`);
    energy += sample * sample;
  }
  const rms = Math.sqrt(energy / samples.length);
  assert(rms > 0.001, `${text}: silent speech`);
  console.log(JSON.stringify({ text, seconds: samples.length / sampleRate, rms }));
}
assert.throws(() => speakOffline(tts, 'qzxqzxqzxqzx', sid, 1), /could not pronounce/);
assert(speakOffline(tts, 'hello', sid, 1).samples.length > 0, 'model survives genuine OOV');
assert.throws(
  () => speakOffline(tts, 'hello qzxqzxqzxqzx hello', sid, 1, 'en'),
  /dictionary does not cover/,
);
assert(
  speakOffline(tts, 'hello', sid, 1, 'en').samples.length > 0,
  'model survives mixed OOV preflight',
);

// Retain complete public-domain speech for independent coverage checks. A nonempty
// waveform cannot establish that every word was spoken (LinguaListen #46).
if (process.argv[3]) {
  const output = process.argv[3];
  const fixture = JSON.parse(
    await readFile(new URL('./english-story-regression.json', import.meta.url), 'utf8'),
  );
  await mkdir(output, { recursive: true });
  const rendered = [];
  // A controlled temporary frontend dictionary, never an installed model edit.
  const articleRoot = await mkdtemp(join(tmpdir(), 'english-article-'));
  for (const name of await readdir(process.argv[2])) {
    if (name === 'lexicon-us-en.txt') {
      const original = await readFile(join(process.argv[2], name), 'utf8');
      assert(/^a[ \t]+A$/mu.test(original));
      await writeFile(join(articleRoot, name), original.replace(/^a[ \t]+[^\r\n]+/mu, 'a ə'));
    } else await symlink(join(process.argv[2], name), join(articleRoot, name));
  }
  const articleTts = loadOfflineTts(pkg, articleRoot, 'en', 2);
  const probes = [
    fixture.cases.find((item) => item.id === '9').text,
    fixture.cases.find((item) => item.id === '26').text,
    '“Good-day, Little Red-Cap,” said he.',
    fixture.cases.find((item) => item.id === '14').text,
    'sunbeams',
    'entreated',
    'imputations',
    'plowlands',
    'dainties',
    "shoemaker's",
    'skilfully',
  ];
  const cases = [
    ...(process.argv[4] === 'probes'
      ? []
      : fixture.cases.map((item) => ({ ...item, language: 'en' }))),
    {
      id: 'probe-article-stock',
      text: fixture.cases.find((item) => item.id === '34').text,
      language: undefined,
      frontendVariant: 'stock a A (EY)',
      synthesisText: normalizeNativeEnglish(fixture.cases.find((item) => item.id === '34').text),
    },
    {
      id: 'probe-article-schwa',
      text: fixture.cases.find((item) => item.id === '34').text,
      language: undefined,
      synthesisText: normalizeNativeEnglish(fixture.cases.find((item) => item.id === '34').text),
      articleSchwa: true,
      frontendVariant: 'experimental a ə (AH0)',
    },
    {
      id: 'probe-article-context',
      text: fixture.cases.find((item) => item.id === '34').text,
      language: 'en',
      frontendVariant: 'declared-context CMU AH0',
    },
    ...probes.flatMap((text, index) => [
      { id: `probe-${index}-original`, text, language: undefined },
      {
        id: `probe-${index}-ascii`,
        text,
        synthesisText: text.replace(/[‘’]/gu, "'").replace(/[“”]/gu, '"'),
        language: undefined,
      },
      { id: `probe-${index}-normalized`, text, language: 'en' },
    ]),
  ];
  for (const item of cases) {
    let audio;
    try {
      audio = speakOffline(
        item.articleSchwa ? articleTts : tts,
        item.synthesisText ?? item.text,
        sid,
        1,
        item.language,
      );
    } catch (error) {
      if (!String(error.message).includes('dictionary does not cover')) throw error;
      rendered.push({ ...item, status: 'skipped', reason: error.message });
      console.log(JSON.stringify({ id: item.id, status: 'skipped', reason: error.message }));
      continue;
    }
    const { samples, sampleRate } = audio;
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
    await writeFile(join(output, `${item.id}.wav`), wav);
    rendered.push({
      ...item,
      status: 'rendered',
      file: `${item.id}.wav`,
      sampleRate,
      duration: samples.length / sampleRate,
      sha256: createHash('sha256').update(wav).digest('hex'),
    });
  }
  await writeFile(
    join(output, 'manifest.json'),
    JSON.stringify(
      {
        source: fixture.source,
        appSourceCommit: fixture.appSourceCommit,
        platformSourceCommit: process.env.GITHUB_SHA,
        model: 'kokoro',
        modelVersion: 'v1.0',
        voice: 'af_heart',
        speed: 1,
        engine: 'sherpa-onnx-node 2.0.3 with bundled CMUdict supplement',
        purpose:
          'Independent spoken coverage regression; not automatic publication or human review',
        cases: rendered.filter((item) => !item.id.startsWith('probe-')),
        probes: rendered.filter((item) => item.id.startsWith('probe-')),
      },
      null,
      2,
    ),
  );
}

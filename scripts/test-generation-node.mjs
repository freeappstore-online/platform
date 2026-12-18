// Actual native speech and AAC acceptance on Actions (#1076).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkRuntime,
  createNodeRunner,
  ensureModel,
} from '../packages/cli/dist/lib/node/runtime.js';

checkRuntime();
const dir = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), 'fas-native-acceptance-'));
const text = 'A small bird sings. The sun is warm.';
const job = {
  id: 'a'.repeat(64),
  setId: 'native-acceptance',
  key: 'public-fixture',
  model: 'kokoro',
  modelVersion: 'v1.0',
  params: { voice: 'af_heart', speed: 1 },
  input: { text },
  formats: ['audio/mp4'],
  maxBytes: 25_000_000,
  language: 'en',
  catalogue: null,
  leaseToken: 'local-fixture',
  leaseExpiresAt: Date.now() + 15 * 60_000,
};
try {
  await ensureModel(dir, 'kokoro@v1.0');
  const control = new AbortController();
  const runner = await createNodeRunner(dir, { signal: control.signal, mode: 'idle' });
  try {
    const progress = [];
    const result = await runner.generate(job, {
      signal: control.signal,
      onProgress: (p) => progress.push(p.sentence),
    });
    assert.equal(result.file.type, 'audio/mp4');
    assert(result.file.size > 1000 && result.file.size < job.maxBytes);
    assert.deepEqual(progress, [1, 2]);
    assert.equal(result.meta.segments.length, 2);
    assert.equal(result.meta.segments[0][0], 0);
    assert.equal(result.meta.segments.at(-1)[1], text.length);
    assert(result.meta.segments[0][3] < result.meta.segments[1][2]);
    const file = join(dir, 'public-fixture.m4a');
    await writeFile(file, Buffer.from(await result.file.arrayBuffer()));
    const info = JSON.parse(
      execFileSync(
        'ffprobe',
        ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
        { encoding: 'utf8', timeout: 15_000 },
      ),
    );
    const audio = info.streams.find((s) => s.codec_type === 'audio');
    assert.equal(audio.codec_name, 'aac');
    assert.equal(audio.channels, 1);
    const duration = Number(info.format.duration);
    const finalSegmentEnd = result.meta.segments.at(-1)[3];
    // Segment endpoints round to milliseconds; container duration can retain finer precision.
    assert(
      duration + 0.001 >= finalSegmentEnd,
      `${duration}s AAC ends before ${finalSegmentEnd}s speech`,
    );
    const decoded = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-xerror', '-i', file, '-f', 'f32le', '-ac', '1', 'pipe:1'],
      { maxBuffer: 16_000_000, timeout: 30_000 },
    );
    assert(decoded.byteLength > 24_000 * 4);
    let peak = 0;
    for (let i = 0; i < decoded.length; i += 4) {
      const sample = decoded.readFloatLE(i);
      assert(Number.isFinite(sample));
      peak = Math.max(peak, Math.abs(sample));
    }
    assert(peak > 0.01 && peak < 1.5, 'AAC contains finite, non-silent speech');
    console.log(
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        bytes: result.file.size,
        sentences: 2,
        codec: audio.codec_name,
        duration: info.format.duration,
      }),
    );
  } finally {
    control.abort();
    runner.dispose();
  }
  // Stop during native loading/synthesis, not only before generation starts.
  const abort = new AbortController();
  const cancelled = await createNodeRunner(dir, { signal: abort.signal, mode: 'idle' });
  const at = Date.now();
  const timer = setTimeout(() => abort.abort(new Error('Acceptance cancellation')), 250);
  try {
    await assert.rejects(cancelled.generate(job, { signal: abort.signal }));
    assert(Date.now() - at < 10_000, 'Cancellation promptly stops inference');
  } finally {
    clearTimeout(timer);
    cancelled.dispose();
  }
  console.log(
    'Headless generation: pinned model, native speech, timings, playable AAC and cancellation passed.',
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}

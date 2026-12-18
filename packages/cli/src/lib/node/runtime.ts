import { type ChildProcess, fork, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AudioBurstCheck } from './audio-quality.js';
import { type Encoding, NativeRunner, type Speech } from './kokoro.js';
import { installModel } from './model.js';
import { packageById } from './voices.js';

export async function ensureModel(dir: string, id: string): Promise<void> {
  const pkg = packageById(id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await installModel(join(dir, pkg.dir), pkg, () => {});
}
export function checkRuntime(): void {
  const result = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000 });
  if (result.status !== 0)
    throw new Error('Generation requires ffmpeg on PATH. Install it before starting this node.');
}

/** PCM is streamed to a private bounded temporary file; ffmpeg never receives remote arguments. */
export function encodeAac(rate: number, signal?: AbortSignal): Encoding {
  const dir = mkdtempSync(join(tmpdir(), 'fas-node-audio-'));
  const pcm = join(dir, 'input.f32');
  const output = join(dir, 'output.m4a');
  let fd: number | null = openSync(pcm, 'wx', 0o600);
  let bytes = 0;
  const quality = new AudioBurstCheck(rate);
  let child: ChildProcess | undefined;
  const cancel = () => {
    child?.kill('SIGKILL');
    if (fd !== null) {
      closeSync(fd);
      fd = null;
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    write(samples) {
      quality.scan(samples);
      if (signal?.aborted) throw new Error('Generation stopped');
      bytes += samples.byteLength;
      if (bytes > 512 * 1024 * 1024) throw new Error('PCM resource limit exceeded');
      if (fd === null) throw new Error('Encoder closed');
      const buffer = Buffer.allocUnsafe(samples.byteLength);
      for (let i = 0; i < samples.length; i++) buffer.writeFloatLE(samples[i]!, i * 4);
      writeSync(fd, buffer);
    },
    async finish() {
      if (fd !== null) {
        closeSync(fd);
        fd = null;
      }
      try {
        await new Promise<void>((resolve, reject) => {
          child = spawn(
            'ffmpeg',
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-nostdin',
              '-f',
              'f32le',
              '-ar',
              String(rate),
              '-ac',
              '1',
              '-i',
              pcm,
              '-threads',
              '1',
              '-c:a',
              'aac',
              '-b:a',
              '64000',
              '-movflags',
              '+faststart',
              output,
            ],
            { stdio: 'ignore', signal, timeout: 120000 },
          );
          child.once('error', reject);
          child.once('exit', (code) =>
            code === 0 ? resolve() : reject(new Error('AAC encoding failed')),
          );
        });
        if (statSync(output).size > 25_000_000)
          throw new Error('Encoded audio exceeds upload limit');
        return new Uint8Array(readFileSync(output));
      } finally {
        cancel();
      }
    },
    cancel,
  };
}

export async function createNodeRunner(
  dir: string,
  options: { signal?: AbortSignal; mode?: 'idle' | 'low' } = {},
): Promise<NativeRunner> {
  let child: ReturnType<typeof fork> | undefined;
  let sequence = 0;
  const dispose = () => {
    child?.kill('SIGKILL');
    child = undefined;
    options.signal?.removeEventListener('abort', dispose);
  };
  options.signal?.addEventListener('abort', dispose, { once: true });
  return new NativeRunner({
    bitrate: 64000,
    rest: (ms) => (options.mode === 'low' ? ms * 3 : 0),
    encode: (rate) => encodeAac(rate, options.signal),
    dispose,
    say(pkg, text, sid, speed, language) {
      if (options.signal?.aborted) return Promise.reject(new Error('Generation stopped'));
      child ??= fork(new URL('./tts-child.js', import.meta.url), [dir], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'advanced',
        execArgv: [],
      });
      const process = child;
      const id = ++sequence;
      return new Promise<Speech>((resolve, reject) => {
        const cleanup = () => {
          process.off('message', message);
          process.off('exit', exited);
          process.off('error', exited);
          clearTimeout(timer);
        };
        const exited = () => {
          cleanup();
          child = undefined;
          reject(new Error('Speech process stopped'));
        };
        const message = (data: unknown) => {
          const result = data as Speech & { id: number; error?: boolean };
          if (result.id !== id) return;
          cleanup();
          result.error
            ? reject(new Error('Speech model could not generate this sentence'))
            : resolve(result);
        };
        const timer = setTimeout(() => {
          process.kill('SIGKILL');
          exited();
        }, 5 * 60_000);
        process.on('message', message);
        process.once('exit', exited);
        process.once('error', exited);
        process.send({ id, pkg, text, sid, speed, language });
      });
    },
  });
}

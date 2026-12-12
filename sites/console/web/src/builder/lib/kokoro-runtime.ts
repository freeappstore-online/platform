/** Kokoro 1.2.1's model adapter, used only inside the explicitly loaded worker. */
import {
  AutoTokenizer,
  env as transformersEnv,
  RawAudio,
  StyleTextToSpeech2Model,
  Tensor,
} from '@huggingface/transformers';
import { env as kokoroEnv, KokoroTTS } from 'kokoro-js';
import {
  KOKORO_MAX_CHARS,
  KOKORO_MAX_SAMPLES,
  KOKORO_MODEL,
  KOKORO_REVISION,
  KOKORO_SAMPLE_RATE,
  type KokoroDevice,
  type KokoroReply,
  type KokoroRequest,
  type KokoroVoice,
} from './kokoro-protocol';

const VOICE_BYTES = 510 * 256 * Float32Array.BYTES_PER_ELEMENT;
const voiceStyles = new Map<string, Float32Array>();
/** Pin voices too: upstream kokoro-js 1.2.1 otherwise fetches resolve/main. */
function decodeStyles(bytes: ArrayBuffer): Float32Array {
  if (bytes.byteLength < VOICE_BYTES || bytes.byteLength > 1024 * 1024 || bytes.byteLength % 4)
    throw new Error('Invalid voice file');
  const result = new Float32Array(bytes);
  if (result.some((sample) => !Number.isFinite(sample))) throw new Error('Invalid voice styles');
  return result;
}
async function styles(voice: string): Promise<Float32Array> {
  const previous = voiceStyles.get(voice);
  if (previous) return previous;
  const url = `https://huggingface.co/${KOKORO_MODEL}/resolve/${KOKORO_REVISION}/voices/${voice}.bin`;
  let cache: Cache | undefined;
  try {
    cache = await caches.open(`vibecode-kokoro-voices-${KOKORO_REVISION}`);
  } catch {
    /* Storage is optional. */
  }
  try {
    const cached = await cache?.match(url);
    if (cached) {
      const result = decodeStyles(await cached.arrayBuffer());
      voiceStyles.set(voice, result);
      return result;
    }
  } catch {
    // An unavailable or corrupt cache cannot permanently prevent local speech.
    try {
      await cache?.delete(url);
    } catch {
      /* Fetch the pinned public source. */
    }
  }
  const response = await fetch(url, { credentials: 'omit' });
  if (!response.ok) throw new Error('Voice download failed');
  const size = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(size) && size > 1024 * 1024) throw new Error('Voice file is too large');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty voice response');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 1024 * 1024) {
        void reader.cancel().catch(() => {});
        throw new Error('Voice file is too large');
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const result = decodeStyles(bytes.buffer);
  try {
    await cache?.put(
      url,
      new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }),
    );
  } catch {
    /* Speech works without persistent cache. */
  }
  voiceStyles.set(voice, result);
  return result;
}

/** Public extension point, equivalent to upstream Apache-2.0 generate_from_ids:
 * https://github.com/hexgrad/kokoro/blob/main/kokoro.js/src/kokoro.js
 * Only voice loading differs, to use the same immutable revision as the model. */
class PinnedKokoro extends KokoroTTS {
  override async generate_from_ids(
    input_ids: Tensor,
    { voice = 'af_heart', speed = 1 }: { voice?: keyof KokoroTTS['voices']; speed?: number } = {},
  ): Promise<RawAudio> {
    if (!Object.hasOwn(this.voices, voice)) throw new Error('Unsupported English voice');
    const tokens = input_ids.dims.at(-1) ?? 0;
    // Upstream generate tokenizes with truncation at512. Reject that boundary
    // rather than returning speech with an unknowably truncated ending.
    if (!Number.isSafeInteger(tokens) || tokens < 3 || tokens >= 512)
      throw new Error('Split this sentence into shorter pieces');
    const offset = 256 * Math.min(tokens - 2, 509);
    const style = (await styles(voice)).slice(offset, offset + 256);
    const result = await this.model({
      input_ids,
      style: new Tensor('float32', style, [1, 256]),
      speed: new Tensor('float32', [speed], [1]),
    });
    return new RawAudio(result.waveform.data as Float32Array, KOKORO_SAMPLE_RATE);
  }
}

export interface KokoroWorkerScope {
  onmessage: ((event: MessageEvent<KokoroRequest>) => void) | null;
  postMessage(message: KokoroReply, transfer?: Transferable[]): void;
}
export interface KokoroRuntimeOptions {
  wasmPaths: { wasm: string; mjs: string };
}
/** Main-thread cancellation terminates this worker, including downloads and inference. */
export function serveKokoroVoiceWorker(
  scope: KokoroWorkerScope,
  options: KokoroRuntimeOptions,
): void {
  kokoroEnv.wasmPaths = options.wasmPaths;
  transformersEnv.allowLocalModels = false;
  if (transformersEnv.backends.onnx.wasm) {
    transformersEnv.backends.onnx.wasm.numThreads = 1;
    transformersEnv.backends.onnx.wasm.proxy = false;
  }
  let model: PinnedKokoro | null = null;
  let device: KokoroDevice | null = null;
  let busy = false;
  scope.onmessage = ({ data }) => {
    if (!data || !Number.isSafeInteger(data.id) || data.id <= 0) return;
    const id = data.id;
    if (busy) {
      scope.postMessage({ type: 'error', id, message: 'The local voice worker is busy.' });
      return;
    }
    busy = true;
    void (async () => {
      if (data.type === 'load') {
        if (data.device !== 'webgpu' && data.device !== 'wasm') throw new Error('Invalid compute');
        if (model && device !== data.device) throw new Error('Reload worker to change compute');
        if (!model) {
          scope.postMessage({ type: 'progress', id, progress: null });
          let weightProgress = 0;
          const progress_callback = (value: {
            status?: string;
            file?: string;
            progress?: number;
            loaded?: number;
            total?: number;
          }) => {
            // Tokenizer/config files finish before weights; never label them100% of the model.
            if (
              value.status !== 'progress' ||
              typeof value.file !== 'string' ||
              !value.file.endsWith('.onnx')
            )
              return;
            const ratio =
              typeof value.loaded === 'number' && typeof value.total === 'number' && value.total > 0
                ? value.loaded / value.total
                : typeof value.progress === 'number'
                  ? value.progress / 100
                  : Number.NaN;
            if (!Number.isFinite(ratio)) return;
            weightProgress = Math.max(weightProgress, Math.max(0, Math.min(0.99, ratio)));
            scope.postMessage({ type: 'progress', id, progress: weightProgress });
          };
          // from_pretrained on kokoro-js drops revision. Construct its public adapter
          // explicitly so both tokenizer and ONNX weights are immutable.
          const [weights, tokenizer] = await Promise.all([
            StyleTextToSpeech2Model.from_pretrained(KOKORO_MODEL, {
              revision: KOKORO_REVISION,
              dtype: data.device === 'webgpu' ? 'fp32' : 'q8',
              device: data.device,
              progress_callback,
            }),
            AutoTokenizer.from_pretrained(KOKORO_MODEL, {
              revision: KOKORO_REVISION,
              progress_callback,
            }),
          ]);
          model = new PinnedKokoro(weights, tokenizer);
          device = data.device;
        }
        const voices: KokoroVoice[] = Object.entries(model.voices).map(([id, voice]) => ({
          id,
          name: voice.name,
          language: voice.language,
        }));
        scope.postMessage({ type: 'ready', id, device: device!, voices });
      } else if (data.type === 'synthesize') {
        if (
          !model ||
          typeof data.text !== 'string' ||
          !data.text.trim() ||
          data.text.length > KOKORO_MAX_CHARS ||
          typeof data.voice !== 'string' ||
          !Object.hasOwn(model.voices, data.voice)
        )
          throw new Error('Invalid synthesis request');
        const result = await model.generate(data.text, {
          voice: data.voice as keyof KokoroTTS['voices'],
        });
        const audio = new Float32Array(result.audio);
        if (
          result.sampling_rate !== KOKORO_SAMPLE_RATE ||
          !audio.length ||
          audio.length > KOKORO_MAX_SAMPLES ||
          audio.some((sample) => !Number.isFinite(sample))
        )
          throw new Error('Invalid generated audio');
        scope.postMessage({ type: 'audio', id, audio, sampleRate: result.sampling_rate }, [
          audio.buffer,
        ]);
      } else throw new Error('Unknown request');
    })()
      .catch(() => {
        scope.postMessage({
          type: 'error',
          id,
          message:
            data.type === 'load'
              ? 'Kokoro could not load on this device. Choose another compute option or voice mode.'
              : 'Kokoro could not generate this sentence.',
        });
      })
      .finally(() => {
        busy = false;
      });
  };
}

import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  weights: vi.fn(),
  tokenizer: vi.fn(),
  fetch: vi.fn(),
  tokenCount: 8,
  environment: {
    allowLocalModels: true,
    backends: { onnx: { wasm: { numThreads: 4, proxy: true } } },
  },
  kokoroEnv: { wasmPaths: {} },
}));
vi.mock('@huggingface/transformers', () => ({
  env: mocks.environment,
  AutoTokenizer: { from_pretrained: mocks.tokenizer },
  StyleTextToSpeech2Model: { from_pretrained: mocks.weights },
  Tensor: class {
    type: string;
    data: unknown;
    dims: number[];
    constructor(type: string, data: unknown, dims: number[]) {
      this.type = type;
      this.data = data;
      this.dims = dims;
    }
  },
  RawAudio: class {
    audio: Float32Array;
    sampling_rate: number;
    constructor(audio: Float32Array, sampling_rate: number) {
      this.audio = audio;
      this.sampling_rate = sampling_rate;
    }
  },
}));
vi.mock('kokoro-js', () => ({
  env: mocks.kokoroEnv,
  KokoroTTS: class {
    voices = { af_heart: { name: 'Heart', language: 'en-us' } };
    model: (...args: unknown[]) => unknown;
    tokenizer: unknown;
    constructor(model: (...args: unknown[]) => unknown, tokenizer: unknown) {
      this.model = model;
      this.tokenizer = tokenizer;
    }
    async generate(_text: string, options: unknown) {
      return (this as any).generate_from_ids({ dims: [1, mocks.tokenCount] }, options);
    }
  },
}));
import { serveKokoroVoiceWorker, type KokoroWorkerScope } from './kokoro-runtime';
import {
  KOKORO_MODEL,
  KOKORO_REVISION,
  type KokoroReply,
  type KokoroRequest,
} from './kokoro-protocol';
function fixture() {
  const sent: KokoroReply[] = [];
  const scope: KokoroWorkerScope = {
    onmessage: null,
    postMessage(message) {
      sent.push(message);
    },
  };
  serveKokoroVoiceWorker(scope, {
    wasmPaths: { wasm: '/app/assets/runtime.wasm', mjs: '/app/assets/runtime.mjs' },
  });
  const send = async (request: KokoroRequest) => {
    scope.onmessage!({ data: request } as MessageEvent<KokoroRequest>);
    await vi.waitFor(() =>
      expect(sent.some((message) => message.id === request.id && message.type !== 'progress')).toBe(
        true,
      ),
    );
  };
  return { scope, sent, send };
}
beforeEach(() => {
  mocks.tokenCount = 8;
  mocks.weights
    .mockReset()
    .mockResolvedValue(async () => ({ waveform: { data: new Float32Array([0.1, -0.2]) } }));
  mocks.tokenizer.mockReset().mockResolvedValue({});
  mocks.fetch
    .mockReset()
    .mockResolvedValue(new Response(new Float32Array(510 * 256).fill(0.1).buffer));
  vi.stubGlobal('fetch', mocks.fetch);
  vi.stubGlobal('caches', {
    open: async () => {
      throw new Error('Storage unavailable');
    },
  });
});
describe('pinned local Kokoro runtime', () => {
  it('makes no model request on setup and pins both tokenizer and weights on explicit load', async () => {
    const { send, sent } = fixture();
    expect(mocks.weights).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    await send({ type: 'load', id: 1, device: 'wasm' });
    expect(mocks.weights).toHaveBeenCalledWith(
      KOKORO_MODEL,
      expect.objectContaining({ revision: KOKORO_REVISION, device: 'wasm', dtype: 'q8' }),
    );
    expect(mocks.tokenizer).toHaveBeenCalledWith(
      KOKORO_MODEL,
      expect.objectContaining({ revision: KOKORO_REVISION }),
    );
    expect(mocks.environment.backends.onnx.wasm).toMatchObject({ numThreads: 1, proxy: false });
    expect(sent.at(-1)).toMatchObject({
      type: 'ready',
      device: 'wasm',
      voices: [{ id: 'af_heart' }],
    });
  });
  it('does not mistake tokenizer progress for a complete model download', async () => {
    mocks.tokenizer.mockImplementationOnce(async (_model, options) => {
      options.progress_callback({ status: 'progress', file: 'tokenizer.json', progress: 100 });
      return {};
    });
    mocks.weights.mockImplementationOnce(async (_model, options) => {
      options.progress_callback({ status: 'progress', file: 'config.json', progress: 100 });
      options.progress_callback({
        status: 'progress',
        file: 'onnx/model_quantized.onnx',
        loaded: 50,
        total: 100,
      });
      options.progress_callback({
        status: 'progress',
        file: 'onnx/model_quantized.onnx',
        progress: 100,
      });
      return async () => ({ waveform: { data: new Float32Array([0.1]) } });
    });
    const { send, sent } = fixture();
    await send({ type: 'load', id: 1, device: 'wasm' });
    expect(
      sent.filter((reply) => reply.type === 'progress').map((reply) => reply.progress),
    ).toEqual([null, 0.5, 0.99]);
    expect(sent.at(-1)).toMatchObject({ type: 'ready' });
  });
  it('loads pinned voice styles without credentials and keeps the loaded model warm', async () => {
    const { send, sent } = fixture();
    await send({ type: 'load', id: 1, device: 'wasm' });
    await send({ type: 'synthesize', id: 2, text: 'Hello.', voice: 'af_heart' });
    expect(mocks.fetch).toHaveBeenCalledWith(
      `https://huggingface.co/${KOKORO_MODEL}/resolve/${KOKORO_REVISION}/voices/af_heart.bin`,
      { credentials: 'omit' },
    );
    expect(sent.at(-1)).toMatchObject({ type: 'audio', sampleRate: 24000 });
    await send({ type: 'synthesize', id: 3, text: 'Again.', voice: 'af_heart' });
    expect(mocks.weights).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
  it('fails WebGPU loading without starting a second WASM download', async () => {
    mocks.weights.mockRejectedValue(new Error('GPU unavailable'));
    const { send, sent } = fixture();
    await send({ type: 'load', id: 1, device: 'webgpu' });
    expect(sent.at(-1)).toMatchObject({ type: 'error', id: 1 });
    expect(mocks.weights).toHaveBeenCalledTimes(1);
    expect(mocks.weights).toHaveBeenCalledWith(
      KOKORO_MODEL,
      expect.objectContaining({ device: 'webgpu', dtype: 'fp32' }),
    );
  });
  it('rejects input before a load and rejects the tokenizer truncation boundary', async () => {
    const { send, sent } = fixture();
    await send({ type: 'synthesize', id: 1, text: 'Hello.', voice: 'af_heart' });
    expect(sent.at(-1)).toMatchObject({ type: 'error' });
    expect(mocks.weights).not.toHaveBeenCalled();
    await send({ type: 'load', id: 2, device: 'wasm' });
    mocks.tokenCount = 512;
    await send({ type: 'synthesize', id: 3, text: 'A difficult sentence.', voice: 'af_heart' });
    expect(sent.at(-1)).toMatchObject({ type: 'error', id: 3 });
  });
});

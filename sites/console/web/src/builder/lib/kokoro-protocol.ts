/** Shared local-speech messages. No model runtime is imported by the UI. */
export type KokoroDevice = 'webgpu' | 'wasm';
export interface KokoroVoice {
  id: string;
  name: string;
  language: string;
}
export type KokoroRequest =
  | { type: 'load'; id: number; device: KokoroDevice }
  | { type: 'synthesize'; id: number; text: string; voice: string };
export type KokoroReply =
  | { type: 'progress'; id: number; progress: number | null }
  | { type: 'ready'; id: number; device: KokoroDevice; voices: KokoroVoice[] }
  | { type: 'audio'; id: number; audio: Float32Array; sampleRate: number }
  | { type: 'error'; id: number; message: string };
export const KOKORO_MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
/** Immutable model/tokenizer/voice revision, verified against the model Hub API. */
export const KOKORO_REVISION = '1939ad2a8e416c0acfeecc08a694d14ef25f2231';
export const KOKORO_SAMPLE_RATE = 24_000;
export const KOKORO_MAX_CHARS = 1000;
export const KOKORO_MAX_SAMPLES = KOKORO_SAMPLE_RATE * 90;

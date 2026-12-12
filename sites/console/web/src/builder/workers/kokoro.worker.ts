// Loaded only after the creator explicitly chooses Download / Load in voice settings.
import { serveKokoroVoiceWorker, type KokoroWorkerScope } from '../lib/kokoro-runtime';

serveKokoroVoiceWorker(globalThis as unknown as KokoroWorkerScope, {
  wasmPaths: {
    wasm: new URL(
      '../../../node_modules/@huggingface/transformers/dist/ort-wasm-simd-threaded.jsep.wasm',
      import.meta.url,
    ).href,
    mjs: new URL(
      '../../../node_modules/@huggingface/transformers/dist/ort-wasm-simd-threaded.jsep.mjs',
      import.meta.url,
    ).href,
  },
});

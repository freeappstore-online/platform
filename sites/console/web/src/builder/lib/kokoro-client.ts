import {
  KOKORO_MAX_CHARS,
  KOKORO_MAX_SAMPLES,
  KOKORO_SAMPLE_RATE,
  type KokoroDevice,
  type KokoroReply,
  type KokoroRequest,
  type KokoroVoice,
} from './kokoro-protocol';
export type { KokoroDevice, KokoroVoice } from './kokoro-protocol';
export interface KokoroState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  device: KokoroDevice | null;
  progress: number | null;
  message?: string;
  voices: KokoroVoice[];
}
export interface KokoroAudio {
  audio: Float32Array;
  sampleRate: number;
}
export interface KokoroLoaded {
  device: KokoroDevice;
  voices: KokoroVoice[];
}
export interface KokoroClient {
  readonly state: KokoroState;
  readonly ready: boolean;
  readonly busy: boolean;
  load(device: KokoroDevice): Promise<KokoroLoaded>;
  synthesize(text: string, voice: string, signal?: AbortSignal): Promise<KokoroAudio>;
  cancel(): void;
  dispose(): void;
}
interface WorkerLike {
  onmessage: ((event: MessageEvent<KokoroReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
  postMessage(message: KokoroRequest): void;
  terminate(): void;
}
interface Pending {
  id: number;
  type: 'load' | 'synthesize';
  resolve: (value: KokoroLoaded | KokoroAudio) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}
const idle = (): KokoroState => ({ status: 'idle', device: null, progress: null, voices: [] });
const stopped = () =>
  new DOMException('Local voice stopped. Load Kokoro again to resume.', 'AbortError');
/** No worker, runtime or model request is created until an explicit load(). */
export function createKokoroClient(
  options: { onState?: (state: KokoroState) => void; workerFactory?: () => WorkerLike } = {},
): KokoroClient {
  let state = idle();
  let worker: WorkerLike | null = null;
  let pending: Pending | null = null;
  let sequence = 0;
  const update = (next: KokoroState) => {
    state = next;
    options.onState?.(state);
  };
  const terminate = () => {
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
      worker = null;
    }
  };
  const fail = (message: string) => {
    const previous = pending;
    pending = null;
    previous?.cleanup();
    terminate();
    update({ status: 'error', device: state.device, progress: null, voices: [], message });
    previous?.reject(new Error(message));
  };
  const cancel = () => {
    if (!pending) return; // Finished playback keeps the model warm.
    const previous = pending;
    pending = null;
    previous.cleanup();
    terminate();
    update(idle());
    previous.reject(stopped());
  };
  const ensureWorker = () => {
    if (worker) return worker;
    const next: WorkerLike =
      options.workerFactory?.() ??
      new Worker(new URL('../workers/kokoro.worker.ts', import.meta.url), {
        type: 'module',
        name: 'vibecode-kokoro',
      });
    worker = next;
    next.onmessage = ({ data }) => {
      if (worker !== next || !pending || data?.id !== pending.id) return;
      if (data.type === 'progress' && pending.type === 'load') {
        const progress =
          typeof data.progress === 'number' && Number.isFinite(data.progress)
            ? Math.max(0, Math.min(1, data.progress))
            : null;
        update({ ...state, progress });
        return;
      }
      if (data.type === 'error') {
        fail(
          pending.type === 'load'
            ? 'Kokoro could not load. Retry or choose another compute option or voice mode.'
            : 'Kokoro could not generate this sentence. Reload it or choose another voice mode.',
        );
        return;
      }
      const previous = pending;
      if (data.type === 'ready' && previous.type === 'load') {
        if (data.device !== state.device || !Array.isArray(data.voices) || !data.voices.length) {
          fail('Kokoro returned an invalid model response. Reload it.');
          return;
        }
        const voices = data.voices
          .filter(
            (voice) =>
              typeof voice.id === 'string' &&
              /^[ab][fm]_[a-z]+$/.test(voice.id) &&
              typeof voice.name === 'string' &&
              typeof voice.language === 'string',
          )
          .slice(0, 40);
        if (!voices.length) {
          fail('Kokoro returned no supported English voices.');
          return;
        }
        pending = null;
        previous.cleanup();
        update({ status: 'ready', device: data.device, progress: 1, voices });
        previous.resolve({ device: data.device, voices });
      } else if (data.type === 'audio' && previous.type === 'synthesize') {
        if (
          !(data.audio instanceof Float32Array) ||
          data.sampleRate !== KOKORO_SAMPLE_RATE ||
          !data.audio.length ||
          data.audio.length > KOKORO_MAX_SAMPLES ||
          data.audio.some((sample) => !Number.isFinite(sample))
        ) {
          fail('Kokoro returned invalid audio. Reload it or choose another voice mode.');
          return;
        }
        pending = null;
        previous.cleanup();
        previous.resolve({ audio: data.audio, sampleRate: data.sampleRate });
      }
    };
    next.onerror = (event) => {
      event.preventDefault?.();
      if (worker === next)
        fail(
          'The local voice worker stopped. It may need more memory; try another compute option or voice mode.',
        );
    };
    next.onmessageerror = () => {
      if (worker === next)
        fail('The local voice worker returned an unreadable response. Reload it.');
    };
    return next;
  };
  const request = <T extends KokoroLoaded | KokoroAudio>(
    message: KokoroRequest,
    signal?: AbortSignal,
  ): Promise<T> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(stopped());
        return;
      }
      const aborted = () => cancel();
      const timer = setTimeout(
        () =>
          fail(
            message.type === 'load'
              ? 'Kokoro loading timed out. Check the connection, then retry.'
              : 'This device took too long to generate local speech. Choose another voice mode.',
          ),
        message.type === 'load' ? 10 * 60_000 : 60_000,
      );
      pending = {
        id: message.id,
        type: message.type === 'load' ? 'load' : 'synthesize',
        resolve: (value) => resolve(value as T),
        reject,
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', aborted);
        },
      };
      signal?.addEventListener('abort', aborted, { once: true });
      try {
        ensureWorker().postMessage(message);
      } catch {
        fail('The local voice worker could not start. Choose another voice mode.');
      }
    });
  return {
    get state() {
      return state;
    },
    get ready() {
      return state.status === 'ready' && !!worker;
    },
    get busy() {
      return !!pending;
    },
    load(device) {
      if (device !== 'webgpu' && device !== 'wasm')
        return Promise.reject(new Error('Choose WebGPU or WebAssembly.'));
      if (state.status === 'ready' && state.device === device && worker && !pending)
        return Promise.resolve({ device, voices: state.voices });
      cancel();
      terminate();
      update({ status: 'loading', device, progress: null, voices: [] });
      return request<KokoroLoaded>({ type: 'load', id: ++sequence, device });
    },
    synthesize(text, voice, signal) {
      if (pending) return Promise.reject(new Error('Kokoro is already loading or speaking.'));
      if (state.status !== 'ready' || !worker)
        return Promise.reject(new Error('Load Kokoro in Settings before playing local voice.'));
      if (
        !text.trim() ||
        text.length > KOKORO_MAX_CHARS ||
        !state.voices.some((entry) => entry.id === voice)
      )
        return Promise.reject(
          new Error('Use a supported voice and a sentence up to 1,000 characters.'),
        );
      return request<KokoroAudio>({ type: 'synthesize', id: ++sequence, text, voice }, signal);
    },
    cancel,
    dispose() {
      cancel();
      terminate();
      update(idle());
    },
  };
}

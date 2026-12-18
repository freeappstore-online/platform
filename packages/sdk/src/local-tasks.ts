/** Opt-in, desktop-held tasks. No network or model connection is opened by this module. */

export type { LocalTaskQueueClient, LocalTaskQueueOptions } from './local-task-queue.js';
export { exposeLocalTaskQueue } from './local-task-queue.js';

export interface TranslationInput {
  /** Reuse an ID to make submission idempotent. Different input with the same ID is rejected. */
  id?: string;
  sentences: string[];
  sourceLanguage: string;
  targetLanguage: string;
}
export type LocalTaskAction = 'pause' | 'resume' | 'cancel' | 'retry' | 'remove';
export interface LocalTask extends TranslationInput {
  id: string;
  appId: string;
  status: 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  /** Translation at each corresponding source index; a partial array while work proceeds. */
  result: string[];
  createdAt: number;
  updatedAt: number;
  error?: string;
}
export interface LocalTaskClient {
  readonly available: boolean;
  translate(input: TranslationInput): Promise<LocalTask>;
  list(): Promise<LocalTask[]>;
  get(id: string): Promise<LocalTask>;
  action(id: string, action: LocalTaskAction): Promise<LocalTask | null>;
}
interface Channel {
  request(method: string, payload?: unknown): Promise<unknown>;
}
/** Requires an app window in FreeAppStore Desktop with Local AI permission in Home. */
export function createLocalTasks(): LocalTaskClient {
  const channel = (globalThis as { fasLocalTasks?: Channel }).fasLocalTasks;
  const request = async <T>(method: string, payload?: unknown): Promise<T> => {
    if (!channel) throw new Error('Open this app in FreeAppStore Desktop to use local AI tasks');
    return (await channel.request(method, payload)) as T;
  };
  return {
    available: !!channel,
    translate: (input) => request<LocalTask>('translate', input),
    list: () => request<LocalTask[]>('list'),
    get: (id) => request<LocalTask>('get', { id }),
    action: (id, action) => request<LocalTask | null>('action', { id, action }),
  };
}
/** Split with the platform's locale-aware segmenter and preserve source text, including spacing. */
export function splitSentences(text: string, locale?: string): string[] {
  if (typeof text !== 'string') throw new Error('Source text must be a string');
  if (!text.trim()) return [];
  if (typeof Intl.Segmenter !== 'function')
    throw new Error('This runtime requires Intl.Segmenter; provide explicit source sentences');
  const segments = [...new Intl.Segmenter(locale, { granularity: 'sentence' }).segment(text)].map(
    (item) => item.segment,
  );
  // Segmenter may return a whitespace-only segment. Keep it attached to its neighbour.
  const sentences: string[] = [];
  let prefix = '';
  for (const segment of segments) {
    if (!segment.trim()) {
      if (sentences.length) sentences[sentences.length - 1] += segment;
      else prefix += segment;
    } else {
      sentences.push(prefix + segment);
      prefix = '';
    }
  }
  return sentences;
}

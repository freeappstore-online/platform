import { type BridgeStatus, exposeTools } from './bridge.js';
import type { LocalTask, LocalTaskClient, TranslationInput } from './local-tasks.js';
import { openFasDatabase } from './persist/database.js';

export interface LocalTaskQueueOptions {
  appId: string;
  /** Explicit user activation. Defaults to false. */
  enabled?: boolean;
  onStatus?: (status: BridgeStatus) => void;
}
export interface LocalTaskQueueClient extends LocalTaskClient {
  readonly status: BridgeStatus;
  setEnabled(enabled: boolean): void;
  close(): void;
}
interface StoredTask {
  task: LocalTask;
  workerId?: string;
  claimToken?: string;
}
interface WorkerUpdate {
  workerId: string;
  id: string;
  claimToken: string;
  result: string[];
  error?: 'model_failed' | 'result_limit';
}
const ID = /^[A-Za-z0-9._-]{1,100}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const statuses = ['queued', 'running', 'paused', 'completed', 'failed', 'cancelled'];
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
function translation(value: TranslationInput): TranslationInput {
  if (
    !value ||
    !Array.isArray(value.sentences) ||
    value.sentences.length < 1 ||
    value.sentences.length > 500 ||
    value.sentences.some((s) => typeof s !== 'string' || !s.trim() || s.length > 4000) ||
    value.sentences.join('').length > 200_000
  )
    throw new Error('Provide 1–500 sentences, at most 4,000 characters each and 200,000 total');
  for (const language of [value.sourceLanguage, value.targetLanguage])
    if (typeof language !== 'string' || !/^[A-Za-z][A-Za-z0-9 -]{0,63}$/.test(language))
      throw new Error('Invalid translation language');
  if (value.id !== undefined && !validId(value.id)) throw new Error('Invalid local task ID');
  return {
    ...(value.id ? { id: value.id } : {}),
    sentences: [...value.sentences],
    sourceLanguage: value.sourceLanguage,
    targetLanguage: value.targetLanguage,
  };
}
function validate(row: StoredTask, appId: string): void {
  if (!row?.task) throw new Error('Invalid saved local task');
  const task = row.task;
  translation(task);
  if (
    !validId(task.id) ||
    task.appId !== appId ||
    !statuses.includes(task.status) ||
    !Array.isArray(task.result) ||
    task.result.length > task.sentences.length ||
    task.result.some((s) => typeof s !== 'string' || !s.trim() || s.length > 16_000) ||
    (task.status === 'completed' && task.result.length !== task.sentences.length) ||
    !Number.isFinite(task.createdAt) ||
    !Number.isFinite(task.updatedAt) ||
    (row.workerId !== undefined && !validId(row.workerId)) ||
    (row.claimToken !== undefined && !validId(row.claimToken)) ||
    !!row.workerId !== !!row.claimToken ||
    (task.error !== undefined && (typeof task.error !== 'string' || task.error.length > 500))
  )
    throw new Error('Invalid saved local task');
  if (bytes(row) > 700_000)
    throw new Error('Task exceeds the local bridge size limit; split the story into smaller tasks');
}

/** Durable app-local queue offered to an explicitly activated local CLI worker. */
export function exposeLocalTaskQueue(options: LocalTaskQueueOptions): LocalTaskQueueClient {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(options.appId)) throw new Error('Invalid app ID');
  let enabled = options.enabled ?? false;
  let closed = false;
  let database: ReturnType<typeof openFasDatabase> | undefined;
  const open = async () => {
    if (closed) throw new Error('Local task queue is closed');
    database ??= openFasDatabase({
      namespace: options.appId,
      suffix: ':local-task-queue',
      version: 1,
      stores: ['tasks'],
    });
    const result = await database;
    if (!result.ok) {
      database = undefined;
      throw new Error('Local task storage is unavailable; existing data has been preserved');
    }
    return result.value;
  };
  const read = async (): Promise<StoredTask[]> => {
    const db = await open();
    const rows = (await db.getAll('tasks')) as StoredTask[];
    for (const row of rows) validate(row, options.appId);
    if (rows.length > 100 || bytes(rows) > 20_000_000)
      throw new Error('Local task queue exceeds its storage limit');
    return rows;
  };
  const mutate = async <T>(
    operation: (rows: Map<string, StoredTask>) => T,
    worker = false,
  ): Promise<T> => {
    const db = await open();
    const tx = db.transaction('tasks', 'readwrite');
    try {
      const saved = (await tx.store.getAll()) as StoredTask[];
      const rows = new Map<string, StoredTask>();
      for (const row of saved) {
        validate(row, options.appId);
        rows.set(row.task.id, row);
      }
      if (rows.size !== saved.length) throw new Error('Duplicate saved local tasks');
      const before = new Map(saved.map((row) => [row.task.id, JSON.stringify(row)]));
      if (worker && (!enabled || closed)) throw new Error('Local worker access is off');
      const value = operation(rows);
      for (const row of rows.values()) validate(row, options.appId);
      if (rows.size > 100 || bytes([...rows.values()]) > 20_000_000)
        throw new Error('Local task queue is full; remove old tasks');
      for (const [id, row] of rows)
        if (before.get(id) !== JSON.stringify(row)) await tx.store.put(row, id);
      for (const id of before.keys()) if (!rows.has(id)) await tx.store.delete(id);
      if (worker && (!enabled || closed)) throw new Error('Local worker access is off');
      await tx.done;
      return structuredClone(value);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* already aborted or finished */
      }
      await tx.done.catch(() => {});
      throw error;
    }
  };
  const update = (value: WorkerUpdate, complete: boolean) =>
    mutate((rows) => {
      if (!value || !validId(value.workerId) || !validId(value.id) || !validId(value.claimToken))
        throw new Error('Invalid local worker identity');
      const row = rows.get(value.id);
      if (!row || row.workerId !== value.workerId || row.claimToken !== value.claimToken)
        return { accepted: false };
      const task = row.task;
      if (!['running', 'queued', 'completed'].includes(task.status))
        return { accepted: false, status: task.status };
      if (
        !Array.isArray(value.result) ||
        value.result.length > task.sentences.length ||
        value.result.some((s) => typeof s !== 'string' || !s.trim() || s.length > 16_000) ||
        value.result.length < task.result.length ||
        task.result.some((s, i) => value.result[i] !== s)
      )
        throw new Error('Invalid translation checkpoint');
      if (task.status === 'completed')
        return {
          accepted: complete && JSON.stringify(task.result) === JSON.stringify(value.result),
          status: task.status,
        };
      if (complete && value.result.length !== task.sentences.length)
        throw new Error('Translation is incomplete');
      if (value.error !== undefined && !['model_failed', 'result_limit'].includes(value.error))
        throw new Error('Invalid worker error');
      const previous = task.result;
      task.result = [...value.result];
      if (bytes(row) > 700_000 || bytes([...rows.values()]) > 19_000_000) {
        task.result = previous;
        task.status = 'failed';
        task.error =
          'Local task storage limit reached. Export the partial result and remove old tasks or split the story.';
        task.updatedAt = Date.now();
        return { accepted: false, status: task.status };
      }
      task.status = value.error ? 'failed' : complete ? 'completed' : 'running';
      task.updatedAt = Date.now();
      if (value.error)
        task.error =
          value.error === 'result_limit'
            ? 'Translation exceeds the bridge size limit. Export the partial result and split the story.'
            : 'Local model failed. Check its connection and output, then retry.';
      return { accepted: true, status: task.status };
    }, true);
  const workerSchema = {
    type: 'object',
    properties: {
      workerId: { type: 'string' },
      id: { type: 'string' },
      claimToken: { type: 'string' },
      result: { type: 'array', items: { type: 'string' } },
      error: { type: 'string', enum: ['model_failed', 'result_limit'] },
    },
    required: ['workerId', 'id', 'claimToken', 'result'],
    additionalProperties: false,
  };
  const bridge = exposeTools({
    appId: options.appId,
    enabled,
    ...(options.onStatus ? { onStatus: options.onStatus } : {}),
    tools: [
      {
        name: 'local_tasks_claim',
        description:
          'Claim one private translation for an explicitly configured local worker. Repeat workerId recovers its pending claim.',
        inputSchema: {
          type: 'object',
          properties: { workerId: { type: 'string' } },
          required: ['workerId'],
          additionalProperties: false,
        },
        handler: ({ workerId }) =>
          mutate((rows) => {
            if (!validId(workerId)) throw new Error('Invalid worker ID');
            const row =
              [...rows.values()].find(
                (r) => r.workerId === workerId && ['queued', 'running'].includes(r.task.status),
              ) ?? [...rows.values()].find((r) => !r.workerId && r.task.status === 'queued');
            if (!row) return null;
            row.workerId = workerId;
            row.claimToken ??= crypto.randomUUID();
            row.task.status = 'running';
            row.task.updatedAt = Date.now();
            return { ...row.task, claimToken: row.claimToken };
          }, true),
      },
      {
        name: 'local_tasks_progress',
        description:
          'Save an aligned translation checkpoint or report a bounded local-model failure.',
        inputSchema: workerSchema,
        handler: (args) => update(args as WorkerUpdate, false),
      },
      {
        name: 'local_tasks_complete',
        description:
          'Deliver a complete private translation. Repeated identical completion is idempotent.',
        inputSchema: workerSchema,
        handler: (args) => update(args as WorkerUpdate, true),
      },
    ],
  });
  return {
    available: true,
    get status() {
      return bridge.status;
    },
    setEnabled(value) {
      if (closed) throw new Error('Local task queue is closed');
      enabled = value;
      bridge.setEnabled(value);
    },
    close() {
      enabled = false;
      bridge.setEnabled(false);
      bridge.close();
      closed = true;
      void database?.then((result) => {
        if (result.ok) result.value.close();
      });
    },
    list: async () =>
      (await read()).map((row) => row.task).sort((a, b) => b.createdAt - a.createdAt),
    get: async (id) => {
      const row = (await read()).find((row) => row.task.id === id);
      if (!row) throw new Error('Unknown local task');
      return row.task;
    },
    translate: (value) =>
      mutate((rows) => {
        const input = translation(value);
        const id = input.id ?? crypto.randomUUID();
        const prior = rows.get(id)?.task;
        if (prior) {
          if (
            JSON.stringify(prior.sentences) !== JSON.stringify(input.sentences) ||
            prior.sourceLanguage !== input.sourceLanguage ||
            prior.targetLanguage !== input.targetLanguage
          )
            throw new Error('Task ID already has different input');
          return prior;
        }
        const task: LocalTask = {
          ...input,
          id,
          appId: options.appId,
          status: 'queued',
          result: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        rows.set(id, { task });
        if (bytes([...rows.values()]) > 19_000_000)
          throw new Error('Local task queue is full; remove old tasks');
        return task;
      }),
    action: (id, action) =>
      mutate((rows) => {
        const row = rows.get(id);
        if (!row) throw new Error('Unknown local task');
        const task = row.task;
        if (action === 'remove') {
          rows.delete(id);
          return null;
        }
        if (action === 'pause' && ['running', 'queued'].includes(task.status))
          task.status = 'paused';
        else if (action === 'resume' && task.status === 'paused') task.status = 'queued';
        else if (action === 'cancel' && task.status !== 'completed') task.status = 'cancelled';
        else if (
          action === 'retry' &&
          ['failed', 'cancelled', 'running', 'paused'].includes(task.status)
        ) {
          task.status = 'queued';
          delete row.workerId;
          delete row.claimToken;
          delete task.error;
        } else if (!['pause', 'resume', 'cancel', 'retry'].includes(action))
          throw new Error('Unknown local task action');
        task.updatedAt = Date.now();
        return task;
      }),
  };
}

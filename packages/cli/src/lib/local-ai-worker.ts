import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type LocalTask,
  type LocalTaskConfig,
  translateSentence,
  validateTranslation,
} from './local-ai-model.js';

export interface ClaimedTask extends LocalTask {
  claimToken: string;
}
export interface WorkerState {
  workerId: string;
  appId: string;
  task?: ClaimedTask;
  failure?: 'model_failed' | 'result_limit';
}
export type QueueTool = 'local_tasks_claim' | 'local_tasks_progress' | 'local_tasks_complete';
export type QueueCall = (tool: QueueTool, args: Record<string, unknown>) => Promise<unknown>;
interface Receipt {
  accepted: boolean;
  status?: LocalTask['status'];
}
const APP = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function desktopUserData(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'FreeAppStore');
  if (platform === 'win32')
    return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'FreeAppStore');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'FreeAppStore');
}

/** Existing signed Desktop's stateless local MCP protocol; never send its credential elsewhere. */
export function desktopQueue(appId: string, userData: string, port = 47821): QueueCall {
  if (!APP.test(appId) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid app ID or desktop port');
  let requestId = 0;
  return async (tool, args) => {
    if (!['local_tasks_claim', 'local_tasks_progress', 'local_tasks_complete'].includes(tool))
      throw new Error('Unsupported local queue tool');
    const token = readFileSync(join(userData, 'mcp-token'), 'utf8').trim();
    if (!token || token.length > 4096) throw new Error('Desktop connection token unavailable');
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: ++requestId,
      method: 'tools/call',
      params: { name: 'app_call', arguments: { app_id: appId, tool, args } },
    });
    if (Buffer.byteLength(body) > 800_000)
      throw new Error('Local task bridge request exceeds800KB');
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        'mcp-protocol-version': '2025-06-18',
      },
      body,
    });
    if (!response.ok)
      throw new Error('Desktop bridge unavailable; open Desktop and enable AI access');
    const bytes = Number(response.headers.get('content-length'));
    if (bytes > 2_097_152) throw new Error('Desktop queue response too large');
    if (!response.body) throw new Error('Desktop queue response missing');
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 2_097_152) throw new Error('Desktop queue response too large');
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel();
    }
    const responseBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (responseBody.error || responseBody.result?.isError)
      throw new Error(
        'App queue unavailable; open the selected app and enable local worker access',
      );
    const text = responseBody.result?.content?.find(
      (c: { type: string }) => c.type === 'text',
    )?.text;
    if (typeof text !== 'string') throw new Error('Desktop returned an invalid queue response');
    return JSON.parse(text);
  };
}

/** One process per state file; a dead process's lock is recoverable without touching live work. */
export function lockWorker(file: string): () => void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0)
      throw new Error('Worker lock is invalid; inspect it before removing it');
    try {
      process.kill(pid, 0);
      throw new Error('A local AI worker already uses this state file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    unlinkSync(lock);
  }
  const fd = openSync(lock, 'wx', 0o600);
  writeFileSync(fd, String(process.pid));
  closeSync(fd);
  return () => {
    if (existsSync(lock) && readFileSync(lock, 'utf8') === String(process.pid)) unlinkSync(lock);
  };
}

export class LocalAiWorker {
  private state: WorkerState;
  private storageFailed = false;
  private bridgeChain: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly file: string,
    appId: string,
    private readonly config: LocalTaskConfig,
    private readonly call: QueueCall,
    private readonly infer = translateSentence,
  ) {
    if (!APP.test(appId)) throw new Error('Invalid app ID');
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8');
      if (Buffer.byteLength(raw) > 10_000_000) throw new Error('Worker state exceeds limit');
      try {
        this.state = JSON.parse(raw);
      } catch {
        throw new Error('Cannot read local AI worker state; the existing file has been preserved');
      }
      if (
        this.state.failure &&
        (!this.state.task || !['model_failed', 'result_limit'].includes(this.state.failure))
      )
        throw new Error('Invalid worker failure state');
      if (this.state.appId !== appId || !/^[-A-Za-z0-9]{1,100}$/.test(this.state.workerId))
        throw new Error('Worker state belongs to another app or is invalid');
      if (this.state.task) this.validateClaim(this.state.task);
    } else {
      this.state = { workerId: randomUUID(), appId };
      this.save();
    }
  }
  private queueCall(tool: QueueTool, args: Record<string, unknown>): Promise<unknown> {
    const next = this.bridgeChain.catch(() => {}).then(() => this.call(tool, args));
    this.bridgeChain = next;
    return next;
  }
  snapshot() {
    return structuredClone(this.state);
  }
  private validateClaim(value: unknown): ClaimedTask {
    const t = value as ClaimedTask;
    if (Buffer.byteLength(JSON.stringify(t)) > 700_000)
      throw new Error('App task exceeds bridge limit');
    validateTranslation(t);
    if (
      t.appId !== this.state.appId ||
      typeof t.id !== 'string' ||
      !/^[-A-Za-z0-9._]{1,100}$/.test(t.id) ||
      typeof t.claimToken !== 'string' ||
      !/^[-A-Za-z0-9._]{1,200}$/.test(t.claimToken) ||
      !Array.isArray(t.result) ||
      t.result.length > t.sentences.length ||
      t.result.some((s) => typeof s !== 'string' || !s.trim() || s.length > 16_000)
    )
      throw new Error('App returned an invalid local task');
    return structuredClone(t);
  }
  private save() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const text = JSON.stringify(this.state);
    if (Buffer.byteLength(text) > 10_000_000) throw new Error('Worker state storage limit reached');
    try {
      writeFileSync(`${this.file}.tmp`, text, { mode: 0o600 });
      chmodSync(`${this.file}.tmp`, 0o600);
      renameSync(`${this.file}.tmp`, this.file);
    } catch (error) {
      this.storageFailed = true;
      throw error;
    }
  }
  private args(task: ClaimedTask) {
    return {
      workerId: this.state.workerId,
      id: task.id,
      claimToken: task.claimToken,
      result: task.result,
      ...(this.state.failure ? { error: this.state.failure } : {}),
    };
  }
  private async receipt(
    tool: 'local_tasks_progress' | 'local_tasks_complete',
    task: ClaimedTask,
  ): Promise<Receipt> {
    const value = (await this.queueCall(tool, this.args(task))) as Receipt;
    if (!value || typeof value.accepted !== 'boolean') throw new Error('Invalid app queue receipt');
    return value;
  }
  private discard() {
    delete this.state.task;
    delete this.state.failure;
    this.save();
  }
  /** One bounded sentence checkpoint or delivery attempt. Run repeatedly with conservative pacing. */
  async step(
    signal: AbortSignal,
  ): Promise<'idle' | 'progress' | 'delivered' | 'pending' | 'paused' | 'revoked' | 'failed'> {
    if (signal.aborted) return 'paused';
    if (!this.state.task) {
      let claimed: unknown;
      try {
        claimed = await this.queueCall('local_tasks_claim', { workerId: this.state.workerId });
      } catch {
        return 'pending';
      }
      if (claimed === null) return 'idle';
      this.state.task = this.validateClaim(claimed);
      this.save();
    }
    const task = this.state.task;
    if (this.state.failure) {
      try {
        const r = await this.receipt('local_tasks_progress', task);
        if (r.status === 'paused') return 'paused';
        this.discard();
        return 'failed';
      } catch {
        return 'pending';
      }
    }
    try {
      const receipt = await this.receipt('local_tasks_progress', task);
      if (!receipt.accepted) {
        if (receipt.status === 'paused') return 'paused';
        this.discard();
        return 'revoked';
      }
    } catch {
      /* Already claimed work proceeds while the app is closed. */
    }
    if (task.result.length === task.sentences.length) {
      try {
        const receipt = await this.receipt('local_tasks_complete', task);
        if (receipt.accepted || receipt.status === 'completed') {
          this.discard();
          return 'delivered';
        }
        if (receipt.status === 'paused') return 'paused';
        this.discard();
        return 'revoked';
      } catch {
        return 'pending';
      }
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) return 'paused';
    let revoked: Receipt | undefined;
    let checking = false;
    const interval = setInterval(() => {
      if (checking) return;
      checking = true;
      void this.receipt('local_tasks_progress', task)
        .then((r) => {
          if (!r.accepted) {
            revoked = r;
            controller.abort();
          }
        })
        .catch(() => {})
        .finally(() => {
          checking = false;
        });
    }, 5000);
    try {
      const result = await this.infer(this.config, task, task.result.length, controller.signal);
      if (controller.signal.aborted) {
        if (revoked && revoked.status !== 'paused') this.discard();
        return revoked?.status === 'paused' ? 'paused' : revoked ? 'revoked' : 'paused';
      }
      if (
        Buffer.byteLength(JSON.stringify({ ...task, result: [...task.result, result] })) > 700_000
      ) {
        this.state.failure = 'result_limit';
        this.save();
        return 'pending';
      }
      task.result.push(result);
      try {
        this.save();
      } catch (error) {
        task.result.pop();
        throw error;
      }
      try {
        const receipt = await this.receipt('local_tasks_progress', task);
        if (!receipt.accepted) {
          if (receipt.status === 'paused') return 'paused';
          this.discard();
          return 'revoked';
        }
      } catch {
        /* Durable local result remains available for delivery. */
      }
      return 'progress';
    } catch (error) {
      if (controller.signal.aborted) {
        if (revoked && revoked.status !== 'paused') this.discard();
        return revoked?.status === 'paused' ? 'paused' : revoked ? 'revoked' : 'paused';
      }
      if (this.storageFailed) throw error;
      this.state.failure = 'model_failed';
      this.save();
      try {
        const r = await this.receipt('local_tasks_progress', task);
        if (r.status === 'paused') return 'paused';
        this.discard();
        return 'failed';
      } catch {
        return 'pending';
      }
    } finally {
      clearInterval(interval);
      signal.removeEventListener('abort', onAbort);
    }
  }
}

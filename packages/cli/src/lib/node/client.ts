import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { resolveApiBase } from '../config.js';
export interface NodeState {
  token: string;
  api: string;
  label: string;
  completed: number;
  failed: number;
}
export interface NodePolicy {
  paused: boolean;
  mode: 'idle' | 'low';
  apps: string[];
}
export async function saveState(dir: string, state: NodeState): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const path = join(dir, 'state.json');
  await writeFile(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await chmod(`${path}.tmp`, 0o600);
  await rename(`${path}.tmp`, path);
}
export async function loadState(dir: string): Promise<NodeState> {
  const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as NodeState;
  if (!state.token?.startsWith('ndev_') || state.api !== resolveApiBase())
    throw new Error('Pair this node with this FAS API first.');
  return state;
}
export class NodeApi {
  constructor(readonly state: Pick<NodeState, 'token' | 'api'>) {}
  async request(
    path: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
  ): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.state.api}/v1${path}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: {
        Authorization: `Bearer ${this.state.token}`,
        'Content-Type': 'application/json',
        'X-FAS-Client': 'desktop',
        'X-FAS-App-Version': 'fas-node.1',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401)
      throw new Error('Node credential expired or revoked. Pair this node again.');
    if (!response.ok) throw new Error(`FAS node request failed (HTTP ${response.status}).`);
    return response.status === 204 ? {} : ((await response.json()) as Record<string, unknown>);
  }
}
export async function pairNode(
  dir: string,
  label = hostname(),
  show: (url: string) => void = console.log,
): Promise<void> {
  const api = resolveApiBase();
  const verifier = randomBytes(32).toString('hex');
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const client = new NodeApi({ token: '', api });
  const started = await client.request('/native/auth/start', { label, challenge });
  const approval = new URL(String(started.authorizationUrl));
  if (
    approval.protocol !== 'https:' &&
    approval.hostname !== 'localhost' &&
    approval.hostname !== '127.0.0.1'
  )
    throw new Error('Invalid approval URL');
  show(approval.href);
  const expires = Date.now() + Number(started.expiresIn) * 1000;
  while (Date.now() < expires) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const done = await client.request('/native/auth/complete', { id: started.id, verifier });
    if (typeof done.token === 'string') {
      await saveState(dir, { api, token: done.token, label, completed: 0, failed: 0 });
      return;
    }
  }
  throw new Error('Node pairing expired. Try again.');
}
export function effectivePolicy(local: NodePolicy, remote: NodePolicy): NodePolicy {
  return {
    paused: local.paused || remote.paused,
    mode: local.mode === 'idle' || remote.mode === 'idle' ? 'idle' : 'low',
    apps: local.apps.filter((app) => remote.apps.includes(app)),
  };
}
export function activityHold(data: unknown, now = Date.now()): string | null {
  const d = data as { busy?: unknown; reason?: unknown; observedAt?: unknown } | null;
  if (
    !d ||
    typeof d.busy !== 'boolean' ||
    typeof d.observedAt !== 'number' ||
    !Number.isFinite(d.observedAt) ||
    now - d.observedAt > 30000 ||
    now < d.observedAt - 1000
  )
    return 'coder_busy';
  if (!d.busy) return null;
  return d.reason === 'ci_busy' || d.reason === 'power' || d.reason === 'thermal'
    ? d.reason
    : 'coder_busy';
}

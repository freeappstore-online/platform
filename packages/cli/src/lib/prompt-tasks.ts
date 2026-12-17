import { readActivity, safeActivityPath, type ToolActivity } from './agent-activity.js';
import { type BacklogOrigin, isBacklogOrigin } from './backlog.js';

/** Model tokens a prompt used, summed over its model calls. Cache counts appear when the provider reports them. */
export interface TaskUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** A server-recorded prompt execution, independent of an app's deployment badge. */
export interface PromptTask {
  id: string;
  prompt: string;
  /** needs_input: the agent asked the user something (ask_user) and waits for the answer. */
  status: 'running' | 'needs_input' | 'completed' | 'failed' | 'interrupted';
  startedAt: number;
  completedAt?: number;
  /** Short name from the backlog, when the task came from it. */
  title?: string;
  /** Where the task came from. Absent for tasks started before the orchestrator. */
  origin?: BacklogOrigin;
  /** For a fix: which attempt at the same failure. */
  attempt?: number;
  /** For a fix: the task whose failure it repairs. */
  fixOf?: string;
  /** The draft is published once this task is done. */
  milestone?: boolean;
  result?: string;
  reason?: string;
  /** What the agent asked; set while status is needs_input. */
  question?: string;
  /** Suggested answers for the question. */
  options?: string[];
  activities: ToolActivity[];
  changedFiles: string[];
  deployment?: string;
  truncated?: boolean;
  checks?: Array<{ name: string; status: 'pass' | 'fail' }>;
  usage?: TaskUsage;
  /** Model calls this task has made, across its resumes (#1045). */
  steps?: number;
  /** How many times the user granted more budget after a cap stop; each adds one full allowance. */
  extended?: number;
  /** needs_input because a budget cap stopped the task, not because the agent asked. */
  budgetStop?: boolean;
}

export const MAX_PROMPT_TASKS = 50;
export const MAX_TASK_ACTIVITIES = 40;
export const MAX_QUESTION_OPTIONS = 6;
export const MAX_TASK_BYTES = 64 * 1024;

/** Leave ample room below a Durable Object storage value's byte limit. */
export function boundPromptTask(task: PromptTask): PromptTask {
  const bounded = {
    ...task,
    activities: task.activities.slice(-MAX_TASK_ACTIVITIES),
    changedFiles: task.changedFiles.slice(0, 50),
    ...(task.checks ? { checks: task.checks.slice(0, 20) } : {}),
  };
  const bytes = () => new TextEncoder().encode(JSON.stringify(bounded)).byteLength;
  while (bytes() > MAX_TASK_BYTES && bounded.activities.length) {
    bounded.activities.shift();
    bounded.truncated = true;
  }
  while (bytes() > MAX_TASK_BYTES && bounded.changedFiles.length) {
    bounded.changedFiles.shift();
    bounded.truncated = true;
  }
  while (bytes() > MAX_TASK_BYTES && bounded.checks?.length) {
    bounded.checks.pop();
    bounded.truncated = true;
  }
  if (bytes() > MAX_TASK_BYTES) {
    bounded.prompt = bounded.prompt.slice(0, 4000);
    if (bounded.result) bounded.result = bounded.result.slice(0, 4000);
    if (bounded.reason) bounded.reason = bounded.reason.slice(0, 500);
    if (bounded.question) bounded.question = bounded.question.slice(0, 1000);
    bounded.truncated = true;
  }
  return bounded;
}

const count = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;

function readTaskUsage(value: unknown): { usage: TaskUsage } | Record<string, never> {
  if (!value || typeof value !== 'object') return {};
  const usage = value as Record<string, unknown>;
  return {
    usage: {
      input: count(usage.input),
      output: count(usage.output),
      ...(count(usage.cacheRead) ? { cacheRead: count(usage.cacheRead) } : {}),
      ...(count(usage.cacheWrite) ? { cacheWrite: count(usage.cacheWrite) } : {}),
    },
  };
}

export function readPromptTask(value: unknown): PromptTask | null {
  if (!value || typeof value !== 'object') return null;
  const task = value as Record<string, unknown>;
  if (
    typeof task.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(task.id) ||
    typeof task.prompt !== 'string' ||
    !['running', 'needs_input', 'completed', 'failed', 'interrupted'].includes(
      String(task.status),
    ) ||
    typeof task.startedAt !== 'number' ||
    !Number.isFinite(task.startedAt)
  )
    return null;
  return boundPromptTask({
    id: task.id,
    prompt: task.prompt.slice(0, 4000),
    status: task.status as PromptTask['status'],
    startedAt: task.startedAt,
    ...(task.truncated === true ? { truncated: true } : {}),
    ...(typeof task.title === 'string' ? { title: task.title.slice(0, 80) } : {}),
    ...(isBacklogOrigin(task.origin) ? { origin: task.origin } : {}),
    ...(typeof task.attempt === 'number' && task.attempt > 0
      ? { attempt: Math.floor(task.attempt) }
      : {}),
    ...(typeof task.fixOf === 'string' ? { fixOf: task.fixOf.slice(0, 40) } : {}),
    ...(task.milestone === true ? { milestone: true } : {}),
    ...(typeof task.completedAt === 'number' && Number.isFinite(task.completedAt)
      ? { completedAt: task.completedAt }
      : {}),
    ...(typeof task.result === 'string' ? { result: task.result.slice(0, 4000) } : {}),
    ...(typeof task.reason === 'string' ? { reason: task.reason.slice(0, 500) } : {}),
    ...(typeof task.question === 'string' ? { question: task.question.slice(0, 1000) } : {}),
    ...(Array.isArray(task.options)
      ? {
          options: task.options
            .filter(
              (option): option is string => typeof option === 'string' && option.trim() !== '',
            )
            .slice(0, MAX_QUESTION_OPTIONS)
            .map((option) => option.slice(0, 100)),
        }
      : {}),
    activities: (Array.isArray(task.activities) ? task.activities : [])
      .flatMap((entry) => {
        const activity = readActivity(entry, 'unconfirmed');
        return activity ? [activity] : [];
      })
      .slice(-MAX_TASK_ACTIVITIES),
    ...(Array.isArray(task.checks)
      ? {
          checks: task.checks.slice(0, 20).flatMap((value) => {
            if (!value || typeof value !== 'object') return [];
            const check = value as Record<string, unknown>;
            return typeof check.name === 'string' &&
              (check.status === 'pass' || check.status === 'fail')
              ? [{ name: check.name.slice(0, 100), status: check.status }]
              : [];
          }),
        }
      : {}),
    changedFiles: (Array.isArray(task.changedFiles) ? task.changedFiles : [])
      .flatMap((path) => {
        const safe = safeActivityPath(path);
        return safe ? [safe] : [];
      })
      .slice(0, 50),
    ...readTaskUsage(task.usage),
    ...(count(task.steps) ? { steps: count(task.steps) } : {}),
    ...(count(task.extended) ? { extended: count(task.extended) } : {}),
    ...(task.budgetStop === true ? { budgetStop: true } : {}),
    ...(typeof task.deployment === 'string' &&
    ['provisioning', 'pushing', 'building', 'verifying', 'deploying', 'live', 'error'].includes(
      task.deployment,
    )
      ? { deployment: task.deployment }
      : {}),
  });
}

export function upsertPromptTask(tasks: PromptTask[], task: PromptTask): PromptTask[] {
  return [...tasks.filter((row) => row.id !== task.id), task]
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(-MAX_PROMPT_TASKS);
}

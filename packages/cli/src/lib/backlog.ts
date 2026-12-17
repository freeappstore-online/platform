/** Shared by the agent worker and the console: the project's backlog and the orchestrator chat (#1044). */

/** 'publish' marks the orchestrator's own deploy task (#1045). */
export type BacklogOrigin = 'user' | 'orchestrator' | 'fix' | 'publish';

const ORIGINS: readonly string[] = ['user', 'orchestrator', 'fix', 'publish'];
export const isBacklogOrigin = (value: unknown): value is BacklogOrigin =>
  typeof value === 'string' && ORIGINS.includes(value);

/** A task that has not started yet. When it starts it becomes a PromptTask with the same id. */
export interface BacklogItem {
  id: string;
  title: string;
  prompt: string;
  origin: BacklogOrigin;
  /** For a fix: which attempt at the same failure this is (1 or 2). */
  attempt: number;
  /** For a fix: the task whose failure it repairs (the first task of the chain). */
  fixOf?: string;
  /** The orchestrator publishes the draft once this task is done, even with more tasks queued (#1045). */
  milestone?: boolean;
  createdAt: number;
}

export interface OrchestratorMessage {
  role: 'user' | 'assistant';
  content: string;
  at: number;
}

/** Step and token caps (#1045). Steps are model calls; tokens are input plus output. */
export interface BudgetSettings {
  taskSteps: number;
  taskTokens: number;
  projectSteps: number;
  projectTokens: number;
}

export const DEFAULT_BUDGET: BudgetSettings = {
  taskSteps: 25,
  taskTokens: 1_500_000,
  projectSteps: 400,
  projectTokens: 10_000_000,
};

/** Smallest and largest value each cap can take. */
export const BUDGET_LIMITS: Record<keyof BudgetSettings, { min: number; max: number }> = {
  taskSteps: { min: 5, max: 60 },
  taskTokens: { min: 50_000, max: 10_000_000 },
  projectSteps: { min: 10, max: 5000 },
  projectTokens: { min: 200_000, max: 100_000_000 },
};

/** Whatever was stored or sent: each cap clamped into its range, a missing or bad one back to the default. */
export function readBudgetSettings(value: unknown): BudgetSettings {
  const row = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const pick = (key: keyof BudgetSettings) => {
    const raw = row[key];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_BUDGET[key];
    return Math.min(BUDGET_LIMITS[key].max, Math.max(BUDGET_LIMITS[key].min, Math.round(raw)));
  };
  return {
    taskSteps: pick('taskSteps'),
    taskTokens: pick('taskTokens'),
    projectSteps: pick('projectSteps'),
    projectTokens: pick('projectTokens'),
  };
}

export interface BudgetUse {
  steps: number;
  tokens: number;
}

/** Budget state the console shows in the conversation menu. */
export interface BudgetView {
  settings: BudgetSettings;
  project: BudgetUse;
  /** The running task, else the latest one; its caps include any extra budget the user granted. */
  task: (BudgetUse & { id: string; stepCap: number; tokenCap: number }) | null;
  /** The project cap is reached: nothing new starts until the cap is raised. */
  paused: boolean;
}

const count = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;

export function readBudgetView(value: unknown): BudgetView | null {
  if (!value || typeof value !== 'object') return null;
  const view = value as Record<string, unknown>;
  const use = (row: unknown): BudgetUse => {
    const r = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
    return { steps: count(r.steps), tokens: count(r.tokens) };
  };
  const task =
    view.task && typeof view.task === 'object' ? (view.task as Record<string, unknown>) : null;
  return {
    settings: readBudgetSettings(view.settings),
    project: use(view.project),
    task:
      task && typeof task.id === 'string'
        ? {
            id: task.id,
            ...use(task),
            stepCap: count(task.stepCap),
            tokenCap: count(task.tokenCap),
          }
        : null,
    paused: view.paused === true,
  };
}

/** What the console shows and edits. */
export interface OrchestratorView {
  items: BacklogItem[];
  /** A proposed backlog (a new app's first one) waits for the user's approval before anything runs. */
  awaitingApproval: boolean;
  messages: OrchestratorMessage[];
  /** The planner's own model; null means the cheaper default of the selected provider. */
  model: string | null;
  provider: string | null;
  /** A task is running on the server now. */
  active: boolean;
  /** Tasks waiting for the user's answer. */
  waiting: string[];
  /** The user paused the backlog: nothing starts or publishes until it is resumed (#1049). */
  paused: boolean;
  /** Absent from an older agent worker. */
  budget?: BudgetView | null;
}

/** A cheaper model of each provider, used by the orchestrator unless the user picks another. */
export const ORCHESTRATOR_DEFAULT_MODELS: Record<string, string> = {
  anthropic: 'claude-haiku-4-5-20251001',
  openai: 'gpt-4o-mini',
  google: 'gemini-2.5-flash',
  openrouter: 'google/gemini-2.5-flash',
};

export function orchestratorDefaultModel(provider: string, taskModel: string): string {
  return ORCHESTRATOR_DEFAULT_MODELS[provider] ?? taskModel;
}

export const MAX_BACKLOG_ITEMS = 30;
export const MAX_TITLE_CHARS = 80;
export const MAX_ITEM_PROMPT_CHARS = 4000;
export const MAX_ORCHESTRATOR_MESSAGES = 60;

export function readBacklogItem(value: unknown): BacklogItem | null {
  if (!value || typeof value !== 'object') return null;
  const item = value as Record<string, unknown>;
  if (
    typeof item.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(item.id) ||
    typeof item.title !== 'string' ||
    typeof item.prompt !== 'string' ||
    !isBacklogOrigin(item.origin)
  )
    return null;
  return {
    id: item.id,
    title: item.title.slice(0, MAX_TITLE_CHARS),
    prompt: item.prompt.slice(0, MAX_ITEM_PROMPT_CHARS),
    origin: item.origin,
    attempt: typeof item.attempt === 'number' && item.attempt > 0 ? Math.floor(item.attempt) : 1,
    ...(typeof item.fixOf === 'string' ? { fixOf: item.fixOf } : {}),
    ...(item.milestone === true ? { milestone: true } : {}),
    createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
  };
}

function readOrchestratorMessage(row: unknown): OrchestratorMessage | null {
  const message = row as Record<string, unknown> | null;
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return null;
  if (typeof message.content !== 'string') return null;
  return {
    role: message.role,
    content: message.content,
    at: typeof message.at === 'number' ? message.at : 0,
  };
}

export function readOrchestratorView(value: unknown): OrchestratorView | null {
  if (!value || typeof value !== 'object') return null;
  const view = value as Record<string, unknown>;
  const list = <T>(rows: unknown, read: (row: unknown) => T | null): T[] =>
    (Array.isArray(rows) ? rows : []).flatMap((row) => {
      const parsed = read(row);
      return parsed ? [parsed] : [];
    });
  return {
    items: list(view.items, readBacklogItem),
    awaitingApproval: view.awaitingApproval === true,
    messages: list(view.messages, readOrchestratorMessage).slice(-MAX_ORCHESTRATOR_MESSAGES),
    model: typeof view.model === 'string' ? view.model : null,
    provider: typeof view.provider === 'string' ? view.provider : null,
    active: view.active === true,
    waiting: (Array.isArray(view.waiting) ? view.waiting : []).filter(
      (id): id is string => typeof id === 'string',
    ),
    paused: view.paused === true,
    budget: readBudgetView(view.budget),
  };
}

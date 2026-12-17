/** Shared by the agent worker and the console: the project's backlog and the orchestrator chat (#1044). */

export type BacklogOrigin = 'user' | 'orchestrator' | 'fix';

const ORIGINS: readonly string[] = ['user', 'orchestrator', 'fix'];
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
  createdAt: number;
}

export interface OrchestratorMessage {
  role: 'user' | 'assistant';
  content: string;
  at: number;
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
  };
}

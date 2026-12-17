/** Step and token budgets (#1045). Pure rules; session.ts holds the state.
 *
 *  A step is one model call, tokens are input plus output. A task stops at its own cap and waits
 *  for the user; the project cap holds the backlog (nothing new starts) until it is raised. */

import {
  type BudgetSettings,
  type BudgetUse,
  type BudgetView,
  DEFAULT_BUDGET,
  readBudgetSettings,
} from "../../../packages/cli/src/lib/backlog";
import type { PromptTask } from "../../../packages/cli/src/lib/prompt-tasks";

export const CONTINUE_OPTION = "Continue with more budget";
export const SKIP_OPTION = "Skip this task";

/** Stored under "budget" in the session Durable Object. */
export interface BudgetState {
  settings: BudgetSettings;
  /** Model calls by tasks over the project's life; tasks themselves are pruned after 50. */
  steps: number;
  /** The pause was already reported in the orchestrator chat. */
  reported: boolean;
}

export const emptyBudget = (): BudgetState => ({ settings: { ...DEFAULT_BUDGET }, steps: 0, reported: false });

export function readBudgetState(value: unknown): BudgetState {
  const row = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    settings: readBudgetSettings(row.settings),
    steps: typeof row.steps === "number" && row.steps > 0 ? Math.round(row.steps) : 0,
    reported: row.reported === true,
  };
}

export const tokensOf = (usage: { input: number; output: number } | undefined): number => (usage ? usage.input + usage.output : 0);

const fmt = (n: number) => n.toLocaleString("en-US");

/** A task's caps: the allowance, plus one more for each time the user granted more budget. */
export function taskCaps(settings: BudgetSettings, task: Pick<PromptTask, "extended">): { steps: number; tokens: number } {
  const factor = 1 + (task.extended ?? 0);
  return { steps: settings.taskSteps * factor, tokens: settings.taskTokens * factor };
}

/** Why the task may not take another model call, or null. */
export function taskOverBudget(settings: BudgetSettings, task: PromptTask): string | null {
  const caps = taskCaps(settings, task);
  const steps = task.steps ?? 0;
  if (steps >= caps.steps) return `it used its step budget (${steps} of ${caps.steps} model steps)`;
  const tokens = tokensOf(task.usage);
  if (tokens >= caps.tokens) return `it used its token budget (${fmt(tokens)} of ${fmt(caps.tokens)} tokens)`;
  return null;
}

/** Why no new task may start, or null. */
export function projectOverBudget(settings: BudgetSettings, use: BudgetUse): string | null {
  if (use.steps >= settings.projectSteps)
    return `the project used its step budget (${fmt(use.steps)} of ${fmt(settings.projectSteps)} model steps)`;
  if (use.tokens >= settings.projectTokens)
    return `the project used its token budget (${fmt(use.tokens)} of ${fmt(settings.projectTokens)} tokens)`;
  return null;
}

/** The question a task waits on after a cap stop. */
export function budgetQuestion(reason: string): { text: string; options: string[] } {
  return {
    text: `I stopped this task because ${reason}. Continue with more budget (one more allowance), or skip the task?`,
    options: [CONTINUE_OPTION, SKIP_OPTION],
  };
}

export function budgetView(state: BudgetState, project: BudgetUse, tasks: PromptTask[]): BudgetView {
  const current = [...tasks].reverse().find((task) => task.status === "running") ?? tasks.at(-1);
  const caps = current ? taskCaps(state.settings, current) : null;
  return {
    settings: state.settings,
    project,
    task:
      current && caps
        ? { id: current.id, steps: current.steps ?? 0, tokens: tokensOf(current.usage), stepCap: caps.steps, tokenCap: caps.tokens }
        : null,
    paused: projectOverBudget(state.settings, project) !== null,
  };
}

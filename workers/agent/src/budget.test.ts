// Step and token budgets (#1045): the caps, what counts toward them, and the extra allowance.

import { describe, expect, it } from "vitest";
import { DEFAULT_BUDGET, readBudgetSettings } from "../../../packages/cli/src/lib/backlog";
import type { PromptTask } from "../../../packages/cli/src/lib/prompt-tasks";
import {
  budgetQuestion,
  budgetView,
  CONTINUE_OPTION,
  emptyBudget,
  projectOverBudget,
  readBudgetState,
  taskCaps,
  taskOverBudget,
} from "./budget";

const task = (over: Partial<PromptTask> = {}): PromptTask => ({
  id: "00000000-0000-4000-8000-000000000001",
  prompt: "Build",
  status: "running",
  startedAt: 1,
  activities: [],
  changedFiles: [],
  ...over,
});

describe("budget settings", () => {
  it("falls back to the defaults and clamps what is out of range", () => {
    expect(readBudgetSettings(undefined)).toEqual(DEFAULT_BUDGET);
    expect(readBudgetSettings({ taskSteps: 1, taskTokens: "x", projectSteps: 1e9, projectTokens: 2_000_000.4 })).toEqual({
      taskSteps: 5,
      taskTokens: DEFAULT_BUDGET.taskTokens,
      projectSteps: 5000,
      projectTokens: 2_000_000,
    });
  });

  it("reads old stored state without a budget as the defaults", () => {
    expect(readBudgetState({})).toEqual(emptyBudget());
  });
});

describe("task budget", () => {
  const settings = { ...DEFAULT_BUDGET, taskSteps: 10, taskTokens: 1000 };

  it("stops at the step cap and at the token cap, whichever comes first", () => {
    expect(taskOverBudget(settings, task({ steps: 9, usage: { input: 100, output: 100 } }))).toBeNull();
    expect(taskOverBudget(settings, task({ steps: 10 }))).toContain("step budget (10 of 10 model steps)");
    expect(taskOverBudget(settings, task({ steps: 2, usage: { input: 900, output: 100 } }))).toContain(
      "token budget (1,000 of 1,000 tokens)",
    );
  });

  it("each grant of more budget adds one allowance, and old tasks without counts are unaffected", () => {
    expect(taskCaps(settings, { extended: 2 })).toEqual({ steps: 30, tokens: 3000 });
    expect(taskOverBudget(settings, task({ steps: 10, extended: 1 }))).toBeNull();
    expect(taskOverBudget(settings, task())).toBeNull();
  });

  it("asks the user to continue with more budget or skip", () => {
    const question = budgetQuestion("it used its step budget");
    expect(question.options[0]).toBe(CONTINUE_OPTION);
    expect(question.text).toContain("it used its step budget");
  });
});

describe("project budget", () => {
  const settings = { ...DEFAULT_BUDGET, projectSteps: 100, projectTokens: 5000 };

  it("holds the backlog when either cap is reached", () => {
    expect(projectOverBudget(settings, { steps: 99, tokens: 4999 })).toBeNull();
    expect(projectOverBudget(settings, { steps: 100, tokens: 0 })).toContain("step budget");
    expect(projectOverBudget(settings, { steps: 0, tokens: 5000 })).toContain("token budget");
  });

  it("reports use for the running task, else the latest, with its extended caps", () => {
    const view = budgetView({ ...emptyBudget(), settings }, { steps: 100, tokens: 1 }, [
      task({ id: "a", status: "completed" }),
      task({ id: "b", steps: 3, extended: 1 }),
    ]);
    expect(view).toMatchObject({ paused: true, task: { id: "b", steps: 3, stepCap: DEFAULT_BUDGET.taskSteps * 2 } });
  });
});

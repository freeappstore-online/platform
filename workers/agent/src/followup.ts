import { BUDGET_LIMITS } from "../../../packages/cli/src/lib/backlog";

/** The ceiling a task's step budget can be raised to; the budget stops a task well before it by default. */
export const MAX_MODEL_STEPS = BUDGET_LIMITS.taskSteps.max;
/** Rounds of tool reads (build logs, fetches) after the model's own step, per turn. */
export const MAX_INFRA_FOLLOWUPS = 10;

/** What the model is told after its tool reads ran: the original request again, so a read is never taken for the finished task. */
export function continuationPrompt(message: string, hasError: boolean): string {
  const goal = `Original user request: ${JSON.stringify(message.slice(0, 4096))}.`;
  const task = hasError
    ? "The last tool returned an error. Continue the original task using the evidence, fixing the cause when possible."
    : "The diagnostic read completed. Use its evidence to continue the original task; the read alone does not mean the task is complete.";
  return `${goal}\n${task}\nUse tools for remaining work. If blocked, explain the concrete blocker.`;
}

export const ACTION_LIMIT_NOTICE = "Stopped at this turn's automatic action limit. Your files are saved. Send a message to continue.";

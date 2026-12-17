import { readActivity, safeActivityPath, type ToolActivity } from "../../../packages/cli/src/lib/agent-activity";
import { MAX_TASK_ACTIVITIES, type PromptTask, type TaskUsage } from "../../../packages/cli/src/lib/prompt-tasks";

export { MAX_PROMPT_TASKS, type PromptTask } from "../../../packages/cli/src/lib/prompt-tasks";
export const TASK_IDS_KEY = "promptTaskIds";
export const taskKey = (id: string) => `promptTask:${id}`;

/** Defensive redaction of familiar credential forms; never stores AI configuration. */
export function taskText(value: string, limit = 4000): string {
  return value
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AIza[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|Bearer\s+[A-Za-z0-9._~-]{12,})\b/gi,
      "[redacted]",
    )
    .slice(0, limit);
}

function mergeTaskActivity(previous: ToolActivity, activity: ToolActivity): ToolActivity {
  const rank = { preparing: 0, queued: 1, running: 2, unconfirmed: 3, interrupted: 3, completed: 4, failed: 5 };
  if (rank[previous.phase] > rank[activity.phase]) return previous;
  const merged = { ...previous, ...activity };
  if (activity.name === "search_files") {
    delete merged.query;
    delete merged.queryRedacted;
    delete merged.searchResult;
    if (activity.query) merged.query = activity.query;
    if (activity.queryRedacted) merged.queryRedacted = true;
    if (activity.searchResult) merged.searchResult = activity.searchResult;
  }
  return merged;
}

export function taskEvents(task: PromptTask, events: Array<{ type: string; data: string }>): PromptTask {
  const activities = [...task.activities];
  let deployment = task.deployment;
  for (const event of events) {
    try {
      const input = JSON.parse(event.data);
      if (
        event.type === "deploy_status" &&
        ["provisioning", "pushing", "building", "verifying", "deploying", "live", "error"].includes(input.phase)
      )
        deployment = input.phase;
      if (!["tool_call", "tool_progress", "tool_result"].includes(event.type)) continue;
      const activity = readActivity({ ...input, name: input.name ?? input.tool, turnId: task.id }, "unconfirmed");
      if (!activity) continue;
      const index = activities.findIndex((row) => row.id === activity.id);
      if (index < 0) activities.push(activity);
      else activities[index] = mergeTaskActivity(activities[index]!, activity);
    } catch {
      /* Unretained details remain unknown. */
    }
  }
  return {
    ...task,
    ...(activities.length > MAX_TASK_ACTIVITIES ? { truncated: true } : {}),
    activities: activities.slice(-MAX_TASK_ACTIVITIES),
    ...(deployment ? { deployment } : {}),
  };
}

export function taskChanges(task: PromptTask, before: Record<string, string>, after: Map<string, string>): PromptTask {
  const paths = new Set([...Object.keys(before), ...after.keys()]);
  const changed = [...paths]
    .filter((path) => before[path] !== after.get(path))
    .flatMap((path) => {
      const safe = safeActivityPath(path);
      return safe ? [safe] : [];
    });
  return { ...task, changedFiles: [...new Set([...task.changedFiles, ...changed])].slice(0, 50) };
}

/** Add one model call's tokens to the prompt's running total. */
export function taskUsage(task: PromptTask, more: TaskUsage): PromptTask {
  const total: TaskUsage = { ...(task.usage ?? { input: 0, output: 0 }) };
  total.input += more.input;
  total.output += more.output;
  if (more.cacheRead) total.cacheRead = (total.cacheRead ?? 0) + more.cacheRead;
  if (more.cacheWrite) total.cacheWrite = (total.cacheWrite ?? 0) + more.cacheWrite;
  return { ...task, usage: total };
}

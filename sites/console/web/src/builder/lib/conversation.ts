import { activityLabel, type ToolActivity } from "../../../../../../packages/cli/src/lib/agent-activity";
import type { ActivityMessage } from "./agent-progress";

/** One message to render, or a run of tool actions condensed into one line. */
export type TurnItem =
  | { kind: "message"; message: ActivityMessage; index: number }
  | { kind: "actions"; text: string; activities: ToolActivity[]; failed: boolean };

/** A prompt and everything the agent did for it. Messages before the first prompt have no prompt. */
export interface Turn {
  key: string;
  prompt?: ActivityMessage & { index: number };
  items: TurnItem[];
}

const FILE_VERBS: Record<string, string> = { read_file: "Read", write_file: "Wrote", edit_file: "Edited", delete_file: "Deleted" };

/** web/src/ is where nearly every file lives; dropping it keeps a condensed line readable. */
const shortPath = (path: string) => path.replace(/^web\/src\//, "");

/** Consecutive completed reads (or writes, deletes) of different files become one "Read a, b, c". */
export function condenseActivities(activities: ToolActivity[]): string {
  const parts: string[] = [];
  let run: { verb: string; paths: string[] } | null = null;
  for (const activity of activities) {
    const verb = activity.phase === "completed" && activity.path ? FILE_VERBS[activity.name] : undefined;
    if (verb && run?.verb === verb) {
      run.paths.push(shortPath(activity.path!));
      continue;
    }
    if (run) parts.push(`${run.verb} ${run.paths.join(", ")}`);
    run = verb ? { verb, paths: [shortPath(activity.path!)] } : null;
    if (!verb) parts.push(activityLabel(activity));
  }
  if (run) parts.push(`${run.verb} ${run.paths.join(", ")}`);
  return parts.join(" · ");
}

/** Split the chat at each prompt. Runs of tool actions are condensed; a search keeps its own details row. */
export function groupTurns(messages: ActivityMessage[]): Turn[] {
  const turns: Turn[] = [{ key: "intro", items: [] }];
  let pending: ToolActivity[] = [];
  const flush = () => {
    if (!pending.length) return;
    turns.at(-1)!.items.push({
      kind: "actions",
      text: condenseActivities(pending),
      activities: pending,
      failed: pending.some((activity) => activity.phase === "failed"),
    });
    pending = [];
  };
  messages.forEach((message, index) => {
    if (message.role === "tool" && message.activity && message.activity.name !== "search_files") {
      pending.push(message.activity);
      return;
    }
    flush();
    if (message.role === "user") turns.push({ key: message.turnId ?? `prompt-${index}`, prompt: { ...message, index }, items: [] });
    else turns.at(-1)!.items.push({ kind: "message", message, index });
  });
  flush();
  return turns[0]!.items.length ? turns : turns.slice(1);
}

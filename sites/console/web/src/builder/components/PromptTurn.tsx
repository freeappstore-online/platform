import type { ReactNode } from "react";
import type { PromptTask } from "../../../../../../packages/cli/src/lib/prompt-tasks";
import type { Turn } from "../lib/conversation";

const STATUS: Record<PromptTask["status"], [string, string]> = {
  running: ["Running", "text-warning"],
  completed: ["Done", "text-success"],
  failed: ["Unfinished", "text-danger"],
  interrupted: ["Interrupted", "text-danger"],
};

function seconds(task: PromptTask): string | null {
  return task.completedAt === undefined ? null : `${Math.max(0, Math.round((task.completedAt - task.startedAt) / 1000))}s`;
}

/** One prompt and what the agent did for it, folded to a one-line summary when closed (#1020). */
export function PromptTurn({
  turn,
  task,
  open,
  onToggle,
  renderMessage,
}: {
  turn: Turn;
  task?: PromptTask;
  open: boolean;
  onToggle: (open: boolean) => void;
  renderMessage: (item: Extract<Turn["items"][number], { kind: "message" }>) => ReactNode;
}) {
  const status = task ? STATUS[task.status] : null;
  const failedChecks = task?.checks?.filter((check) => check.status === "fail") ?? [];
  const meta = [
    task && seconds(task),
    task?.changedFiles.length ? `${task.changedFiles.length} ${task.changedFiles.length === 1 ? "file" : "files"}` : null,
    task?.checks?.length ? (failedChecks.length ? `${failedChecks.length} check${failedChecks.length === 1 ? "" : "s"} failed` : "checks passed") : null,
  ].filter(Boolean);

  return (
    <details
      open={open}
      onToggle={(event) => onToggle((event.currentTarget as HTMLDetailsElement).open)}
      className="rounded-control-sm border border-line"
    >
      <summary className="flex min-h-10 cursor-pointer items-center gap-2 px-2 py-1.5 text-[0.82rem]">
        {status && <span className={`shrink-0 text-xs font-semibold ${status[1]}`}>{status[0]}</span>}
        <span className={`min-w-0 flex-1 break-words ${open ? "" : "line-clamp-1"}`}>{turn.prompt?.content}</span>
        {meta.length > 0 && <span className="shrink-0 text-xs text-muted">{meta.join(" · ")}</span>}
      </summary>
      <div className="flex flex-col gap-2 border-t border-line p-2">
        {turn.items.map((item, i) =>
          item.kind === "message" ? (
            renderMessage(item)
          ) : (
            <p
              key={`actions-${i}`}
              className={`m-0 self-start max-w-[88%] rounded-[0.35rem] border border-line bg-panel px-2 py-1 font-[monospace] text-[0.72rem] [word-break:break-word] ${item.failed ? "text-danger" : "text-muted"}`}
            >
              {item.text}
            </p>
          ),
        )}
        {task && task.status !== "running" && (
          <div className="text-xs text-muted">
            {task.reason && <p className="m-0 whitespace-pre-wrap break-words">{task.reason}</p>}
            {task.result && <p className="m-0 whitespace-pre-wrap break-words">{task.result}</p>}
            {task.deployment && <p className="m-0">Publishing: {task.deployment}</p>}
            {failedChecks.length > 0 && <p className="m-0">Failed checks: {failedChecks.map((check) => check.name).join(", ")}</p>}
            {task.changedFiles.length > 0 && <p className="m-0 break-words">Changed: {task.changedFiles.join(", ")}</p>}
          </div>
        )}
      </div>
    </details>
  );
}

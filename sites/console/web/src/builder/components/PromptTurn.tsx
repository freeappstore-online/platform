import { type ReactNode, useState } from "react";
import type { PromptTask } from "../../../../../../packages/cli/src/lib/prompt-tasks";
import type { Turn } from "../lib/conversation";

// Label (screen readers and tooltip), dot colour and the tile's left edge: colour carries the state, not words.
const STATUS: Record<PromptTask["status"], [string, string, string]> = {
  running: ["Running", "bg-warning animate-pulse", "border-l-warning"],
  needs_input: ["Needs you", "bg-accent animate-pulse", "border-l-accent"],
  completed: ["Done", "bg-success", "border-l-success"],
  failed: ["Unfinished", "bg-danger", "border-l-danger"],
  interrupted: ["Interrupted", "bg-danger", "border-l-danger"],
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
  onAnswer,
  answerDisabled,
}: {
  turn: Turn;
  task?: PromptTask;
  open: boolean;
  onToggle: (open: boolean) => void;
  renderMessage: (item: Extract<Turn["items"][number], { kind: "message" }>) => ReactNode;
  /** Answers the question this task is waiting on; the task resumes. */
  onAnswer?: (answer: string) => void;
  answerDisabled?: boolean;
}) {
  const [answer, setAnswer] = useState("");
  const answerNow = (text: string) => {
    if (!text.trim() || answerDisabled || !onAnswer) return;
    onAnswer(text.trim());
    setAnswer("");
  };
  const status = task ? STATUS[task.status] : null;
  const failedChecks = task?.checks?.filter((check) => check.status === "fail") ?? [];
  const tokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n));
  const meta = [
    task && seconds(task),
    task?.changedFiles.length ? `${task.changedFiles.length} ${task.changedFiles.length === 1 ? "file" : "files"}` : null,
    task?.usage && (task.usage.input || task.usage.output) ? `${tokens(task.usage.input)} in · ${tokens(task.usage.output)} out` : null,
    task?.checks?.length ? (failedChecks.length ? `${failedChecks.length} check${failedChecks.length === 1 ? "" : "s"} failed` : "checks passed") : null,
  ].filter(Boolean);

  return (
    <details
      open={open}
      onToggle={(event) => onToggle((event.currentTarget as HTMLDetailsElement).open)}
      className={`group shrink-0 overflow-hidden rounded-lg border border-l-[3px] border-line bg-paper shadow-sm ${status ? status[2] : "border-l-line"}`}
    >
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 px-2 py-1 text-[0.82rem] hover:bg-panel-hover [&::-webkit-details-marker]:hidden">
        <span aria-hidden className="shrink-0 text-[0.7rem] text-muted transition-transform group-open:rotate-90">▶</span>
        {status && <span title={status[0]} className={`h-2 w-2 shrink-0 rounded-full ${status[1]}`}><span className="sr-only">{status[0]}</span></span>}
        <span title={open ? undefined : [status?.[0], ...meta].filter(Boolean).join(" · ")} className={`min-w-0 flex-1 break-words text-[0.86rem] font-semibold tracking-[-0.005em] text-ink-strong ${open ? "" : "line-clamp-1"}`}>{turn.prompt?.content}</span>
        {task?.status === "needs_input" && <span className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[0.68rem] font-semibold text-white">Needs you</span>}
        {open && meta.length > 0 && <span className="shrink-0 text-xs text-muted">{meta.join(" · ")}</span>}
      </summary>
      <div className="flex flex-col gap-1.5 border-t border-line bg-panel px-1.5 py-1.5">
        {turn.items.map((item, i) =>
          item.kind === "message" ? (
            renderMessage(item)
          ) : (
            <p
              key={`actions-${i}`}
              className={`m-0 self-start max-w-full rounded-[0.35rem] border border-line bg-paper px-1.5 py-0.5 font-[monospace] text-[0.72rem] [word-break:break-word] ${item.failed ? "text-danger" : "text-muted"}`}
            >
              {item.text}
            </p>
          ),
        )}
        {task?.status === "needs_input" && (
          <div className="flex flex-col gap-1.5 rounded-[0.35rem] border border-accent bg-paper p-1.5">
            <p className="m-0 whitespace-pre-wrap break-words text-[0.84rem] font-semibold text-ink-strong">{task.question}</p>
            {task.options && task.options.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {task.options.map((option) => (
                  <button
                    key={option}
                    type="button"
                    disabled={answerDisabled}
                    onClick={() => answerNow(option)}
                    className="cursor-pointer rounded-full border border-line bg-panel px-2 py-0.5 text-xs font-semibold text-ink disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {option}
                  </button>
                ))}
              </div>
            )}
            <form
              className="flex gap-1"
              onSubmit={(event) => {
                event.preventDefault();
                answerNow(answer);
              }}
            >
              <input
                value={answer}
                onChange={(event) => setAnswer(event.target.value)}
                disabled={answerDisabled}
                aria-label="Your answer"
                placeholder={answerDisabled ? "Wait for the current build to finish" : "Type your answer"}
                maxLength={6000}
                className="min-w-0 flex-1 rounded-[0.35rem] border border-line bg-paper px-1.5 py-1 text-[0.84rem] text-ink"
              />
              <button
                type="submit"
                disabled={answerDisabled || !answer.trim()}
                className="cursor-pointer rounded-[0.35rem] border-0 bg-accent px-2.5 py-1 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                Answer
              </button>
            </form>
          </div>
        )}
        {task && task.status !== "running" && task.status !== "needs_input" && (
          <div className="px-0.5 text-xs text-muted">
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

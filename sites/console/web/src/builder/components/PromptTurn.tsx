import { type ReactNode, useState } from "react";
import type { PromptTask } from "../../../../../../packages/cli/src/lib/prompt-tasks";
import type { Turn } from "../lib/conversation";
import { Markdown } from "./Markdown";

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

export const taskStatus = (task?: PromptTask) => (task ? STATUS[task.status] : null);

export function taskMeta(task?: PromptTask): string[] {
  const failedChecks = task?.checks?.filter((check) => check.status === "fail") ?? [];
  const tokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n));
  return [
    task && seconds(task),
    task?.changedFiles.length ? `${task.changedFiles.length} ${task.changedFiles.length === 1 ? "file" : "files"}` : null,
    task?.usage && (task.usage.input || task.usage.output) ? `${tokens(task.usage.input)} in · ${tokens(task.usage.output)} out` : null,
    task?.checks?.length ? (failedChecks.length ? `${failedChecks.length} check${failedChecks.length === 1 ? "" : "s"} failed` : "checks passed") : null,
  ].filter((part): part is string => !!part);
}

/** One task in the backlog view: status dot, title and a little meta. Opens the task's own view (#1044). */
export function TaskRow({ title, task, onOpen }: { title: string; task?: PromptTask; onOpen: () => void }) {
  const status = taskStatus(task);
  const info = taskMeta(task);
  return (
    <button
      type="button"
      onClick={onOpen}
      title={[status?.[0], ...info].filter(Boolean).join(" · ")}
      className={`flex min-h-9 w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-l-[3px] border-line bg-paper px-2 py-1 text-left text-[0.82rem] shadow-sm hover:bg-panel-hover ${status ? status[2] : "border-l-line"}`}
    >
      {status && <span className={`h-2 w-2 shrink-0 rounded-full ${status[1]}`}><span className="sr-only">{status[0]}</span></span>}
      <span className="min-w-0 flex-1 truncate text-[0.86rem] font-semibold tracking-[-0.005em] text-ink-strong">{title}</span>
      {task?.origin === "fix" && <span className="shrink-0 rounded-full bg-danger px-1.5 py-0.5 text-[0.68rem] font-semibold text-white">Fix</span>}
      {task?.status === "needs_input" && <span className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[0.68rem] font-semibold text-white">Needs you</span>}
      {info[0] && <span className="shrink-0 text-xs text-muted">{info[0]}</span>}
      <span aria-hidden className="shrink-0 text-muted">›</span>
    </button>
  );
}

/** A task's own conversation: the prompt, replies, condensed actions, the result, and a reply box when it waits for the user. */
export function TaskThread({
  turn,
  task,
  renderMessage,
  onAnswer,
  answerDisabled,
}: {
  turn: Turn;
  task?: PromptTask;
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
  const failedChecks = task?.checks?.filter((check) => check.status === "fail") ?? [];
  // The result is often the agent's final reply again; show it only when it adds something.
  const replies = turn.items.flatMap((item) => (item.kind === "message" && item.message.role === "assistant" ? [item.message.content.trim()] : []));
  const result = task?.result?.trim();
  const showResult = !!result && !replies.some((reply) => reply === result || reply.endsWith(result));
  const waiting = task?.status === "needs_input";
  // A finished task takes a follow-up in its own thread (#1053); a publish has no conversation.
  const canFollowUp = !!task && !waiting && task.status !== "running" && task.origin !== "publish" && !!onAnswer;
  const replyForm = (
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
          aria-label={waiting ? "Your answer" : "Follow up on this task"}
          placeholder={answerDisabled ? "Wait for the current build to finish" : waiting ? "Type your answer" : "Follow up on this task"}
          maxLength={6000}
          className="min-w-0 flex-1 rounded-[0.35rem] border border-line bg-paper px-1.5 py-1 text-[0.84rem] text-ink"
        />
        <button
          type="submit"
          disabled={answerDisabled || !answer.trim()}
          className="cursor-pointer rounded-[0.35rem] border-0 bg-accent px-2.5 py-1 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
        >
          {waiting ? "Answer" : "Send"}
        </button>
      </form>
  );
  return (
    <div className="flex flex-col gap-1.5">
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
          {replyForm}
        </div>
      )}
      {task && task.status !== "running" && task.status !== "needs_input" && (
        <div className="px-0.5 text-xs text-muted">
          {task.reason && <p className="m-0 whitespace-pre-wrap break-words">{task.reason}</p>}
          {showResult && result && <div className="text-[0.82rem] text-ink"><Markdown text={result} /></div>}
          {task.deployment && <p className="m-0">Publishing: {task.deployment}</p>}
          {failedChecks.length > 0 && <p className="m-0">Failed checks: {failedChecks.map((check) => check.name).join(", ")}</p>}
          {task.changedFiles.length > 0 && <p className="m-0 break-words">Changed: {task.changedFiles.join(", ")}</p>}
        </div>
      )}
      {canFollowUp && replyForm}
    </div>
  );
}

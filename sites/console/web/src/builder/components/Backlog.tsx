import { useState } from "react";
import type { BacklogItem } from "../../../../../../packages/cli/src/lib/backlog";

const iconButton =
  "inline-flex h-7 min-w-7 shrink-0 cursor-pointer items-center justify-center rounded-[0.35rem] border-0 bg-transparent px-1 text-[0.85rem] text-muted hover:bg-panel-hover disabled:cursor-default disabled:opacity-30";

/**
 * The tasks that have not started, in the order they will run (#1044). The server runs them one at a
 * time. A new app's first backlog is only a proposal: it shows Approve, and every row can be edited first.
 */
export function Backlog({
  items,
  awaitingApproval,
  held,
  paused,
  onResume,
  onApprove,
  onMove,
  onRemove,
  onEdit,
}: {
  items: BacklogItem[];
  awaitingApproval: boolean;
  /** The next task is held back by a task waiting for the user's answer. */
  held: boolean;
  /** The user paused the backlog: nothing starts or publishes until Resume (#1049). */
  paused: boolean;
  onResume: () => void;
  onApprove: () => void;
  onMove: (id: string, delta: -1 | 1) => void;
  onRemove: (id: string) => void;
  onEdit: (id: string, patch: { title: string; prompt: string }) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  if (items.length === 0 && !paused) return null;
  const startEdit = (item: BacklogItem) => {
    setEditing(item.id);
    setTitle(item.title);
    setPrompt(item.prompt);
  };
  return (
    <section
      aria-label="Upcoming tasks"
      className={`flex shrink-0 flex-col gap-1 rounded-lg border p-1.5 ${awaitingApproval ? "border-accent bg-paper" : "border-dashed border-line"}`}
    >
      <div className="flex min-h-8 items-center gap-1.5">
        <p className="m-0 min-w-0 flex-1 text-xs text-muted">
          {awaitingApproval
            ? `Proposed plan · ${items.length} ${items.length === 1 ? "task" : "tasks"} · edit, reorder, then approve to start`
            : `${paused ? "Paused · " : ""}Up next · ${items.length} · one at a time, in this order${held ? " · held while a task waits for your answer" : ""}`}
        </p>
        {paused && (
          <button
            type="button"
            onClick={onResume}
            aria-label="Resume backlog"
            title="Start the tasks again"
            className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-[0.35rem] border-0 bg-accent px-2.5 text-xs font-semibold text-white"
          >
            <span aria-hidden>▶</span> Resume
          </button>
        )}
        {awaitingApproval && (
          <button
            type="button"
            onClick={onApprove}
            aria-label="Approve backlog"
            title="Approve and start the first task"
            className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-[0.35rem] border-0 bg-accent px-2.5 text-xs font-semibold text-white"
          >
            <span aria-hidden>✓</span> Approve
          </button>
        )}
      </div>
      <ol className="m-0 flex list-none flex-col gap-1 p-0">
        {items.map((item, index) => (
          <li key={item.id} className="flex flex-col gap-1 rounded-[0.35rem] border border-line bg-panel px-1.5 py-1">
            <div className="flex items-center gap-1">
              <span className="w-4 shrink-0 text-center text-xs font-semibold text-muted">{index + 1}</span>
              <span className="min-w-0 flex-1 break-words text-[0.84rem] font-semibold text-ink-strong" title={item.prompt}>
                {item.title}
              </span>
              {item.origin === "fix" && (
                <span title={`Fix, attempt ${item.attempt}`} className="shrink-0 rounded-full bg-danger px-1.5 py-0.5 text-[0.68rem] font-semibold text-white">
                  Fix {item.attempt}
                </span>
              )}
              <button type="button" className={iconButton} onClick={() => onMove(item.id, -1)} disabled={index === 0} aria-label={`Move upcoming task ${index + 1} earlier`} title="Run earlier">↑</button>
              <button type="button" className={iconButton} onClick={() => onMove(item.id, 1)} disabled={index === items.length - 1} aria-label={`Move upcoming task ${index + 1} later`} title="Run later">↓</button>
              <button type="button" className={iconButton} onClick={() => (editing === item.id ? setEditing(null) : startEdit(item))} aria-label={`Edit upcoming task ${index + 1}`} aria-expanded={editing === item.id} title="Edit">✎</button>
              <button type="button" className={`${iconButton} text-danger`} onClick={() => onRemove(item.id)} aria-label={`Remove upcoming task ${index + 1}`} title="Remove from the backlog">✕</button>
            </div>
            {editing === item.id && (
              <form
                className="flex flex-col gap-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (prompt.trim()) onEdit(item.id, { title: title.trim(), prompt: prompt.trim() });
                  setEditing(null);
                }}
              >
                <input
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  aria-label={`Title of upcoming task ${index + 1}`}
                  maxLength={80}
                  className="rounded-[0.35rem] border border-line bg-paper px-1.5 py-1 text-[0.84rem] text-ink"
                />
                <textarea
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value)}
                  aria-label={`Prompt of upcoming task ${index + 1}`}
                  rows={3}
                  className="resize-y rounded-[0.35rem] border border-line bg-paper px-1.5 py-1 font-[inherit] text-[0.84rem] text-ink"
                />
                <div className="flex justify-end gap-1">
                  <button type="button" onClick={() => setEditing(null)} className="cursor-pointer rounded-[0.35rem] border border-line bg-transparent px-2 py-1 text-xs text-muted">Cancel</button>
                  <button type="submit" disabled={!prompt.trim()} className="cursor-pointer rounded-[0.35rem] border-0 bg-accent px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-50">Save</button>
                </div>
              </form>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

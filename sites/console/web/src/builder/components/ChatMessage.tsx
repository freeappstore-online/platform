/** Chat message bubble — user, assistant, tool, or system.
 *  User/assistant bubbles get Speak + Copy actions beneath the content. */

import { useState } from "react";
import { Markdown } from "./Markdown";
import { activityLabel, readActivity, type ToolActivity } from "../../../../../../packages/cli/src/lib/agent-activity";

const ROLE_CLASSES: Record<string, string> = {
  user: "self-end bg-accent text-white rounded-xl rounded-br-[0.15rem] px-3 py-[0.55rem] text-[0.86rem]",
  assistant: "self-start bg-panel border border-line rounded-xl rounded-bl-[0.15rem] px-3 py-[0.55rem] text-[0.86rem]",
  tool: "self-start bg-panel border border-line text-muted rounded-[0.35rem] px-2 py-1 text-[0.72rem] font-[monospace]",
  system: "self-center text-muted bg-transparent rounded-xl px-3 py-[0.55rem] text-[0.78rem]",
};

interface Props {
  role: string;
  content: string;
  canSpeak?: boolean;   // the selected speech mode is available
  speaking?: boolean;   // this message is currently being spoken
  onSpeak?: () => void;
  activity?: ToolActivity;
}

export function ChatMessage({ role, content, canSpeak, speaking, onSpeak, activity }: Props) {
  const [copied, setCopied] = useState(false);
  const useMarkdown = role === "assistant";
  const showActions = (role === "user" || role === "assistant") && content.trim().length > 0;
  const onAccent = role === "user"; // white text bubble → actions need light color

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch { /* clipboard blocked — ignore */ }
  };

  const actionColor = onAccent ? "text-white/75" : "text-muted";
  const actionBtn = "inline-flex min-h-7 min-w-7 cursor-pointer items-center justify-center rounded-control-sm border-none bg-transparent p-1 text-[0.8rem] leading-none";
  const bubble = ROLE_CLASSES[role] ?? "rounded-xl px-3 py-[0.55rem] text-[0.86rem]";
  const search = role === "tool" && activity?.name === "search_files" ? readActivity(activity, activity.phase) : null;
  const searchOutcome = search?.searchResult
    ? `${search.searchResult.matchCount} ${search.searchResult.matchCount === 1 ? "match" : "matches"} in ${search.searchResult.fileCount} ${search.searchResult.fileCount === 1 ? "file" : "files"}.`
    : search?.phase === "failed" ? "Search failed; no result was confirmed."
    : search?.phase === "completed" ? "Result details were not retained."
    : search?.phase === "unconfirmed" || search?.phase === "interrupted" ? "No search result was confirmed."
    : "Waiting for the search result.";

  return (
    <div className={`max-w-[88%] leading-normal [word-break:break-word] ${useMarkdown ? "" : "whitespace-pre-wrap"} ${bubble}`}>
      {search ? (
        <>
          <div>{activityLabel(search)}</div>
          <details className="mt-1 font-sans text-xs">
            <summary className="min-h-10 cursor-pointer content-center">Search details</summary>
            <dl className="m-0 grid min-w-0 gap-1 py-1">
              <div><dt className="inline font-semibold">Query: </dt><dd className="m-0 inline break-words">{search.query ?? (search.queryRedacted ? "Hidden because it may contain sensitive text." : "Not retained for this activity.")}</dd></div>
              <div><dt className="inline font-semibold">Scope: </dt><dd className="m-0 inline">Saved project files. Installed dependencies are not searched.</dd></div>
              <div><dt className="inline font-semibold">Results: </dt><dd className="m-0 inline">{searchOutcome}</dd></div>
            </dl>
            {!!search.searchResult?.references.length && (
              <ul className="m-0 list-none space-y-1 p-0 font-mono">
                {search.searchResult.references.map((reference) => <li key={`${reference.path}:${reference.line}`} className="break-all">{reference.path}:{reference.line}</li>)}
              </ul>
            )}
            {search.searchResult?.referencesLimited && <p className="mb-0 mt-1">Up to 10 safe file/line references are shown.</p>}
          </details>
        </>
      ) : useMarkdown ? <Markdown text={content} /> : content}
      {showActions && (
        <div className="flex gap-0.5 mt-1 -ml-1 opacity-85">
          {canSpeak && (
            <button
              type="button"
              onClick={onSpeak}
              title={speaking ? "Stop" : "Speak this message"}
              aria-label={speaking ? "Stop speaking" : "Speak this message"}
              className={`${actionBtn} ${speaking ? (onAccent ? "text-white" : "text-accent") : actionColor}`}
            >
              <span aria-hidden>{speaking ? "■" : "🔊"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={copy}
            title="Copy this message"
            aria-label="Copy this message"
            className={`${actionBtn} ${copied ? (onAccent ? "text-white" : "text-success") : actionColor}`}
          >
            <span aria-hidden>{copied ? "✓" : "⧉"}</span>
          </button>
        </div>
      )}
    </div>
  );
}

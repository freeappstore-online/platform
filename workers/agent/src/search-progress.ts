import type { Message, ToolCall, ToolResult } from "./providers/types";

const SEARCH_STREAK_LIMIT = 4;
const MAX_EVIDENCE = 16;

/** Bounded working metadata only; source, queries and tool results are not copied into diagnostics. */
export interface SearchProgress {
  unchanged: number;
  nudged: boolean;
  evidence: string[];
}

export const SEARCH_PROGRESS_ERROR =
  "Search stopped because repeated queries returned no new project evidence. This request is unfinished; your files are saved. Project searches do not include installed SDK code. Continue with a different approach or identify the concrete blocker.";

export function searchProgressPrompt(message: string): string {
  return `Original user request: ${JSON.stringify(message.slice(0, 4096))}.\nRepeated searches have returned no new project evidence. Search covers only the saved project files, not installed packages or SDK source. Use the evidence already available, inspect a relevant file or supported SDK documentation, or explain the concrete blocker. Do not repeat unchanged searches or make arbitrary edits just to appear to progress.`;
}

async function evidenceKey(call: ToolCall, content: string): Promise<string> {
  const scope = call.name === "search_files" ? "" : String(call.input.path ?? "").slice(0, 256);
  const normalized = content
    .slice(0, 1500)
    .split("\n")
    .map((line) => line.trim())
    .sort()
    .join("\n");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${call.name}\n${scope}\n${normalized}`));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function observe(progress: SearchProgress, call: ToolCall, result: ToolResult): Promise<boolean> {
  const search = call.name === "search_files";
  if (!search && !["read_file", "list_files", "run_compliance_check", "install_capabilities"].includes(call.name)) return false;
  const empty = !result.content.trim() || /^No matches for /i.test(result.content);
  const failed = result.isError === true || /^Error:/i.test(result.content);
  if (failed || empty) {
    if (search) progress.unchanged++;
    return search;
  }
  const key = await evidenceKey(call, result.content);
  if (progress.evidence.includes(key)) {
    if (search) progress.unchanged++;
    return search;
  }
  progress.evidence.push(key);
  progress.evidence = progress.evidence.slice(-MAX_EVIDENCE);
  progress.unchanged = 0;
  return search;
}

/** Count evidence, not changing query wording; repeated reads cannot reset an empty-search streak. */
export async function searchProgress(
  previous: SearchProgress | undefined,
  messages: Message[],
  filesChanged: boolean,
  alreadyNudged = false,
): Promise<{ progress: SearchProgress; action?: "nudge" | "stop" }> {
  const progress: SearchProgress = {
    unchanged: filesChanged ? 0 : (previous?.unchanged ?? 0),
    nudged: previous?.nudged === true || alreadyNudged,
    evidence: filesChanged ? [] : [...(previous?.evidence ?? [])].slice(-MAX_EVIDENCE),
  };
  const calls = new Map(messages.flatMap((message) => message.toolCalls ?? []).map((call) => [call.id, call]));
  let searched = false;
  for (const result of messages.flatMap((message) => message.toolResults ?? [])) {
    const call = calls.get(result.id);
    if (!call) continue;
    if (await observe(progress, call, result)) searched = true;
  }
  // A real source change wins over searches in the same batch. It may make a
  // previously empty query useful and must not be replaced with a stall notice.
  if (filesChanged) progress.unchanged = 0;
  if (!searched || progress.unchanged < SEARCH_STREAK_LIMIT) return { progress };
  if (progress.nudged) return { progress, action: "stop" };
  progress.nudged = true;
  progress.unchanged = 0;
  return { progress, action: "nudge" };
}

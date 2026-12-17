import { activityLabel, readActivity } from "../../../packages/cli/src/lib/agent-activity.js";

type AgentStatus = {
  appId?: string | null;
  appUrl?: string | null;
  deployStatus?: { phase?: string; error?: string } | null;
  messageCount?: number;
  fileCount?: number;
  diagnostics?: {
    turn?: { phase?: string | null; loopIndex?: number | null; heartbeatAgeMs?: number | null; heartbeatStale?: boolean | null };
    steps?: {
      items?: Array<{
        name: string;
        phase: string;
        checks?: Array<{ name: string; status: string; remediation?: string }>;
        issues?: Array<{
          code: string;
          explanation: string;
          packageEntry?: string;
          file?: string;
          compilerCode?: string;
          expectedArguments?: number;
          actualArguments?: number;
        }>;
      }>;
    };
    turns?: Array<{
      id: string;
      status: string;
      usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
      question?: string | null;
      options?: string[];
    }>;
    errors?: Array<{ code: string; explanation: string; httpStatus?: number }>;
    preview?: {
      revision?: string;
      errors?: Array<{ code: string; explanation: string; packageEntry?: string; packageVersion?: string; importer?: string }>;
    };
    evidence?: { historicalLimit?: string };
  };
  devStatus?: { state?: string; detail?: string } | null;
};

type ActivityToolResult = { id: string; content?: string; isError?: boolean; phase?: string; searchResult?: unknown };
type ActivityToolCall = {
  id?: string;
  name: string;
  input?: { path?: string; id?: string; pattern?: string };
  phase?: string;
  queryRedacted?: boolean;
};

type ActivityMessage = {
  role: string;
  internal?: boolean;
  content?: string;
  toolCalls?: ActivityToolCall[];
  toolResults?: ActivityToolResult[];
};

function safeSummary(value: string, limit: number): string {
  return value
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|rk|pk|ghp|github_pat|AKIA)[-_][A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, limit);
}

type WaitingTask = { id: string; question?: string | null; options?: string[] };

/** A task paused on ask_user: what it asks and how to answer (agent_reply). */
export function needsYouLine(task: WaitingTask): string {
  const options = task.options?.length ? ` Suggested answers: ${task.options.map((option) => safeSummary(option, 100)).join(" | ")}.` : "";
  return `Needs you: task ${task.id} asks "${safeSummary(task.question ?? "", 600)}".${options} Answer with agent_build (session_id, task_id ${task.id}, prompt = the answer).`;
}

export function formatAgentStatus(sessionId: string, status: AgentStatus): string {
  const state = status.devStatus?.state ?? "unknown";
  const detail = status.devStatus?.detail ? ` — ${safeSummary(status.devStatus.detail, 200)}` : "";
  const lines = [
    `Session **${sessionId}**`,
    `Status: ${state}${detail}`,
    `App: ${status.appId ?? "(not deployed yet)"}`,
    `Deploy phase: ${status.deployStatus?.phase ?? "—"}${status.deployStatus?.error ? ` (${safeSummary(status.deployStatus.error, 200)})` : ""}`,
    status.appUrl ? `Live: ${status.appUrl}` : status.appId ? `URL (once live): https://${status.appId}.freeappstore.online` : "",
    `Messages: ${status.messageCount ?? 0}`,
    status.fileCount !== undefined ? `Files: ${status.fileCount}` : "",
  ].filter(Boolean);
  const diagnostics = status.diagnostics;
  if (diagnostics) {
    const turn = diagnostics.turn;
    if (turn?.phase)
      lines.push(
        `Turn: ${turn.phase}, loop ${turn.loopIndex ?? "unknown"}${turn.heartbeatAgeMs !== null && turn.heartbeatAgeMs !== undefined ? `, heartbeat ${Math.round(turn.heartbeatAgeMs / 1000)}s ago` : ""}${turn.heartbeatStale ? " (stale; read did not alter the turn)" : ""}`,
      );
    for (const step of diagnostics.steps?.items ?? []) {
      const failures = (step.checks ?? []).filter((check) => check.status === "fail");
      for (const check of failures) lines.push(`Check failed: ${check.name}${check.remediation ? ` — ${check.remediation}` : ""}`);
      for (const issue of step.issues ?? [])
        lines.push(
          `Build issue: ${issue.code} — ${issue.explanation}${issue.packageEntry ? ` Import: ${issue.packageEntry}.` : ""}${issue.file ? ` File: ${issue.file}.` : ""}${issue.compilerCode ? ` ${issue.compilerCode}.` : ""}`,
        );
      if (step.phase === "failed" && !failures.length)
        lines.push(`Step failed: ${step.name}; detailed cause unavailable in retained evidence.`);
    }
    for (const turn of diagnostics.turns ?? []) {
      if (turn.status === "needs_input") lines.push(needsYouLine(turn));
      if (!turn.usage) continue;
      const { input, output, cacheRead, cacheWrite } = turn.usage;
      lines.push(
        `Tokens ${turn.id.slice(0, 8)} (${turn.status}): ${input} in, ${output} out${cacheRead ? `, ${cacheRead} cache read` : ""}${cacheWrite ? `, ${cacheWrite} cache write` : ""}`,
      );
    }
    for (const error of (diagnostics.errors ?? []).slice(-3))
      lines.push(`Recorded error: ${error.code}${error.httpStatus ? ` (HTTP ${error.httpStatus})` : ""} — ${error.explanation}`);
    if (diagnostics.preview?.revision) lines.push(`Preview revision: ${diagnostics.preview.revision}`);
    for (const error of diagnostics.preview?.errors ?? [])
      lines.push(
        `Preview error: ${error.code} — ${error.explanation}${error.packageEntry ? ` Import: ${error.packageEntry}${error.packageVersion ? `@${error.packageVersion}` : ""}.` : ""}${error.importer ? ` File: ${error.importer}.` : ""}`,
      );
    lines.push("Diagnostics cover retained evidence only; missing historical causes and timings are unavailable.");
  }
  return lines.join("\n");
}

function isReportedError(result: ActivityToolResult): boolean {
  return (
    result.isError === true ||
    /^(?:error\b|deploy failed\b|build check failed\b|compliance check failed\b|tool .+ threw an error\b)/i.test(result.content ?? "")
  );
}

function renderToolResults(message: ActivityMessage, callsById: Map<string, ActivityToolCall>): string {
  const results = message.toolResults ?? [];
  if (!results.length) return "[tool result] No result details recorded.";
  return results
    .map((result) => {
      const call = callsById.get(result.id);
      const name = call?.name;
      if (name === "search_files") {
        const phase = isReportedError(result) ? "failed" : result.isError === false ? "completed" : "unconfirmed";
        const search = readActivity(
          {
            ...call,
            id: result.id,
            phase: isReportedError(result) ? "failed" : (result.phase ?? phase),
            searchResult: result.searchResult,
          },
          phase,
        );
        if (search) {
          const references = search.searchResult?.references.slice(0, 3).map((ref) => `${ref.path}:${ref.line}`) ?? [];
          return `[tool result] ${activityLabel(search)}${references.length ? `\n[matching project locations] ${references.join(", ")}` : ""}`;
        }
      }
      const outcome = isReportedError(result) ? "reported an error" : "completed";
      return `[tool result] ${name ?? "Tool"}: ${outcome}`;
    })
    .join("\n");
}

export function formatAgentActivity(
  sessionId: string,
  messages: ActivityMessage[],
  limit = 30,
  appName?: string | null,
  tasks: Array<WaitingTask & { status: string }> = [],
): string {
  // Automatic repair/nudge prompts belong to the platform, never the creator.
  // Keep any actual tool rows, but omit hidden model-facing instruction text.
  messages = messages.filter((message) => !message.internal || message.toolCalls?.length || message.toolResults?.length);
  if (!messages.length) return `Session **${sessionId}**: no messages yet.`;
  const recent = messages.slice(-limit);
  const callsById = new Map<string, ActivityToolCall>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) if (call.id) callsById.set(call.id, call);
  }
  const rendered = recent
    .map((message) => {
      if (message.toolCalls?.length) {
        const calls = message.toolCalls
          .map((call) => {
            if (call.name === "search_files") {
              const search = readActivity({ ...call, phase: "running" });
              if (search) return activityLabel(search);
            }
            const target = call.input?.path ?? call.input?.id;
            return `${call.name}${target ? `(${safeSummary(target, 120)})` : ""}`;
          })
          .join(", ");
        return `[agent → tools] ${calls}`;
      }
      if (message.role === "tool_result") return renderToolResults(message, callsById);
      if (message.role === "tool") return "[tool result] Outcome recorded.";
      return `**${safeSummary(message.role, 40)}:** ${(message.content ?? "").slice(0, 1200)}`;
    })
    .join("\n\n");
  const waiting = tasks.filter((task) => task.status === "needs_input").map(needsYouLine);
  return `Session **${sessionId}**${appName ? ` — ${safeSummary(appName, 100)}` : ""} (${messages.length} messages, showing ${recent.length}):\n\n${rendered}${waiting.length ? `\n\n${waiting.join("\n")}` : ""}`;
}

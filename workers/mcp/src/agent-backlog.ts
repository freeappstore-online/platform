import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isSessionId } from "./lib.js";
import { requirePermission, type SafetyContext, type TextResult, text } from "./safety.js";
import { readAgentSession } from "./session-ownership.js";

/** What the agent worker keeps of a project's backlog and orchestrator chat (#1044). */
export interface BacklogHistory {
  tasks?: Array<{
    id: string;
    status: string;
    title?: string;
    prompt?: string;
    origin?: string;
    attempt?: number;
    question?: string | null;
  }>;
  orchestrator?: {
    items?: Array<{ id: string; title: string; origin: string; attempt?: number }>;
    awaitingApproval?: boolean;
    messages?: Array<{ role: string; content: string }>;
    waiting?: string[];
    active?: boolean;
  };
}

const oneLine = (value: string, limit: number) =>
  value
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|rk|pk|ghp|github_pat|AKIA)[-_][A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);

const STATUS: Record<string, string> = {
  completed: "done",
  running: "running",
  needs_input: "needs you",
  failed: "unfinished",
  interrupted: "interrupted",
};

/** The backlog in order: finished and running tasks in time order, then the upcoming ones in the order they will run. */
export function formatBacklog(sessionId: string, history: BacklogHistory): string {
  const tasks = history.tasks ?? [];
  const view = history.orchestrator ?? {};
  const lines = [`Session **${sessionId}** backlog`];
  if (view.awaitingApproval)
    lines.push("Awaiting your approval: nothing runs until you approve (agent_backlog_edit action approve, or edit the order first).");
  lines.push("Started (oldest first):");
  if (!tasks.length) lines.push("  none yet");
  for (const task of tasks.slice(-20)) {
    const title = oneLine(task.title ?? task.prompt ?? "", 80);
    const origin = task.origin === "fix" ? ` (fix, attempt ${task.attempt ?? 1})` : "";
    lines.push(
      `  [${task.id.slice(0, 8)}] ${STATUS[task.status] ?? task.status}: ${title}${origin}${task.status === "needs_input" && task.question ? ` - asks: ${oneLine(task.question, 200)}` : ""}`,
    );
  }
  lines.push("Upcoming (run order, one at a time):");
  const items = view.items ?? [];
  if (!items.length) lines.push("  none");
  items.forEach((item, index) => {
    lines.push(
      `  ${index + 1}. [${item.id.slice(0, 8)}] ${oneLine(item.title, 80)}${item.origin === "fix" ? ` (fix, attempt ${item.attempt ?? 1})` : ""}`,
    );
  });
  const last = (view.messages ?? []).filter((message) => message.role === "assistant").at(-1);
  if (last) lines.push(`Orchestrator: ${oneLine(last.content, 400)}`);
  return lines.join("\n");
}

export interface BacklogContext {
  apiBase: string;
  apiService?: Fetcher;
  agentBase: string;
  agentService?: Fetcher;
  userId?: string;
  token?: string;
  safety: SafetyContext;
}

const fail = (message: string): TextResult => ({ ...text(message), isError: true });

/** Resolve an 8-character id or a whole id against the ids a session has. */
function resolve(ref: string, ids: string[]): string | null {
  const wanted = ref.trim().toLowerCase();
  if (wanted.length < 4) return null;
  const matches = ids.filter((id) => id === wanted || id.startsWith(wanted));
  return matches.length === 1 ? matches[0]! : null;
}

async function agentCall(context: BacklogContext, sessionId: string, path: string, body: unknown): Promise<Response> {
  const url = `${context.agentBase}/session/${encodeURIComponent(sessionId)}/orchestrator${path}`;
  const init: RequestInit = {
    method: "POST",
    headers: { Authorization: `Bearer ${context.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "manual",
  };
  return context.agentService ? context.agentService.fetch(url, init) : fetch(url, init);
}

export type BacklogEdit =
  | { action: "approve"; provider?: string; model?: string }
  | { action: "reorder"; order: string[] }
  | { action: "remove"; task_id: string };

const DEFAULT_MODELS: Record<string, string> = {
  anthropic: "claude-sonnet-4-6",
  openai: "gpt-4o",
  openrouter: "anthropic/claude-sonnet-4",
  google: "gemini-2.0-flash",
};

/** Approve, reorder or remove upcoming tasks. Only an owned, existing session; ids come from the session's own backlog. */
export async function editAgentBacklog(context: BacklogContext, sessionId: string, edit: BacklogEdit): Promise<TextResult> {
  if (!isSessionId(sessionId) || !context.userId || !context.token) return fail("Provide a valid session id and sign in first.");
  const read = await readAgentSession(
    {
      apiBase: context.apiBase,
      apiService: context.apiService,
      agentBase: context.agentBase,
      agentService: context.agentService,
      userId: context.userId,
      token: context.token,
    },
    sessionId,
    "history",
  );
  if (read.error) return fail(read.error);
  const history = (await read.response!.json()) as BacklogHistory;
  const items = history.orchestrator?.items ?? [];
  const ids = items.map((item) => item.id);
  let path: string;
  let body: Record<string, unknown>;
  if (edit.action === "approve") {
    const provider = edit.provider ?? "anthropic";
    path = "/approve";
    body = { aiConfig: { provider, model: edit.model ?? DEFAULT_MODELS[provider] ?? "claude-sonnet-4-6" } };
  } else if (edit.action === "reorder") {
    const order = edit.order.map((ref) => resolve(ref, ids));
    if (order.some((id) => id === null))
      return fail("Every id must be an upcoming task from agent_backlog; started tasks cannot be moved.");
    path = "/reorder";
    body = { order };
  } else {
    const id = resolve(edit.task_id, ids);
    if (!id) return fail("task_id must be an upcoming task from agent_backlog.");
    path = "/remove";
    body = { id };
  }
  let response: Response;
  try {
    response = await agentCall(context, sessionId, path, body);
  } catch {
    return fail("The agent could not be reached. Read agent_backlog before retrying.");
  }
  if (!response.ok) {
    const detail = ((await response.json().catch(() => ({}))) as { error?: string }).error;
    return fail(`The agent refused the change (HTTP ${response.status})${detail ? `: ${oneLine(detail, 200)}` : ""}.`);
  }
  const view = (await response.json()) as NonNullable<BacklogHistory["orchestrator"]>;
  return text(formatBacklog(sessionId, { tasks: history.tasks, orchestrator: view }));
}

export function registerBacklogTools(server: McpServer, context: () => BacklogContext): void {
  server.registerTool(
    "agent_backlog",
    {
      title: "Read a VibeCode backlog",
      description:
        "Read a project's backlog as its orchestrator keeps it: tasks that started (done, running, needs you) in time order, then the upcoming tasks in the order they will run, with fix tasks marked and whether a proposed backlog awaits approval. Requires read permission and a session you own.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { session_id: z.string().describe("Session id from agent_build or the Console /app/build/app/<id> URL") },
    },
    async ({ session_id }) => {
      const c = context();
      if (!c.token) return fail("Sign in to FreeAppStore first.");
      const denied = await requirePermission(c.safety, "read", "agent_backlog");
      if (denied) return denied;
      const result = await readAgentSession(
        {
          apiBase: c.apiBase,
          apiService: c.apiService,
          agentBase: c.agentBase,
          agentService: c.agentService,
          userId: c.userId,
          token: c.token,
        },
        session_id,
        "history",
      );
      if (result.error) return fail(result.error);
      return text(formatBacklog(session_id, (await result.response!.json()) as BacklogHistory));
    },
  );
  server.registerTool(
    "agent_backlog_edit",
    {
      title: "Approve or reorder a VibeCode backlog",
      description:
        "Approve a proposed backlog (a new app's first one, so its tasks start), reorder upcoming tasks (list their ids in the new order; unlisted ones follow), or remove one upcoming task. Started tasks cannot be moved. Tasks always run one at a time, in order. Requires runtime permission and a session you own; approving starts model work using your key vault.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        session_id: z.string().describe("Session id from agent_build or the Console URL"),
        action: z.enum(["approve", "reorder", "remove"]),
        order: z
          .array(z.string())
          .max(30)
          .optional()
          .describe("For reorder: upcoming task ids (8 characters are enough) in the new order."),
        task_id: z.string().optional().describe("For remove: the upcoming task's id."),
        provider: z
          .enum(["anthropic", "openai", "openrouter", "google"])
          .optional()
          .describe("For approve: which vaulted key runs the tasks (default anthropic)."),
        model: z.string().optional(),
      },
    },
    async ({ session_id, action, order, task_id, provider, model }) => {
      const c = context();
      const denied = await requirePermission(c.safety, "runtime", "agent_backlog_edit");
      if (denied) return denied;
      if (action === "reorder" && !order?.length) return fail("reorder needs order: the upcoming task ids in the new order.");
      if (action === "remove" && !task_id) return fail("remove needs task_id.");
      const edit: BacklogEdit =
        action === "approve"
          ? { action, provider, model }
          : action === "reorder"
            ? { action, order: order ?? [] }
            : { action, task_id: task_id ?? "" };
      return editAgentBacklog(c, session_id, edit);
    },
  );
}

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
    budgetStop?: boolean;
  }>;
  orchestrator?: {
    items?: Array<{ id: string; title: string; origin: string; attempt?: number }>;
    awaitingApproval?: boolean;
    /** The user paused the backlog (#1049). */
    paused?: boolean;
    messages?: Array<{ role: string; content: string }>;
    waiting?: string[];
    active?: boolean;
    /** Step and token budget (#1045); absent from an older agent worker. */
    budget?: {
      settings: { taskSteps: number; taskTokens: number; projectSteps: number; projectTokens: number };
      project: { steps: number; tokens: number };
      task: { id: string; steps: number; tokens: number; stepCap: number; tokenCap: number } | null;
      paused: boolean;
    } | null;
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
  if (view.paused)
    lines.push("PAUSED: nothing starts or publishes (a running task finishes). Resume with agent_backlog_edit action resume.");
  lines.push("Started (oldest first):");
  if (!tasks.length) lines.push("  none yet");
  for (const task of tasks.slice(-20)) {
    const title = oneLine(task.title ?? task.prompt ?? "", 80);
    const origin =
      task.origin === "fix" ? ` (fix, attempt ${task.attempt ?? 1})` : task.origin === "publish" ? " (publish by the orchestrator)" : "";
    lines.push(
      `  [${task.id.slice(0, 8)}] ${STATUS[task.status] ?? task.status}: ${title}${origin}${task.status === "needs_input" && task.question ? ` - ${task.budgetStop ? "stopped at its budget" : "asks"}: ${oneLine(task.question, 200)}` : ""}`,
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
  const budget = view.budget;
  if (budget) {
    const { project, settings, task } = budget;
    lines.push(
      `Budget: project ${project.steps}/${settings.projectSteps} steps, ${project.tokens.toLocaleString("en-US")}/${settings.projectTokens.toLocaleString("en-US")} tokens${budget.paused ? " - REACHED, the backlog is paused (raise it with agent_backlog_edit action budget)" : ""}.` +
        (task
          ? ` Latest task: ${task.steps}/${task.stepCap} steps, ${task.tokens.toLocaleString("en-US")}/${task.tokenCap.toLocaleString("en-US")} tokens.`
          : ""),
    );
  }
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

export interface BudgetEdit {
  taskSteps?: number;
  taskTokens?: number;
  projectSteps?: number;
  projectTokens?: number;
}

export type BacklogEdit =
  | { action: "approve"; provider?: string; model?: string }
  | { action: "publish"; provider?: string; model?: string }
  | { action: "pause" }
  | { action: "resume"; provider?: string; model?: string }
  | { action: "budget"; budget: BudgetEdit; provider?: string; model?: string }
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
  if (edit.action === "pause") {
    path = "/pause";
    body = {};
  } else if (edit.action === "approve" || edit.action === "publish" || edit.action === "resume" || edit.action === "budget") {
    const provider = edit.provider ?? "anthropic";
    path = edit.action === "budget" ? "/settings" : `/${edit.action}`;
    const aiConfig = { provider, model: edit.model ?? DEFAULT_MODELS[provider] ?? "claude-sonnet-4-6" };
    body = edit.action === "budget" ? { budget: edit.budget, aiConfig } : { aiConfig };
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
      title: "Approve, reorder, publish, pause or set the budget of a VibeCode backlog",
      description:
        "Approve a proposed backlog (a new app's first one, so its tasks start), reorder upcoming tasks (list their ids in the new order; unlisted ones follow), remove one upcoming task, publish the draft, pause the backlog (action pause: a running task finishes, nothing else starts or publishes) and resume it (action resume), or set the step and token caps (action budget; raising the project cap restarts a paused backlog). Started tasks cannot be moved. Tasks always run one at a time, in order. Tasks never deploy: the orchestrator publishes the draft by itself when the backlog has no more work, after the type check and compliance checks pass, and action publish does it now (not while a task is running); a failed deploy becomes a fix task. A task that reaches its budget waits for an answer (agent_build with task_id: Continue with more budget, or Skip this task). Requires runtime permission and a session you own; approving and publishing use your key vault.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        session_id: z.string().describe("Session id from agent_build or the Console URL"),
        action: z.enum(["approve", "reorder", "remove", "publish", "budget", "pause", "resume"]),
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
        task_steps: z.number().int().optional().describe("For budget: model steps one task may use (default 25)."),
        task_tokens: z.number().int().optional().describe("For budget: input plus output tokens one task may use (default 1,500,000)."),
        project_steps: z.number().int().optional().describe("For budget: model steps for the whole project (default 400)."),
        project_tokens: z.number().int().optional().describe("For budget: tokens for the whole project (default 10,000,000)."),
      },
    },
    async ({ session_id, action, order, task_id, provider, model, task_steps, task_tokens, project_steps, project_tokens }) => {
      const c = context();
      const denied = await requirePermission(c.safety, "runtime", "agent_backlog_edit");
      if (denied) return denied;
      if (action === "reorder" && !order?.length) return fail("reorder needs order: the upcoming task ids in the new order.");
      if (action === "remove" && !task_id) return fail("remove needs task_id.");
      const budget: BudgetEdit = {
        taskSteps: task_steps,
        taskTokens: task_tokens,
        projectSteps: project_steps,
        projectTokens: project_tokens,
      };
      if (action === "budget" && Object.values(budget).every((value) => value === undefined))
        return fail("budget needs at least one of task_steps, task_tokens, project_steps, project_tokens.");
      const edit: BacklogEdit =
        action === "pause"
          ? { action }
          : action === "approve" || action === "publish" || action === "resume"
            ? { action, provider, model }
            : action === "budget"
              ? { action, budget, provider, model }
              : action === "reorder"
                ? { action, order: order ?? [] }
                : { action, task_id: task_id ?? "" };
      return editAgentBacklog(c, session_id, edit);
    },
  );
}

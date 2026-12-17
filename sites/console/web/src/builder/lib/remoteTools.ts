import type { RuntimeTool } from "@freeappstore/sdk";
import type { BudgetView } from "../../../../../../packages/cli/src/lib/backlog";
import type { ChatMessage, DeployState, Project } from "../hooks/useAgent";

/** What the open builder page shows right now. */
export interface BuilderSnapshot {
  projects: Project[];
  projectsLoading: boolean;
  currentProjectId: string | null;
  /** True while a project's chat is on screen (not the My Apps list). */
  chatOpen: boolean;
  messages: ChatMessage[];
  isStreaming: boolean;
  isLoadingHistory: boolean;
  /** The orchestrator's backlog: tasks that have not started, in the order they will run. */
  backlog: {
    awaitingApproval: boolean;
    /** The user paused the backlog (#1049). */
    paused: boolean;
    upcoming: Array<{ id: string; title: string; origin: string; attempt: number }>;
    recent: Array<{ role: string; content: string }>;
    /** Step and token budget use; absent from an older agent worker. */
    budget?: BudgetView | null;
  };
  /** Tasks paused on a question to the user (status needs_input). */
  waitingTasks: Array<{ id: string; prompt: string; question: string; options: string[] }>;
  /** The latest finished tasks that take a follow-up (#1053), oldest first. */
  finishedTasks: Array<{ id: string; title: string; status: string }>;
  deployState: DeployState | null;
  previewUrl: string | null;
  provider: string;
  model: string;
  keyReady: boolean;
  keyStatus: string;
  /** The draft preview is still building or checking. */
  workspaceActive: boolean;
}

/**
 * The builder page's own actions. Each is the same call its button makes, so an
 * assistant meets exactly what a person meets (#1015).
 */
export interface BuilderControl {
  snapshot(): BuilderSnapshot;
  newProject(name: string): void;
  openProject(id: string): void;
  send(message: string): void;
  answerTask(taskId: string, answer: string): void;
  reorderBacklog(order: string[]): void;
  approveBacklog(): void;
  publishDraft(): void;
  pauseBacklog(): void;
  resumeBacklog(): void;
}

const MAX_RESULT_BYTES = 11 * 1024;
const MESSAGE_CHARS = 1500;

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

function stringArg(args: Record<string, unknown>, name: string, max: number): string | { error: string } {
  const value = args[name];
  if (typeof value !== "string" || !value.trim()) return { error: `${name} is required.` };
  if (value.length > max) return { error: `${name} is longer than ${max} characters; shorten it.` };
  return value.trim();
}

function conversation(s: BuilderSnapshot, limit: number) {
  const project = s.projects.find((p) => p.id === s.currentProjectId);
  const base = {
    project: s.chatOpen && project
      ? { id: project.id, name: project.name, app_id: project.appId ?? null, preview_url: s.previewUrl }
      : null,
    streaming: s.isStreaming,
    loading_history: s.isLoadingHistory,
    // The orchestrator plans what is sent here, then runs the tasks one at a time in this order.
    backlog: {
      awaiting_approval: s.backlog.awaitingApproval,
      paused: s.backlog.paused,
      upcoming: s.backlog.upcoming.map((t, i) => ({ position: i + 1, task_id: t.id, title: clip(t.title, 80), kind: t.origin === "fix" ? "fix" : "task", attempt: t.attempt })),
      orchestrator_recent: s.backlog.recent.map((m) => ({ role: m.role, content: clip(m.content, 400) })),
      budget: s.backlog.budget
        ? {
            project: { steps: s.backlog.budget.project.steps, tokens: s.backlog.budget.project.tokens },
            caps: s.backlog.budget.settings,
            paused: s.backlog.budget.paused,
            current_task: s.backlog.budget.task,
          }
        : null,
    },
    // Tasks waiting for the user's answer; reply with answer_task.
    needs_you: s.waitingTasks.map((t) => ({ task_id: t.id, task: clip(t.prompt, 200), question: clip(t.question, 600), options: t.options })),
    // Finished tasks; answer_task sends a follow-up into one's own thread.
    recent_tasks: s.finishedTasks.map((t) => ({ task_id: t.id, title: clip(t.title, 120), status: t.status })),
    draft_preview_busy: s.workspaceActive,
    deploy: s.deployState,
    ai: { provider: s.provider, model: s.model, key_ready: s.keyReady, key_status: s.keyStatus },
  };
  if (!base.project) return { ...base, messages: [], hint: "No project is open. Call open_project or new_project." };
  // Newest last, like the page. Drop the oldest until the result fits the runtime limit.
  let messages = s.messages.slice(-limit).map((m) => ({ role: m.role, content: clip(m.content, MESSAGE_CHARS) }));
  while (messages.length > 1 && bytes({ ...base, messages }) > MAX_RESULT_BYTES) messages = messages.slice(1);
  return { ...base, messages };
}

/** Tools the builder offers a connected assistant. `control` is read at call time, so handlers see the live page. */
export function builderTools(control: () => BuilderControl | null): RuntimeTool[] {
  const live = () => control() ?? { error: "The VibeCode builder is not open in this tab. Ask the user to open freeappstore.online/app/build." };
  return [
    {
      name: "list_projects",
      description: "List the user's VibeCode projects (newest first): id, name, app id once published, and which one is open.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      destructive: false,
      handler: () => {
        const c = live();
        if ("error" in c) return c;
        const s = c.snapshot();
        if (s.projectsLoading) return { error: "Projects are still loading. Try again in a few seconds." };
        return {
          open_project_id: s.chatOpen ? s.currentProjectId : null,
          projects: [...s.projects].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50).map((p) => ({
            id: p.id, name: p.name, app_id: p.appId ?? null, deployed: p.deployed, updated_at: new Date(p.updatedAt).toISOString(),
          })),
        };
      },
    },
    {
      name: "get_conversation",
      description: "Read the open project as the page shows it: recent chat messages, whether a build is running, the backlog (upcoming tasks in run order, and whether a proposed plan awaits approval), step and token budget use (a task that hits its cap waits in needs_you; a reached project cap pauses the backlog), tasks waiting for you, deploy state, preview URL and the AI provider/key status.",
      inputSchema: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 30, description: "Most recent messages to return (default 10)." } },
        additionalProperties: false,
      },
      readOnly: true,
      destructive: false,
      handler: (args) => {
        const c = live();
        if ("error" in c) return c;
        const limit = typeof args.limit === "number" ? Math.min(30, Math.max(1, Math.floor(args.limit))) : 10;
        return conversation(c.snapshot(), limit);
      },
    },
    {
      name: "new_project",
      description: "Start a new empty project and open its chat, like the page's New app button. Then describe the app with send_message.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", minLength: 1, maxLength: 80, description: "Project name shown in the list." } },
        required: ["name"],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      handler: (args) => {
        const c = live();
        if ("error" in c) return c;
        const name = stringArg(args, "name", 80);
        if (typeof name !== "string") return name;
        c.newProject(name);
        return { opened: true, hint: "Call get_conversation to confirm, then send_message." };
      },
    },
    {
      name: "open_project",
      description: "Open one project's chat and preview on the page, like picking it in the project list.",
      inputSchema: {
        type: "object",
        properties: { project_id: { type: "string", minLength: 1, maxLength: 64, description: "Project id from list_projects." } },
        required: ["project_id"],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      handler: (args) => {
        const c = live();
        if ("error" in c) return c;
        const id = stringArg(args, "project_id", 64);
        if (typeof id !== "string") return id;
        if (!c.snapshot().projects.some((p) => p.id === id)) return { error: "No project with that id. Call list_projects." };
        c.openProject(id);
        return { opened: id };
      },
    },
    {
      name: "send_message",
      description: "Send a message to the open project's orchestrator, like typing it into the chat and pressing Send. The orchestrator plans it as tasks in the backlog; a new app's first plan waits for approve_backlog, later tasks start by themselves, one at a time, in order. Uses the provider and model selected on the page. Returns at once; follow progress with get_conversation.",
      inputSchema: {
        type: "object",
        properties: { message: { type: "string", minLength: 1, maxLength: 6000, description: "What to build or change, in plain words." } },
        required: ["message"],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      handler: (args) => {
        const c = live();
        if ("error" in c) return c;
        const message = stringArg(args, "message", 6000);
        if (typeof message !== "string") return message;
        const s = c.snapshot();
        if (!s.chatOpen || !s.currentProjectId) return { error: "No project is open. Call open_project or new_project first." };
        c.send(message);
        return { sent: true, goes_to: "orchestrator", hint: "Poll get_conversation at least once a minute to keep this session open; its backlog shows the planned tasks." };
      },
    },
    {
      name: "answer_task",
      description: "Answer the question a task is waiting on (get_conversation's needs_you), or follow up on a finished task (recent_tasks): the task resumes in its own thread with your message, like typing into that task's reply box. Not available while a task is running.",
      inputSchema: {
        type: "object",
        properties: {
          task_id: { type: "string", minLength: 1, maxLength: 64, description: "task_id from needs_you or recent_tasks." },
          answer: { type: "string", minLength: 1, maxLength: 6000, description: "The answer or follow-up, in plain words (or one of the suggested options)." },
        },
        required: ["task_id", "answer"],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      handler: (args) => {
        const c = live();
        if ("error" in c) return c;
        const taskId = stringArg(args, "task_id", 64);
        if (typeof taskId !== "string") return taskId;
        const answer = stringArg(args, "answer", 6000);
        if (typeof answer !== "string") return answer;
        const s = c.snapshot();
        if (!s.chatOpen || !s.currentProjectId) return { error: "No project is open. Call open_project first." };
        if (!s.waitingTasks.some((t) => t.id === taskId) && !s.finishedTasks.some((t) => t.id === taskId))
          return { error: "No waiting or finished task has that id. Call get_conversation and use a task_id from needs_you or recent_tasks." };
        if (s.isStreaming) return { error: "A build is running. Wait until get_conversation shows streaming: false." };
        c.answerTask(taskId, answer);
        return { answered: taskId, hint: "Follow progress with get_conversation." };
      },
    },
    {
      name: "reorder_backlog",
      description: "Reorder the upcoming tasks (those that have not started) of the open project. List their task_ids from get_conversation's backlog in the order they should run; tasks you leave out follow in their old order. Tasks that started or finished cannot move.",
      inputSchema: {
        type: "object",
        properties: { order: { type: "array", items: { type: "string", maxLength: 64 }, minItems: 1, maxItems: 30, description: "task_id values of upcoming tasks, in the new order." } },
        required: ["order"],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      handler: (args) => {
        const c = live();
        if ("error" in c) return c;
        const s = c.snapshot();
        if (!s.chatOpen || !s.currentProjectId) return { error: "No project is open. Call open_project first." };
        const order = Array.isArray(args.order) ? args.order.filter((id): id is string => typeof id === "string") : [];
        const known = new Set(s.backlog.upcoming.map((t) => t.id));
        if (!order.length || order.some((id) => !known.has(id)))
          return { error: "order must list task_id values of upcoming tasks from get_conversation's backlog. Tasks that already started cannot be moved." };
        c.reorderBacklog(order);
        return { reordered: order.length, hint: "Read get_conversation to see the new order." };
      },
    },
    {
      name: "approve_backlog",
      description: "Approve the proposed plan of a new app so its tasks start: the same as pressing Approve on the page. Only when get_conversation shows backlog.awaiting_approval, and only after the user agreed to the plan.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: false,
      destructive: false,
      handler: () => {
        const c = live();
        if ("error" in c) return c;
        const s = c.snapshot();
        if (!s.chatOpen || !s.currentProjectId) return { error: "No project is open. Call open_project first." };
        if (!s.backlog.awaitingApproval) return { error: "No plan is waiting for approval." };
        if (!s.keyReady) return { error: `No usable AI key for ${s.provider}. The user must add one in Profile → AI Providers.` };
        c.approveBacklog();
        return { approved: true, hint: "The first task starts now; follow it with get_conversation." };
      },
    },
    {
      name: "pause_backlog",
      description: "Pause the open project's backlog, like Pause in the conversation menu: the task that is running finishes, but no task starts and nothing is published until resume_backlog. get_conversation shows backlog.paused.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: false,
      destructive: false,
      handler: () => {
        const c = live();
        if ("error" in c) return c;
        const s = c.snapshot();
        if (!s.chatOpen || !s.currentProjectId) return { error: "No project is open. Call open_project first." };
        if (s.backlog.paused) return { error: "The backlog is already paused." };
        c.pauseBacklog();
        return { paused: true, hint: "A running task finishes. Call resume_backlog to start the tasks again." };
      },
    },
    {
      name: "resume_backlog",
      description: "Resume a paused backlog of the open project: the next task starts, and finished work that was waiting is published.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: false,
      destructive: false,
      handler: () => {
        const c = live();
        if ("error" in c) return c;
        const s = c.snapshot();
        if (!s.chatOpen || !s.currentProjectId) return { error: "No project is open. Call open_project first." };
        if (!s.backlog.paused) return { error: "The backlog is not paused." };
        if (!s.keyReady) return { error: `No usable AI key for ${s.provider}. The user must add one in Profile → AI Providers.` };
        c.resumeBacklog();
        return { resumed: true, hint: "Follow progress with get_conversation." };
      },
    },
    {
      name: "publish_draft",
      description: "Press the page's Publish draft button for the open project: the orchestrator publishes the current draft to the store (tasks never deploy themselves). It runs the type check and compliance checks first, and a failed deploy becomes a fix task. Available only when the page enables that button.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: false,
      destructive: false,
      handler: () => {
        const c = live();
        if ("error" in c) return c;
        const s = c.snapshot();
        if (!s.chatOpen || !s.currentProjectId) return { error: "No project is open. Call open_project first." };
        // The same conditions that disable the button.
        if (s.isStreaming) return { error: "A build is running. Wait until get_conversation shows streaming: false." };
        if (s.workspaceActive) return { error: "The draft preview is still building. Try again shortly." };
        if (!s.keyReady) return { error: `No usable AI key for ${s.provider}. The user must add one in Profile → AI Providers.` };
        c.publishDraft();
        return { started: true, hint: "Follow the deploy with get_conversation: the publish is its own task, and a failure queues a fix task." };
      },
    },
  ];
}

/** Durable Object: one instance per agent session.
 *  Stores conversation history, virtual filesystem, token usage, deploy status. */

import { activityPayload, readActivity } from "../../../packages/cli/src/lib/agent-activity";
import {
  type BacklogItem,
  type BudgetUse,
  MAX_ORCHESTRATOR_MESSAGES,
  type OrchestratorMessage,
  type OrchestratorView,
  orchestratorDefaultModel,
  readBudgetSettings,
} from "../../../packages/cli/src/lib/backlog";
import { boundPromptTask } from "../../../packages/cli/src/lib/prompt-tasks";
import { failedToolResult, publicEvent, publicHistory, toolResultEvent } from "./activity";
import {
  addUsage,
  appendStallNudge,
  collectUsage,
  emptyNoOutputError,
  MAX_LOOPS,
  MAX_RATE_LIMIT_RETRIES,
  type PreparedTurn,
  prepareTurn,
  readOnlyStallAction,
  runAgentStep,
  type SessionContext,
  STALL_VISIBLE_ERROR,
  stepDelayMs,
  UNFINISHED_NUDGE,
  UNFINISHED_VISIBLE_ERROR,
  unfinishedTask,
} from "./agent";
import {
  type BudgetState,
  budgetQuestion,
  budgetView,
  emptyBudget,
  projectOverBudget,
  readBudgetState,
  taskOverBudget,
  tokensOf,
} from "./budget";
import { explainChecks, readCheckDiagnostic } from "./check-diagnostics";
import type { StoreConfig } from "./config";
import { getConfig } from "./config";
import { corsHeaders, json } from "./cors";
import type { DeployEnv, DeployStatus } from "./deploy";
import { sessionDiagnostics } from "./diagnostics";
import { ACTION_LIMIT_NOTICE, continuationPrompt, MAX_INFRA_FOLLOWUPS, MAX_MODEL_STEPS } from "./followup";
import type { Env } from "./index";
import { editAccess, executeInfraTool, readAppOwner } from "./infra-exec";
import {
  addItems,
  alternating,
  applyOrchestratorCalls,
  type BacklogState,
  emptyBacklog,
  type FailureReport,
  type Listing,
  listingFrom,
  MAX_FIX_ATTEMPTS,
  makeItem,
  needsApproval,
  ORCHESTRATOR_TOOLS,
  orchestratorContext,
  orchestratorSystemPrompt,
  PUBLISH_ROOT,
  type PublishRequest,
  planFailure,
  publishMessage,
  removeItem,
  reorderBacklog,
  resetFailures,
  shouldPublish,
  startBlock,
  stopsPublish,
  updateItem,
  waitingBlocks,
} from "./orchestrator";
import { runOrchestratorModel } from "./orchestrator-model";
import { PROJECT_MAX_FILES } from "./project-limits";
import { buildProjectMap } from "./project-map";
import {
  MAX_PROMPT_TASKS,
  type PromptTask,
  TASK_IDS_KEY,
  taskChanges,
  taskEvents,
  taskKey,
  taskSummary,
  taskText,
  taskThread,
  taskUsage,
} from "./prompt-tasks";
import { AI_SOURCES, type AIConfig, type AiSource, type Message, type TokenUsage, type ToolCall, type ToolResult } from "./providers/types";
import { type PushSubscription, sendWebPush } from "./push";
import { fetchRepoFiles } from "./repo-import";
import { type ConflictPolicy, fetchRepoHead, REPO_MOVED_PREFIX, type RepoSyncResult, syncFromRepo } from "./repo-sync";
import { SEARCH_PROGRESS_ERROR, type SearchProgress, searchProgress, searchProgressPrompt } from "./search-progress";
import { APP_ARCHETYPES, type AppArchetype, type AppPreset, applyCapabilitiesToTemplate, getTemplateFiles } from "./template";
import { boundedToolOutput } from "./tool-output";
import { type PreviewDiagnostics, parsePreviewDiagnostics, previewFiles, workspaceRevision } from "./workspace";
import { patchWorkspace } from "./workspace-patch";

interface ErrorEntry {
  timestamp: string;
  source: string;
  message: string;
}

const MAX_MESSAGES = 200;
/** Stored transcript size. The session record (this transcript plus small
 *  metadata) is one storage value with a 2 MB limit; files live under their own
 *  keys (#1032). A write_file call carries the file body. The model is sent at
 *  most 80k characters of history anyway (#599). */
const MAX_MESSAGE_CHARS = 400_000;
const EMPTY_REPLY_ERROR = "The model stopped without a reply. Send a message to continue.";

/** How many of the oldest messages to drop to fit both caps. The newest is always kept. */
export function excessMessages(messages: Message[]): number {
  let drop = Math.max(0, messages.length - MAX_MESSAGES);
  let chars = 0;
  for (let i = messages.length - 1; i >= drop; i--) {
    chars += JSON.stringify(messages[i]).length;
    if (chars > MAX_MESSAGE_CHARS && i < messages.length - 1) {
      drop = i + 1;
      break;
    }
  }
  return drop;
}

function capMessages(session: { messages: Message[] }): number {
  const drop = excessMessages(session.messages);
  if (drop > 0) session.messages = session.messages.slice(drop);
  return drop;
}
const MAX_FILES = PROJECT_MAX_FILES;
/** Each working and baseline file is its own storage value (#1032). */
const FILE_PREFIX = "file:";
const BASELINE_PREFIX = "base:";
/** storage.put / delete take at most 128 keys per call. */
const STORAGE_BATCH = 128;
const MAX_ERRORS = 50;

interface DeployLogEntry {
  timestamp: string;
  phase: string;
  detail: string;
}

/** The "session" value: SessionState without file bodies, plus the paths they
 *  are stored under. Sessions saved before #1032 carry `files` and
 *  `baselineFiles` inline and no `fileIndex`. */
type StoredSession = Omit<SessionState, "files" | "baselineFiles"> & {
  files?: Record<string, string>;
  baselineFiles?: Record<string, string>;
  fileIndex?: { files: string[]; baseline: string[] };
};

interface SessionState {
  messages: Message[];
  files: Record<string, string>;
  previewDiagnostics?: PreviewDiagnostics;
  baselineFiles: Record<string, string>;
  /** Cumulative tokens the providers reported for this session (#16). */
  tokenUsage: TokenUsage;
  /** What the latest turn used and who paid for it (#16). Never a key value. */
  aiProvider?: string | null;
  aiModel?: string | null;
  aiSource?: AiSource | null;
  deployStatus: DeployStatus | null;
  deployLog: DeployLogEntry[];
  appId: string | null;
  appName: string | null;
  errors: ErrorEntry[];
  ownerId: string | null;
  /** GitHub login: the identity `apps.owner_login` is checked against. */
  ownerLogin: string | null;
  /** ownerLogin was bound from the verified githubLogin only (#560). */
  ownerLoginVerified?: boolean;
  /** Holds the platform `admin` role, which may open and update any app (#12). */
  ownerIsAdmin?: boolean;
  tokenHash: string | null;
  tokenValidatedAt: number | null;
  /** Audience of the cached token (#495). A hash cached before #495 has none and is re-validated. */
  tokenAud?: string;
  sessionId: string | null;
  /** Only a newly generated platform scaffold may receive bounded package preparation. */
  freshTemplate?: boolean;
  preset?: AppPreset;
  archetype?: AppArchetype;
  /** The repo commit `files` and `baselineFiles` match: the one imported or last pushed (#1048). */
  repoHead?: string;
}

function canPrepareFreshCapabilityPackages(session: Pick<SessionState, "freshTemplate" | "appId">): boolean {
  return session.freshTemplate === true && session.appId === null;
}

const TOKEN_REVALIDATE_MS = 30 * 60 * 1000; // Re-verify token every 30 min

// ── Alarm-driven build loop (#41) ──
//
// A chat turn does not run as one long invocation.
// /chat persists a PendingTurn and arms an alarm; each alarm() runs ONE step
// (one model round-trip, or one infra tool), persists the result, and re-arms.
// A closed tab, an evicted DO or a transient upstream error loses at most the
// step in flight. Events go to a storage-backed log that the /chat stream
// relays, so a connected client still sees the build live.

/** An LLM step with no progress for this long is a stall (hung upstream). */
/** How long a deploy waits for the open builder page to typecheck the draft (#1019). */
const TYPECHECK_WAIT_MS = 45_000;
/** A builder page that fetched the workspace this recently is open and will report. */
const PAGE_OPEN_MS = 15_000;
export const STALL_THRESHOLD_MS = 180_000;
/** Infra steps poll a GitHub Actions deploy for up to ~2.5 min on their own,
 *  so they get a longer budget before being called stalled. */
export const INFRA_STALL_THRESHOLD_MS = 600_000;
/** How long a /chat stream keeps relaying events before handing off to polling. */
const RELAY_MAX_MS = 15 * 60 * 1000;
const RELAY_POLL_MS = 300;
const MAX_TURN_EVENTS = 200;
const LATEST_TURN_ID_KEY = "latestTurnId";
/** The turn before the latest, kept when the backlog chains turns so a client still reading it gets its last events. */
const OLDER_TURN_ID_KEY = "olderTurnId";
const BACKLOG_KEY = "backlog";
const ORCH_MESSAGES_KEY = "orchMessages";
const ORCH_SETTINGS_KEY = "orchSettings";
const BUDGET_KEY = "budget";
/** A task or publish held because the draft and the repo both changed the same files (#1048). */
const repoHoldKey = (taskId: string) => `repoHold:${taskId}`;
const KEEP_REPO = "Keep the repo's version (I will redo my change)";
const KEEP_MINE = "Overwrite the repo with my version";

type PublishRequest2 = { message?: string; listing?: Record<string, unknown>; byUser?: boolean };

interface RepoHold {
  taskId: string;
  conflicts: string[];
  /** What starts once the user has chosen. */
  start:
    | { kind: "turn"; message: string; resume: boolean; item?: BacklogItem; chained?: boolean }
    | { kind: "publish"; request: PublishRequest2 };
}

/** Which side the user's answer picks, or null when it picks neither. */
function conflictChoice(answer: string): ConflictPolicy | null {
  if (/overwrite|my version|keep (?:my|mine)/i.test(answer)) return "keep_mine";
  if (/repo/i.test(answer) || /keep/i.test(answer)) return "keep_repo";
  return null;
}

const pathList = (paths: string[]) => `${paths.slice(0, 8).join(", ")}${paths.length > 8 ? `, +${paths.length - 8} more` : ""}`;
/** What starts a task: the model, and the caller's token for infra tools. */
interface RunCreds {
  aiConfig: AIConfig;
  authHeader?: string;
}

type TurnPhase = "main" | "main-infra" | "followup" | "followup-infra";
/** aiSource is set by the worker entry (index.ts), never by the client. */
type ChatBody = {
  preset?: AppPreset;
  message: string;
  aiConfig: AIConfig;
  archetype?: AppArchetype;
  aiSource?: AiSource;
  /** Answer to this task's question (status needs_input): the message resumes that task. */
  taskId?: string;
};

export interface PendingTurn {
  turnId: string;
  message: string;
  /** Includes the resolved API key; the record is deleted when the turn ends. */
  aiConfig: AIConfig;
  /** Caller's bearer token, needed by infra tools; deleted with the turn. */
  authHeader?: string;
  phase: TurnPhase;
  /** Which MAX_LOOPS iteration of the current LLM phase runs next. */
  loopIndex: number;
  retries: number;
  /** Index in session.messages where the current LLM phase's messages begin. */
  messagesCursor: number;
  /** Model-facing message list for the current LLM phase. */
  prepared: PreparedTurn | null;
  /** Messages produced by the current LLM phase (starts with its user prompt). */
  newMessages: Message[];
  anyToolCalls: boolean;
  /** Set once the #37 read-only-stall nudge has been sent in this LLM phase. */
  nudged?: boolean;
  /** Persists across alarms and phase changes; never exposes source/search bodies. */
  searchProgress?: SearchProgress;
  /** path -> content hash of files read in this LLM phase, to skip unchanged re-reads (#1029). */
  fileReads?: Record<string, string>;
  infraQueue: ToolCall[];
  infraResults: ToolResult[];
  /** Follow-up rounds already started in this turn. */
  followups?: number;
  /** Turn-wide model budget survives diagnostic infra phase transitions. */
  totalSteps?: number;
  /** True once the main phase's messages are committed. */
  turnSaved: boolean;
  /** Date.now() at the last completed step. */
  heartbeat: number;
  startedAt: number;
  failureReason?: string;
  /** Set when the agent called ask_user: the turn ends and its task waits for the answer. */
  question?: { text: string; options: string[] };
  /** Set when a budget cap stopped the task: it waits with the budget question (#1045). */
  budgetStop?: boolean;
  /** An orchestrator publish: infraQueue holds the deploy call and no model runs (#1045). */
  publish?: boolean;
  /** The publish was refused because the repo moved under it: nothing was pushed, and it runs again after a sync (#1048). */
  repoMoved?: boolean;
  /** The latest deploy error of this turn, cleared by a later live deploy. The orchestrator turns it into a fix task (#1044). */
  deployError?: string;
}

interface TurnEventLog {
  startedAt?: number;
  completedAt?: number;
  turnId: string;
  nextSeq: number;
  events: { seq: number; type: string; data: string; timestamp?: number }[];
}

/** A provider StreamEvent, or a session-level event such as deploy_status. */
type TurnEvent = { type: string; data: string; timestamp?: number };

class StallError extends Error {}

function parseAppArchetype(value: unknown): AppArchetype | undefined {
  return typeof value === "string" && APP_ARCHETYPES.includes(value as AppArchetype) ? (value as AppArchetype) : undefined;
}

function parseStarterPreset(value: unknown): AppPreset | undefined {
  return value === "standalone" || value === "connected" ? value : undefined;
}

/** A task record that has not run yet; `item` is the backlog task it came from. */
function freshTask(id: string, prompt: string, now: number, item?: BacklogItem): PromptTask {
  return {
    id,
    prompt,
    status: "running",
    startedAt: now,
    activities: [],
    changedFiles: [],
    ...(item
      ? {
          title: item.title,
          origin: item.origin,
          attempt: item.attempt,
          ...(item.fixOf ? { fixOf: item.fixOf } : {}),
          ...(item.milestone ? { milestone: true } : {}),
        }
      : {}),
  };
}

function turnEventsKey(turnId: string): string {
  return `turnEvents:${turnId}`;
}

/** Reject once nothing has progressed for `ms`. A step that keeps emitting
 *  (a long streamed reply) is not stalled, however long it runs (#599). */
function withIdleTimeout<T>(p: Promise<T>, ms: number, lastProgress: () => number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    const check = () => {
      const remaining = lastProgress() + ms - Date.now();
      if (remaining <= 0) reject(new StallError(message));
      else timer = setTimeout(check, remaining);
    };
    timer = setTimeout(check, ms);
  });
  return Promise.race([p, stalled]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function scrubber(aiConfig: AIConfig): (s: string) => string {
  const apiKey = aiConfig.apiKey;
  return (s) => (apiKey && apiKey.length > 8 ? s.replaceAll(apiKey, "[REDACTED]") : s);
}

/** Extract a human-readable detail string from a deploy status event. */
function deployStatusDetail(status: DeployStatus): string {
  switch (status.phase) {
    case "provisioning": {
      const last = status.steps[status.steps.length - 1];
      return last ? `${last.name}: ${last.status} — ${last.detail}` : "Starting...";
    }
    case "pushing":
      return `Pushing code: ${status.progress}`;
    case "building":
      return `Building: ${status.deployUrl}`;
    case "live":
      return `Live at ${status.appUrl}`;
    case "error":
      return status.error;
  }
}

export class AgentSession implements DurableObject {
  private state: DurableObjectState;
  private env: Env;
  private config: StoreConfig;
  private session: SessionState | null = null;
  private loading?: Promise<SessionState>;
  /** What is stored under the per-file keys right now, so a save writes only the difference (#1032). */
  private persistedFiles = new Map<string, string>();
  private persistedBaseline = new Map<string, string>();
  /** Alarm path: events emitted since the last flush to storage. */
  private eventBuffer: { turnId: string; events: TurnEvent[]; lastFlush: number } | null = null;
  /** Date.now() at the running step's last emitted event. */
  private lastProgressAt = 0;
  /** Turns ended (stall, /reset) while a step was still in flight. That step
   *  cannot be cancelled, so it must not write anything when it returns (#599). */
  private abandonedTurns = new Set<string>();
  /** When the builder page last fetched the workspace: it is open, so it will typecheck the draft (#1019). */
  private workspaceSeenAt = 0;
  /** The revision a deploy already waited for a typecheck of: it waits once, then CI is the check. */
  private typecheckWaitedFor = "";

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.config = getConfig(env.STORE);
  }

  private freshSession(overrides?: Partial<SessionState>): SessionState {
    const archetype = overrides?.archetype;
    const preset = overrides?.preset === "connected" ? "connected" : "standalone";
    const templateFiles = getTemplateFiles(this.config, archetype, preset);
    return {
      messages: [],
      files: { ...templateFiles },
      baselineFiles: { ...templateFiles },
      tokenUsage: { input: 0, output: 0 },
      deployStatus: null,
      deployLog: [],
      appId: null,
      appName: null,
      errors: [],
      ownerId: null,
      ownerLogin: null,
      tokenHash: null,
      tokenValidatedAt: null,
      sessionId: null,
      freshTemplate: true,
      archetype,
      preset,
      ...overrides,
    };
  }

  private applyArchetypeToEmptySession(session: SessionState, archetype: AppArchetype | undefined, preset?: AppPreset): boolean {
    if (!archetype && !preset) return false;
    if (session.messages.length > 0 || session.appId) return false;
    const selectedPreset = preset ?? session.preset ?? "standalone";
    const selectedArchetype = archetype ?? session.archetype;
    if (session.archetype === selectedArchetype && session.preset === selectedPreset) return false;
    // Combine metadata and body selections only while generated files remain pristine.
    if (JSON.stringify(session.files) !== JSON.stringify(session.baselineFiles)) return false;
    session.archetype = selectedArchetype;
    session.preset = selectedPreset;
    session.files = { ...getTemplateFiles(this.config, selectedArchetype, selectedPreset) };
    session.baselineFiles = { ...session.files };
    return true;
  }

  private async load(): Promise<SessionState> {
    if (this.session) return this.session;
    this.loading ??= this.readSession().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async readSession(): Promise<SessionState> {
    const stored = await this.state.storage.get<StoredSession>("session");
    // A fresh session stays in memory until something saves it (binding its
    // owner does). Persisting it here let any unauthenticated request create a
    // stored session for any id (#741).
    const legacy = !!stored && !stored.fileIndex;
    const session = stored ? await this.withFiles(stored) : this.freshSession();
    this.session = session;
    // Migrate old sessions
    if (!this.session.errors) this.session.errors = [];
    if (!this.session.deployLog) this.session.deployLog = [];
    if (!this.session.tokenUsage) this.session.tokenUsage = { input: 0, output: 0 };
    if (this.session.ownerId === undefined) this.session.ownerId = null;
    if (this.session.ownerLogin === undefined) this.session.ownerLogin = null;
    if (this.session.tokenHash === undefined) this.session.tokenHash = null;
    if (this.session.tokenValidatedAt === undefined) this.session.tokenValidatedAt = null;
    if (this.session.sessionId === undefined) this.session.sessionId = null;
    this.session.archetype = parseAppArchetype(this.session.archetype);
    this.session.preset = this.session.preset === "connected" ? "connected" : "standalone";
    if (!this.session.baselineFiles)
      this.session.baselineFiles = { ...getTemplateFiles(this.config, this.session.archetype, this.session.preset) };
    // A session saved with its files inline is split into per-file keys now.
    if (legacy) await this.save();
    return this.session;
  }

  /** Read the per-file keys back into `files` / `baselineFiles`. Keys the
   *  record does not list (a save that died midway) are ignored and cleaned up
   *  by the next save. */
  private async withFiles(stored: StoredSession): Promise<SessionState> {
    const { fileIndex, ...rest } = stored;
    this.persistedFiles = new Map();
    this.persistedBaseline = new Map();
    if (!fileIndex) return { ...rest, files: stored.files ?? {}, baselineFiles: stored.baselineFiles as Record<string, string> };
    const read = async (prefix: string, into: Map<string, string>): Promise<void> => {
      for (const [key, content] of await this.state.storage.list<string>({ prefix })) into.set(key.slice(prefix.length), content);
    };
    await Promise.all([read(FILE_PREFIX, this.persistedFiles), read(BASELINE_PREFIX, this.persistedBaseline)]);
    const pick = (stored: Map<string, string>, paths: string[]): Record<string, string> =>
      Object.fromEntries(paths.filter((path) => stored.has(path)).map((path) => [path, stored.get(path) as string]));
    return { ...rest, files: pick(this.persistedFiles, fileIndex.files), baselineFiles: pick(this.persistedBaseline, fileIndex.baseline) };
  }

  /** Persist the session: only the files that changed since the last save get
   *  written, removed ones are deleted, and the small record goes last so it
   *  never lists a file that was not stored. */
  private async save(): Promise<void> {
    const session = this.session;
    if (!session) return;
    const puts: Record<string, string> = {};
    const deletes: string[] = [];
    const diff = (prefix: string, current: Record<string, string>, persisted: Map<string, string>): void => {
      for (const [path, content] of Object.entries(current)) {
        if (persisted.get(path) === content) continue;
        puts[prefix + path] = content;
        persisted.set(path, content);
      }
      for (const path of [...persisted.keys()]) {
        if (path in current) continue;
        deletes.push(prefix + path);
        persisted.delete(path);
      }
    };
    // Settled before the first await so a concurrent save diffs against this one.
    diff(FILE_PREFIX, session.files, this.persistedFiles);
    diff(BASELINE_PREFIX, session.baselineFiles, this.persistedBaseline);
    const { files, baselineFiles, ...record } = session;
    const stored: StoredSession = { ...record, fileIndex: { files: Object.keys(files), baseline: Object.keys(baselineFiles) } };
    try {
      const entries = Object.entries(puts);
      for (let i = 0; i < entries.length; i += STORAGE_BATCH)
        await this.state.storage.put(Object.fromEntries(entries.slice(i, i + STORAGE_BATCH)));
      await this.state.storage.put("session", stored);
      for (let i = 0; i < deletes.length; i += STORAGE_BATCH) await this.state.storage.delete(deletes.slice(i, i + STORAGE_BATCH));
    } catch (error) {
      // Unknown what landed: rewrite every file on the next save.
      this.persistedFiles.clear();
      this.persistedBaseline.clear();
      throw error;
    }
  }

  /** Validate Bearer token, bind session to user on first authenticated call. */
  private async validateAuth(
    request: Request,
    requireAuth: boolean,
    bindSession = true,
  ): Promise<{ userId: string | null; error: Response | null }> {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      if (requireAuth) {
        return { userId: null, error: json({ error: "Authorization required" }, 401, request, this.config.domain) };
      }
      return { userId: null, error: null };
    }

    const token = authHeader.slice(7);
    const session = await this.load();

    // If we already have an owner and the token hash matches, check TTL
    // ownerLoginVerified: a session bound before #560 may hold a display name
    // as its owner login, so it revalidates once instead of using the cache.
    if (session.ownerId && session.tokenHash && session.tokenAud === "console" && session.ownerLoginVerified) {
      const hash = await hashToken(token);
      if (hash === session.tokenHash) {
        const age = session.tokenValidatedAt ? Date.now() - session.tokenValidatedAt : Infinity;
        if (age < TOKEN_REVALIDATE_MS) {
          return { userId: session.ownerId, error: null };
        }
        // TTL expired — fall through to re-validate
      }
    }

    // Validate token against the platform API. api.freeappstore.online is a
    // route-mapped Worker on this zone, so a plain same-zone fetch() would
    // bypass it — go through the PLATFORM service binding (host is ignored for
    // bound calls; only the path matters). Fall back to the public URL only
    // when the binding is absent (e.g. local dev / cross-zone).
    const res = this.env.PLATFORM
      ? await this.env.PLATFORM.fetch("https://backend/v1/auth/me", {
          headers: { Authorization: `Bearer ${token}` },
        })
      : await fetch("https://api.freeappstore.online/v1/auth/me", {
          headers: { Authorization: `Bearer ${token}` },
        });

    if (!res.ok) {
      return { userId: null, error: json({ error: "Invalid auth token" }, 401, request, this.config.domain) };
    }

    const user = (await res.json()) as { id: string; login: string; githubLogin?: string; roles?: string[]; aud?: string };

    // This session writes to repos with the platform GITHUB_TOKEN on the
    // user's behalf, so only a first-party (console) session may drive it — a
    // token an app received is scoped to that app, and a pre-#495 token has no
    // audience at all (#495).
    if (user.aud !== "console") {
      return { userId: null, error: json({ error: "console session required" }, 401, request, this.config.domain) };
    }

    if (session.ownerId && session.ownerId !== user.id) {
      return { userId: null, error: json({ error: "Session belongs to another user" }, 403, request, this.config.domain) };
    }

    // Existing-only reads/patches authenticate without creating owner metadata
    // or refreshing stored token caches as a side effect.
    if (!bindSession) return { userId: user.id, error: null };

    // Bind or refresh session auth
    session.ownerId = user.id;
    // App ownership is a GitHub login (the backend checks githubLogin
    // everywhere). `login` is the display name for Google/Apple/email users,
    // which they choose, so it must never stand in for one (#12, #560): an
    // account without a GitHub login owns no app.
    session.ownerLogin = user.githubLogin || null;
    session.ownerLoginVerified = true;
    session.ownerIsAdmin = user.roles?.includes("admin") ?? false;
    session.tokenHash = await hashToken(token);
    session.tokenAud = user.aud;
    session.tokenValidatedAt = Date.now();
    await this.save();

    return { userId: user.id, error: null };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, this.config.domain) });
    }

    try {
      return await this.routeRequest(request, path, url);
    } catch (err) {
      console.error("Session error:", err);
      return json({ error: "Internal server error" }, 500, request, this.config.domain);
    }
  }

  // Capture session ID from the worker entry (needed for D1 writes)
  private async captureSessionMetadata(request: Request, url: URL): Promise<void> {
    const headerSessionId = request.headers.get("X-Session-Id");
    if (headerSessionId) {
      const requestedArchetype = parseAppArchetype(request.headers.get("X-App-Archetype") ?? url.searchParams.get("archetype"));
      const requestedPreset = parseStarterPreset(request.headers.get("X-App-Preset") ?? url.searchParams.get("preset"));
      const session = await this.load();
      let changed = false;
      if (!session.sessionId) {
        session.sessionId = headerSessionId;
        changed = true;
      }
      changed = this.applyArchetypeToEmptySession(session, requestedArchetype, requestedPreset) || changed;
      if (changed) await this.save();
    }
  }

  private async routeRequest(request: Request, path: string, url: URL): Promise<Response> {
    // Authenticate before revealing whether an existing-only target exists,
    // and never bind or scaffold an unknown session during that check.
    const existingOnly = path === "/workspace/files" || path === "/diagnostics" || path === "/delete";
    const auth = await this.validateAuth(request, true, !existingOnly);
    if (auth.error) return auth.error;
    if (existingOnly) {
      if (!(await this.state.storage.get("session"))) return json({ error: "No existing session found" }, 404, request, this.config.domain);
      const session = await this.load();
      if (!session.ownerId || session.ownerId !== auth.userId)
        return json({ error: "Session owner verification required" }, 403, request, this.config.domain);
    }
    // Only an authenticated owner may choose the starter (#741).
    if (!existingOnly) await this.captureSessionMetadata(request, url);

    const route = `${request.method} ${path}`;
    switch (route) {
      case "POST /chat":
        return this.handleChat(request);
      case "GET /live":
        return this.handleLive(request);
      case "GET /status":
        return this.handleStatus(request);
      case "GET /files":
        return this.handleListFiles(request);
      case "GET /workspace":
        return this.handleWorkspace(request);
      case "POST /workspace/files": {
        const result = await patchWorkspace(request, { state: this.state, load: () => this.load(), save: () => this.save() });
        const response = json(result.body, result.status, request, this.config.domain);
        response.headers.set("Cache-Control", "no-store");
        return response;
      }
      case "POST /workspace":
        return this.handleWorkspaceErrors(request);
      case "GET /history":
        return this.handleHistory(request);
      case "GET /diagnostics":
        return this.handleDiagnostics(request);
      case "GET /errors":
        return this.handleErrors(request);
      case "POST /import":
        return this.handleImport(request);
      case "POST /capabilities":
        return this.handleCapabilities(request);
      case "POST /reset":
        return this.handleReset(request);
      case "POST /delete":
        return this.handleDelete(request);
      case "POST /push-subscribe":
        return this.handlePushSubscribe(request);
      case "GET /orchestrator":
        return json(await this.orchestratorView(), 200, request, this.config.domain);
      case "POST /orchestrator/message":
        return this.handleOrchestratorMessage(request);
      case "POST /orchestrator/approve":
        return this.handleBacklogEdit(request, "approve");
      case "POST /orchestrator/add":
        return this.handleBacklogEdit(request, "add");
      case "POST /orchestrator/reorder":
        return this.handleBacklogEdit(request, "reorder");
      case "POST /orchestrator/update":
        return this.handleBacklogEdit(request, "update");
      case "POST /orchestrator/remove":
        return this.handleBacklogEdit(request, "remove");
      case "POST /orchestrator/publish":
        return this.handlePublish(request);
      case "POST /orchestrator/pause":
        return this.handlePause(request, true);
      case "POST /orchestrator/resume":
        return this.handlePause(request, false);
      case "POST /orchestrator/answer":
        return this.handleAnswerPublish(request);
      case "POST /orchestrator/settings":
        return this.handleOrchestratorSettings(request);
      default:
        return json({ error: "not found" }, 404, request, this.config.domain);
    }
  }

  /**
   * Persist a turn that failed validation before the agent ran (e.g. no API
   * key, bad provider). Without this the user's message + the error would live
   * only in the browser and get overwritten on reconnect, because /history
   * (DO-first) wouldn't know the turn happened. Every message must be saved.
   */
  private async recordErrorTurn(message: string, errorText: string): Promise<void> {
    const session = await this.load();
    session.messages.push({ role: "user", content: message.slice(0, 50_000) });
    session.messages.push({ role: "assistant", content: `Error: ${errorText}` });
    capMessages(session);
    await this.save();
    await this.syncToD1();
  }

  /** The 409 for a /chat that arrives while a turn is running, else null. */
  private async turnInProgress(request: Request): Promise<Response | null> {
    const active = await this.activePendingTurn();
    if (!active) return null;
    const session = await this.load();
    return this.jsonWithLastEventId(
      { error: "A build is already in progress.", turnId: active.turnId, status: this.computeDevStatus(session, true), liveUrl: "/live" },
      409,
      request,
      active.turnId,
      { "Retry-After": "2" },
    );
  }

  /** POST /chat — stream an agent turn via SSE */
  private async handleChat(request: Request): Promise<Response> {
    const busy = await this.turnInProgress(request);
    if (busy) return busy;
    // Validate before writing pendingTurn (early returns must not lock the session).
    const contentLength = parseInt(request.headers.get("Content-Length") || "0", 10);
    if (contentLength > 200_000) {
      return json({ error: "Request too large (max 200KB)" }, 413, request, this.config.domain);
    }

    const body = await request.json<ChatBody>().catch(() => null);
    if (!body || typeof body !== "object") {
      return json({ error: "invalid JSON body" }, 400, request, this.config.domain);
    }
    await this.recordAiSource(body);

    if (!body.message || !body.aiConfig?.provider || !body.aiConfig?.model) {
      return json({ error: "message, aiConfig.provider, and aiConfig.model are required" }, 400, request, this.config.domain);
    }
    // apiKey may be empty if the worker resolved it from the platform vault
    // and injected it into the body before forwarding to the DO.
    if (!body.aiConfig.apiKey) {
      const msg = "No API key found. Add one in Profile → AI Providers, or configure it in the platform key vault.";
      await this.recordErrorTurn(body.message, msg);
      return json({ error: msg }, 400, request, this.config.domain);
    }

    const validProviders = ["anthropic", "openai", "google", "github", "openrouter"];
    if (!validProviders.includes(body.aiConfig.provider)) {
      const msg = `Invalid provider. Use: ${validProviders.join(", ")}`;
      await this.recordErrorTurn(body.message, msg);
      return json({ error: msg }, 400, request, this.config.domain);
    }

    // Truncate message to prevent storage abuse
    if (body.message.length > 50_000) {
      body.message = body.message.slice(0, 50_000);
    }
    const requestedArchetype = parseAppArchetype(body.archetype);
    const requestedPreset = parseStarterPreset(body.preset);
    if (requestedArchetype || requestedPreset) {
      const session = await this.load();
      if (this.applyArchetypeToEmptySession(session, requestedArchetype, requestedPreset)) await this.save();
    }

    if (body.taskId !== undefined) {
      const task = typeof body.taskId === "string" ? await this.state.storage.get<PromptTask>(taskKey(body.taskId)) : undefined;
      if (!task || task.status === "running") {
        return json({ error: "That task is not waiting for an answer and has not finished." }, 400, request, this.config.domain);
      }
      // A publish that waits (Try again / Stop, or held on a repo conflict) is answered by the orchestrator, whichever endpoint the client used (#1058).
      if (task.status === "needs_input" && task.origin === "publish") return this.answerPublishTask(request, task, body);
      if (task.status === "needs_input") {
        // Skipping ends a task that stopped at its budget (stop, cancel and no too) or that kept failing (its "Skip it" option); any
        // other answer resumes it (#1058, #1059). A question the model asked keeps "no" as an answer for the model.
        const skips = task.budgetStop
          ? stopsPublish(body.message)
          : !!task.options?.some((o) => /^skip\b/i.test(o)) && /^\s*skip\b/i.test(body.message);
        if (skips) {
          await this.closeWaiting(task, "Skipped by you.");
          await this.scheduleNext({ aiConfig: body.aiConfig, authHeader: request.headers.get("Authorization") || undefined });
          return json(await this.orchestratorView(), 200, request, this.config.domain);
        }
        // Its failures count from zero again, as for an answer through the orchestrator (resumeWaiting).
        await this.writeBacklog(resetFailures(await this.readBacklog(), task.fixOf ?? task.id));
      }
      if (task.status !== "needs_input") {
        // A follow-up on a finished task (#1053): not a publish, and like a new prompt it waits for any task that asks the user.
        if (task.origin === "publish")
          return json({ error: "A publish has no conversation. Send a new message instead." }, 400, request, this.config.domain);
        const tasks = await this.readTasks();
        if (waitingBlocks(await this.readBacklog(tasks), tasks)) {
          const waitingTask = tasks.find((other) => other.status === "needs_input");
          return json(
            { error: "A task is waiting for your answer. Answer it first.", taskId: waitingTask?.id },
            409,
            request,
            this.config.domain,
          );
        }
      }
    } else {
      // A new prompt does not start while a task waits for its answer; the orchestrator decides what runs (#1044).
      const tasks = await this.readTasks();
      if (waitingBlocks(await this.readBacklog(tasks), tasks)) {
        const waitingTask = tasks.find((task) => task.status === "needs_input");
        return json(
          { error: "A task is waiting for your answer. Answer it first, or tell the orchestrator to carry on.", taskId: waitingTask?.id },
          409,
          request,
          this.config.domain,
        );
      }
    }

    // Reading the body let other requests in: a second /chat may have started
    // a turn since the first check (#599). Nothing from here to the pendingTurn
    // write yields to another request.
    const raced = await this.turnInProgress(request);
    if (raced) return raced;

    return this.startAlarmTurn(request, body);
  }

  // ── Alarm-driven turn ──

  /** The persisted turn, if one is running. A turn whose heartbeat is older
   *  than any step budget is stale (its alarm was lost): fail it so it can't
   *  lock the session forever. */
  private async activePendingTurn(): Promise<PendingTurn | null> {
    const pending = await this.state.storage.get<PendingTurn>("pendingTurn");
    if (!pending) return null;
    if (Date.now() - pending.heartbeat > INFRA_STALL_THRESHOLD_MS) {
      await this.failTurn(pending, `Build stalled — no progress for >${INFRA_STALL_THRESHOLD_MS / 1000}s`, "alarm", true);
      return null;
    }
    return pending;
  }

  private sessionContext(session: SessionState): SessionContext {
    const names = Object.keys(session.files);
    return {
      appId: session.appId,
      appName: session.appName,
      fileCount: names.length,
      projectMap: buildProjectMap(session.files),
      freshTemplate: canPrepareFreshCapabilityPackages(session),
    };
  }

  /** What a task's model call sees: its own thread and a summary of the other tasks (#1043). */
  private async taskContext(session: SessionState, taskId: string): Promise<{ history: Message[]; ctx: SessionContext }> {
    const tasks = await this.readTasks();
    return {
      history: taskThread(session.messages, taskId, tasks),
      ctx: { ...this.sessionContext(session), taskSummary: taskSummary(tasks, taskId) },
    };
  }

  /** /chat: start the turn, then relay its events. */
  private async startAlarmTurn(request: Request, body: { message: string; aiConfig: AIConfig; taskId?: string }): Promise<Response> {
    const turnId = body.taskId ?? crypto.randomUUID();
    const pending = await this.beginTurn(
      { aiConfig: body.aiConfig, authHeader: request.headers.get("Authorization") || undefined },
      { turnId, message: body.message, resume: !!body.taskId },
    );
    if ("held" in pending) return json({ error: pending.held, taskId: turnId }, 409, request, this.config.domain);
    const { readable, writable } = new TransformStream<Uint8Array>();
    // Not awaited: the relay lives as long as the client reads. If the client
    // goes away the write fails and the relay stops; the alarm carries on.
    void this.relayTurnEvents(pending.turnId, writable.getWriter(), this.parseLastEventId(request));
    return new Response(readable, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Last-Event-ID": "0",
        ...corsHeaders(request, this.config.domain),
      },
    });
  }

  /** Persist a turn, arm the alarm and record its task. `resume` continues a waiting task under its id; `item` is the backlog task starting. */
  private async beginTurn(
    creds: RunCreds,
    given: { turnId: string; message: string; resume: boolean; item?: BacklogItem; chained?: boolean; publish?: ToolCall },
  ): Promise<PendingTurn | { held: string }> {
    const { aiConfig, authHeader } = creds;
    let turn = given;
    let repoNote: string | undefined;
    // The draft must match the repo before a task works on it (#1048).
    if (!turn.publish) {
      const gate = await this.repoGate(creds, turn);
      if ("held" in gate) return gate;
      if ("pending" in gate) return gate.pending;
      turn = gate.turn;
      repoNote = gate.note;
      // The gate waited on GitHub, which let another request start a turn.
      if (await this.state.storage.get("pendingTurn")) return { held: "A task is already running." };
    }
    const session = await this.load();
    const previewErrors = session.previewDiagnostics?.errors;
    const turnId = turn.turnId;
    const { history, ctx } = await this.taskContext(session, turnId);
    if (repoNote) ctx.repoNote = repoNote;
    session.messages.push({ role: "user", content: turn.message, turnId });
    capMessages(session);
    await this.save();

    const now = Date.now();
    const pending: PendingTurn = {
      turnId,
      message: turn.message,
      aiConfig,
      authHeader,
      phase: turn.publish ? "main-infra" : "main",
      loopIndex: 0,
      retries: 0,
      messagesCursor: session.messages.length - 1,
      prepared: turn.publish ? null : prepareTurn(aiConfig, history, turn.message, this.config, { ...ctx, previewErrors }),
      newMessages: [{ role: "user", content: turn.message, turnId }],
      anyToolCalls: false,
      infraQueue: turn.publish ? [turn.publish] : [],
      ...(turn.publish ? { publish: true } : {}),
      infraResults: [],
      turnSaved: false,
      heartbeat: now,
      startedAt: now,
    };
    const previousTurnId = await this.state.storage.get<string>(LATEST_TURN_ID_KEY);
    // Turns the backlog chains keep the one before, so a client still reading it gets its last events.
    const olderTurnId = await this.state.storage.get<string>(OLDER_TURN_ID_KEY);
    if (olderTurnId && olderTurnId !== pending.turnId) await this.state.storage.delete(turnEventsKey(olderTurnId));
    await this.state.storage.delete(OLDER_TURN_ID_KEY);
    if (previousTurnId && previousTurnId !== pending.turnId) {
      if (turn.chained) await this.state.storage.put(OLDER_TURN_ID_KEY, previousTurnId);
      else await this.state.storage.delete(turnEventsKey(previousTurnId));
    }
    await this.state.storage.put("pendingTurn", pending);
    await this.state.storage.put(LATEST_TURN_ID_KEY, pending.turnId);
    await this.state.storage.put(turnEventsKey(pending.turnId), {
      turnId: pending.turnId,
      startedAt: now,
      nextSeq: 1,
      events: [],
    } satisfies TurnEventLog);
    await this.state.storage.delete("turnEvents"); // pre-#43 compatibility key; do not replay stale turns.
    const resumed = turn.resume ? await this.state.storage.get<PromptTask>(taskKey(turnId)) : undefined;
    if (resumed) {
      const { question: _q, options: _o, completedAt: _c, result: _r, reason: _why, budgetStop, ...rest } = resumed;
      // Answering a budget stop, or following up on a finished task (#1053), grants one more allowance.
      const more = budgetStop || resumed.status !== "needs_input";
      await this.storeTask({ ...rest, status: "running", ...(more ? { extended: (rest.extended ?? 0) + 1 } : {}) });
    } else {
      await this.storeTask({ ...freshTask(turnId, taskText(scrubber(aiConfig)(turn.message)), now, turn.item), status: "running" });
    }
    await this.emitter(pending)({ type: "task", data: JSON.stringify(await this.state.storage.get(taskKey(turnId))) });
    await this.flushEvents();
    await this.state.storage.setAlarm(now);
    await this.syncToD1();
    return pending;
  }

  /** GET /live — reconnect to the current or most recent turn event log. */
  private async handleLive(request: Request): Promise<Response> {
    const latestTurnId = await this.state.storage.get<string>(LATEST_TURN_ID_KEY);
    const log = latestTurnId ? await this.loadTurnLog(latestTurnId) : await this.loadTurnLog();
    if (!log) {
      return json({ error: "No live turn is available." }, 404, request, this.config.domain);
    }

    const { readable, writable } = new TransformStream<Uint8Array>();
    void this.relayTurnEvents(log.turnId, writable.getWriter(), this.parseLastEventId(request));
    return new Response(readable, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Last-Event-ID": String(Math.max(0, log.nextSeq - 1)),
        ...corsHeaders(request, this.config.domain),
      },
    });
  }

  private parseLastEventId(request: Request): number {
    const raw = request.headers.get("Last-Event-ID");
    if (!raw) return 0;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  private async loadTurnLog(turnId?: string): Promise<TurnEventLog | undefined> {
    if (turnId) return this.state.storage.get<TurnEventLog>(turnEventsKey(turnId));
    const latestTurnId = await this.state.storage.get<string>(LATEST_TURN_ID_KEY);
    if (latestTurnId) return this.state.storage.get<TurnEventLog>(turnEventsKey(latestTurnId));
    return this.state.storage.get<TurnEventLog>("turnEvents");
  }

  private async putTurnLog(log: TurnEventLog): Promise<void> {
    await this.state.storage.put(turnEventsKey(log.turnId), log);
  }

  private async currentEventSeq(turnId?: string): Promise<number> {
    const log = await this.loadTurnLog(turnId);
    return log ? Math.max(0, log.nextSeq - 1) : 0;
  }

  private async jsonWithLastEventId(
    data: unknown,
    status: number,
    request: Request,
    turnId?: string,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    return new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "Last-Event-ID": String(await this.currentEventSeq(turnId)),
        ...extraHeaders,
        ...corsHeaders(request, this.config.domain),
      },
    });
  }

  /** Stream a turn's persisted events to one SSE client until the turn ends. */
  private async relayTurnEvents(turnId: string, writer: WritableStreamDefaultWriter<Uint8Array>, afterSeq = 0): Promise<void> {
    const encoder = new TextEncoder();
    let seen = afterSeq;
    const deadline = Date.now() + RELAY_MAX_MS;
    // A cancelled stream rejects `closed` even when nothing is being written.
    let gone = false;
    writer.closed.catch(() => {
      gone = true;
    });
    try {
      for (;;) {
        if (gone) break;
        const pending = await this.state.storage.get<PendingTurn>("pendingTurn");
        const log = await this.loadTurnLog(turnId);
        if (log?.turnId === turnId) {
          for (const e of log.events) {
            if (e.seq <= seen) continue;
            const safe = publicEvent({ type: e.type, data: e.data }, turnId);
            if (safe) await writer.write(encoder.encode(`id: ${e.seq}\ndata: ${JSON.stringify(safe)}\n\n`));
            seen = e.seq;
          }
        }
        // Events are flushed before pendingTurn is deleted, so this read saw them all.
        if (!pending || pending.turnId !== turnId || Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, RELAY_POLL_MS));
      }
    } catch {
      /* client disconnected — the alarm loop is unaffected */
    } finally {
      writer.close().catch(() => {});
    }
  }

  /** Emits provider stream events plus session events (deploy_status). */
  private emitter(pending: PendingTurn, terminal = false): (event: TurnEvent) => Promise<void> {
    const scrub = scrubber(pending.aiConfig);
    return async (event) => {
      if (!terminal && this.abandonedTurns.has(pending.turnId)) return;
      this.lastProgressAt = Date.now();
      const projected = publicEvent(event, pending.turnId);
      if (!projected) return;
      const safe = { ...projected, data: scrub(projected.data), timestamp: Date.now() };
      if (!this.eventBuffer || this.eventBuffer.turnId !== pending.turnId) {
        this.eventBuffer = { turnId: pending.turnId, events: [], lastFlush: Date.now() };
      }
      this.eventBuffer.events.push(safe);
      // A large write may stream arguments for many seconds without another
      // display event. Persist its filename now, before that generation ends.
      if (event.type === "tool_progress" || this.eventBuffer.events.length >= 20 || Date.now() - this.eventBuffer.lastFlush >= 250)
        await this.flushEvents();
    };
  }

  private async flushEvents(): Promise<void> {
    const buf = this.eventBuffer;
    if (!buf || buf.events.length === 0) return;
    const pending = buf.events.splice(0);
    buf.lastFlush = Date.now();
    const stored = await this.loadTurnLog(buf.turnId);
    const log: TurnEventLog = stored?.turnId === buf.turnId ? stored : { turnId: buf.turnId, nextSeq: 1, events: [] };
    for (const e of pending) {
      log.events.push({ seq: log.nextSeq++, type: e.type, data: e.data, ...(e.timestamp !== undefined ? { timestamp: e.timestamp } : {}) });
    }
    if (log.events.length > MAX_TURN_EVENTS) log.events = log.events.slice(-MAX_TURN_EVENTS);
    await this.state.storage.put(LATEST_TURN_ID_KEY, log.turnId);
    await this.putTurnLog(log);
    const task = await this.state.storage.get<PromptTask>(taskKey(buf.turnId));
    if (task) await this.storeTask(taskEvents(task, pending));
  }

  private async readTasks(): Promise<PromptTask[]> {
    const ids = (await this.state.storage.get<string[]>(TASK_IDS_KEY)) ?? [];
    const rows = await Promise.all(ids.map((id) => this.state.storage.get<PromptTask>(taskKey(id))));
    return rows.filter((row): row is PromptTask => !!row);
  }

  private async storeTask(task: PromptTask): Promise<void> {
    const ids = (await this.state.storage.get<string[]>(TASK_IDS_KEY)) ?? [];
    if (!ids.includes(task.id)) {
      ids.push(task.id);
      const removed = ids.splice(0, Math.max(0, ids.length - MAX_PROMPT_TASKS));
      if (removed.length) await this.state.storage.delete(removed.map(taskKey));
      await this.state.storage.put(TASK_IDS_KEY, ids);
    }
    await this.state.storage.put(taskKey(task.id), boundPromptTask(task));
  }

  private async recordTaskChanges(pending: PendingTurn, before: Record<string, string>, after: Map<string, string>): Promise<void> {
    const task = await this.state.storage.get<PromptTask>(taskKey(pending.turnId));
    if (task) await this.storeTask(taskChanges(task, before, after));
  }

  private async finishTask(pending: PendingTurn, interrupted = false): Promise<void> {
    await this.flushEvents();
    const task = await this.state.storage.get<PromptTask>(taskKey(pending.turnId));
    if (!task) return; // Older running turns have no retained task record.
    const session = await this.load();
    const result = [...session.messages]
      .reverse()
      .find((message) => message.turnId === pending.turnId && message.role === "assistant" && !message.internal && message.content.trim());
    const scrub = scrubber(pending.aiConfig);
    const waiting = !interrupted && !pending.failureReason ? pending.question : undefined;
    const finished: PromptTask = boundPromptTask({
      ...task,
      status: interrupted ? "interrupted" : pending.failureReason ? "failed" : waiting ? "needs_input" : "completed",
      completedAt: Date.now(),
      ...(waiting
        ? {
            ...(pending.budgetStop ? { budgetStop: true } : {}),
            question: taskText(waiting.text, 1000),
            ...(waiting.options.length ? { options: waiting.options.map((o) => taskText(o, 100)) } : {}),
          }
        : {}),
      ...(result ? { result: taskText(scrub(result.content)) } : {}),
      ...(pending.failureReason ? { reason: taskText(scrub(pending.failureReason), 500) } : {}),
    });
    await this.storeTask(finished);
    await this.emitter(pending, true)({ type: "task", data: JSON.stringify(finished) });
  }

  /** Write the current LLM phase's messages into session.messages. */
  private commitPhaseMessages(session: SessionState, pending: PendingTurn): void {
    session.messages = [
      ...session.messages.slice(0, pending.messagesCursor),
      ...pending.newMessages.map((message) => ({ ...message, turnId: pending.turnId })),
    ];
    pending.messagesCursor = Math.max(0, pending.messagesCursor - capMessages(session));
  }

  /** Stop tracking the oldest files past MAX_FILES, in the baseline too: a file
   *  missing only from the working set would be pushed as a deletion
   *  (computeFileDelta), while an untracked one is left alone in the repo. */
  private trimFiles(session: SessionState): void {
    const fileKeys = Object.keys(session.files);
    if (fileKeys.length > MAX_FILES) {
      const keep = new Set(fileKeys.slice(-MAX_FILES));
      for (const k of fileKeys) {
        if (keep.has(k)) continue;
        delete session.files[k];
        delete session.baselineFiles[k];
      }
    }
  }

  /** Durable Object alarm: run one step of the pending turn, persist, re-arm. */
  async alarm(): Promise<void> {
    const pending = await this.state.storage.get<PendingTurn>("pendingTurn");
    if (!pending) return;
    const session = await this.load();

    const budget = pending.phase.endsWith("infra") ? INFRA_STALL_THRESHOLD_MS : STALL_THRESHOLD_MS;
    if (Date.now() - pending.heartbeat > budget) {
      await this.failTurn(
        pending,
        `Build stalled — no progress for >${budget / 1000}s (${pending.phase}, step ${pending.loopIndex})`,
        "alarm",
        true,
      );
      return;
    }

    let next: number | "done";
    this.lastProgressAt = Date.now();
    try {
      next = await withIdleTimeout(
        this.runTurnStep(session, pending),
        budget,
        () => this.lastProgressAt,
        `Build stalled — no progress for >${budget / 1000}s (${pending.phase}, step ${pending.loopIndex})`,
      );
    } catch (err) {
      if (this.abandonedTurns.has(pending.turnId)) return;
      if (err instanceof StallError) {
        this.abandonedTurns.add(pending.turnId);
        await this.failTurn(pending, err.message, "alarm", true);
      } else if (pending.phase.startsWith("followup")) {
        await this.failTurn(pending, `The agent could not continue the original task: ${String(err)}`, "follow-up", true);
      } else {
        await this.failTurn(pending, String(err), "chat", false);
      }
      return;
    }

    if (this.abandonedTurns.has(pending.turnId)) return;
    if (next === "done") {
      await this.completeTurn(pending);
      return;
    }
    pending.heartbeat = Date.now();
    await this.flushEvents();
    await this.save();
    await this.state.storage.put("pendingTurn", pending);
    await this.state.storage.setAlarm(Date.now() + next);
  }

  /** One step. Returns the delay before the next alarm, or "done". */
  private async runTurnStep(session: SessionState, pending: PendingTurn): Promise<number | "done"> {
    if (pending.phase === "main-infra" || pending.phase === "followup-infra") return this.runInfraStep(session, pending);

    const emit = this.emitter(pending);
    if (pending.loopIndex >= MAX_LOOPS || (pending.totalSteps ?? pending.loopIndex) >= MAX_MODEL_STEPS) {
      const message = "The agent reached this turn's step limit before finishing. Your files are saved. Send a message to continue.";
      await emit({ type: "error", data: message });
      pending.newMessages.push({ role: "assistant", content: message });
      return this.finishLlmPhase(session, pending, `step-limit: ${message}`);
    }
    if (!pending.prepared) return this.finishLlmPhase(session, pending);
    const overBudget = await this.taskBudgetStop(pending);
    if (overBudget) return this.stopForBudget(session, pending, overBudget);
    pending.totalSteps = (pending.totalSteps ?? pending.loopIndex) + 1;

    const files = new Map(Object.entries(session.files));
    const counted = collectUsage(emit);
    const reads = new Map(Object.entries(pending.fileReads ?? {}));
    const step = await runAgentStep(
      pending.aiConfig,
      pending.prepared,
      files,
      this.config,
      counted.emit,
      this.env,
      canPrepareFreshCapabilityPackages(session),
      reads,
    );
    pending.fileReads = Object.fromEntries(reads);
    if (this.abandonedTurns.has(pending.turnId)) return "done";
    addUsage(session.tokenUsage, counted.usage);
    const usedTask = await this.state.storage.get<PromptTask>(taskKey(pending.turnId));
    if (usedTask) await this.storeTask(taskUsage(usedTask, counted.usage));
    const used = await this.readBudget();
    await this.writeBudget({ ...used, steps: used.steps + 1 });

    const scrub = scrubber(pending.aiConfig);
    switch (step.kind) {
      case "threw":
        // The error event is already out; keep it in the transcript and the error log too (#599).
        pending.newMessages.push({ role: "assistant", content: `Error: ${scrub(step.message)}` });
        return this.finishLlmPhase(session, pending, scrub(step.message));
      case "stream_error":
        pending.newMessages.push({ role: "assistant", content: scrub(step.message) });
        return this.finishLlmPhase(session, pending, scrub(step.message));
      case "rate_limited": {
        pending.retries++;
        if (pending.retries > MAX_RATE_LIMIT_RETRIES) {
          const message = "Rate limited after 3 retries. Wait a minute or switch to a BYOK provider (gear icon).";
          await emit({ type: "error", data: message });
          pending.newMessages.push({ role: "assistant", content: `Error: ${message}` });
          return this.finishLlmPhase(session, pending, message);
        }
        const retryDelay = 5000 * pending.retries;
        await emit({
          type: "text",
          data: `\n_Rate limited — retrying in ${retryDelay / 1000}s (attempt ${pending.retries}/${MAX_RATE_LIMIT_RETRIES})..._\n`,
        });
        return retryDelay; // same loopIndex
      }
    }

    pending.retries = 0;
    const appended = step.appended.map((message) => ({ ...message, turnId: pending.turnId }));
    const diagnostics = appended
      .flatMap((message) => message.toolResults ?? [])
      .flatMap((result) => {
        const diagnostic = readCheckDiagnostic(result.diagnostics);
        return diagnostic ? [diagnostic] : [];
      });
    const latestDiagnostic = diagnostics.at(-1);
    if (latestDiagnostic) {
      const task = await this.state.storage.get<PromptTask>(taskKey(pending.turnId));
      if (task)
        await this.storeTask({ ...task, checks: explainChecks(latestDiagnostic.checks).map(({ name, status }) => ({ name, status })) });
    }
    pending.prepared.messages.push(...appended);
    pending.newMessages.push(...appended);
    const filesChanged =
      files.size !== Object.keys(session.files).length ||
      Object.entries(session.files).some(([path, content]) => files.get(path) !== content);
    await this.recordTaskChanges(pending, session.files, files);
    session.files = Object.fromEntries(files);
    // The turn has had the preview's errors. What the typecheck found describes the source, so it stays until the source changes.
    const typeErrors = session.previewDiagnostics?.typeErrors;
    session.previewDiagnostics =
      !filesChanged && session.previewDiagnostics && typeErrors
        ? { revision: session.previewDiagnostics.revision, errors: [], typeErrors }
        : undefined;
    if (step.kind === "final") return this.finishFinalStep(session, pending, pending.prepared, step.appended.length === 0);
    if (step.kind === "ask") {
      pending.question = { text: scrub(step.question), options: step.options.map(scrub) };
      this.commitPhaseMessages(session, pending);
      return this.finishLlmPhase(session, pending);
    }
    this.commitPhaseMessages(session, pending);
    pending.anyToolCalls = true;
    if (step.kind === "infra") {
      // A requested action gets its real result before judging further searches.
      if (pending.searchProgress) pending.searchProgress.unchanged = 0;
      pending.infraQueue = step.infraRequests.map((r) => r.toolCall);
      return this.finishLlmPhase(session, pending);
    }
    const searches = await searchProgress(pending.searchProgress, appended, filesChanged, pending.nudged);
    pending.searchProgress = searches.progress;
    if (searches.action === "stop") return this.stopIncompleteTurn(session, pending, SEARCH_PROGRESS_ERROR);
    if (searches.action === "nudge") {
      pending.nudged = true;
      appendStallNudge(pending.prepared.messages, pending.newMessages, searchProgressPrompt(pending.message));
      this.commitPhaseMessages(session, pending);
    }
    pending.loopIndex++;
    return stepDelayMs(pending.aiConfig);
  }

  private async finishFinalStep(
    session: SessionState,
    pending: PendingTurn,
    prepared: PreparedTurn,
    empty: boolean,
  ): Promise<number | "done"> {
    const emit = this.emitter(pending);
    const unfinished = unfinishedTask(pending.newMessages, pending.anyToolCalls);
    const stall = readOnlyStallAction(pending.newMessages, pending.anyToolCalls, session.appId, pending.nudged ?? false);
    if (stall === "nudge") {
      pending.nudged = true;
      appendStallNudge(prepared.messages, pending.newMessages, unfinished ? UNFINISHED_NUDGE : undefined);
      this.commitPhaseMessages(session, pending);
      pending.loopIndex++;
      return stepDelayMs(pending.aiConfig);
    }
    if (stall === "give_up") {
      const message = unfinished ? UNFINISHED_VISIBLE_ERROR : STALL_VISIBLE_ERROR;
      await emit({ type: "error", data: message });
      pending.newMessages.push({ role: "assistant", content: message });
      return this.finishLlmPhase(session, pending, `incomplete-task: ${message}`);
    } else if (empty && pending.phase === "main") {
      // Nothing came back at all. A missing follow-up summary needs no notice.
      await emit({ type: "error", data: EMPTY_REPLY_ERROR });
      pending.newMessages.push({ role: "assistant", content: `Error: ${EMPTY_REPLY_ERROR}` });
      return this.finishLlmPhase(session, pending, EMPTY_REPLY_ERROR);
    }
    this.commitPhaseMessages(session, pending);
    return this.finishLlmPhase(session, pending);
  }

  /** End of an LLM phase: record terminal errors, commit, then infra or done. */
  private async finishLlmPhase(session: SessionState, pending: PendingTurn, streamError?: string): Promise<number | "done"> {
    const terminal =
      streamError ??
      emptyNoOutputError(
        pending.newMessages,
        pending.infraQueue.map((toolCall) => ({ toolCall })),
        pending.anyToolCalls,
      );
    if (terminal) pending.failureReason = terminal;
    if (terminal)
      this.logError(
        terminal.startsWith("empty-no-output")
          ? "agent-empty"
          : terminal.startsWith("incomplete-task") || terminal.startsWith("step-limit")
            ? "agent-incomplete"
            : "agent-stream",
        terminal,
      );
    this.commitPhaseMessages(session, pending);
    if (session.errors.length > MAX_ERRORS) session.errors = session.errors.slice(-MAX_ERRORS);
    this.trimFiles(session);
    if (pending.phase === "main") pending.turnSaved = true;
    await this.save();
    await this.syncToD1();

    if (pending.infraQueue.length === 0) return "done";
    if (!this.deployEnv()) {
      pending.failureReason = "Server configuration error: deploy environment not available.";
      await this.emitter(pending)({ type: "error", data: pending.failureReason });
      return "done";
    }
    pending.phase = pending.phase === "main" ? "main-infra" : "followup-infra";
    pending.infraResults = [];
    return 0;
  }

  private deployEnv(): DeployEnv | null {
    return this.env.GITHUB_TOKEN ? { GITHUB_TOKEN: this.env.GITHUB_TOKEN, PLATFORM: this.env.PLATFORM, DB: this.env.DB } : null;
  }

  /** Execute the next queued infra tool (one per alarm). */
  private async runInfraStep(session: SessionState, pending: PendingTurn): Promise<number | "done"> {
    const emit = this.emitter(pending);
    const tc = pending.infraQueue[pending.infraResults.length];
    const deployEnv = this.deployEnv();
    if (tc && deployEnv) {
      const running = readActivity(tc, "running");
      if (running) await emit({ type: "tool_progress", data: JSON.stringify(activityPayload(running)) });
      const files = new Map(Object.entries(session.files));
      const baselineFiles = new Map(Object.entries(session.baselineFiles));
      let toolResult: string;
      try {
        toolResult = await executeInfraTool(tc, {
          appId: session.appId,
          ownerId: session.ownerId,
          ownerLogin: session.ownerLogin,
          authHeader: pending.authHeader,
          files,
          baselineFiles,
          repoHead: session.repoHead,
          onRepoHead: (sha) => {
            session.repoHead = sha;
          },
          env: deployEnv,
          config: this.config,
          isAdmin: session.ownerIsAdmin ?? false,
          deployStatus: session.deployStatus,
          typeErrors: () => this.currentTypeErrors(session),
          onDeployStatus: async (status) => {
            if (this.abandonedTurns.has(pending.turnId)) return;
            if (status.phase === "error") pending.deployError = status.error;
            else if (status.phase === "live") pending.deployError = undefined;
            session.deployStatus = status;
            this.logDeploy(status.phase, deployStatusDetail(status));
            if (status.phase === "error") this.logError("deploy", status.error);
            await this.save();
            await emit({ type: "deploy_status", data: JSON.stringify(status) });
            if (status.phase === "live" || status.phase === "error") {
              await this.sendPush(status.phase === "live" ? "Your build is live!" : "Build failed");
              await this.syncToD1();
            }
          },
          onAppDeployed: async (id, name) => {
            if (this.abandonedTurns.has(pending.turnId)) return;
            session.appId = id;
            session.appName = name;
            session.deployStatus = { phase: "provisioning", steps: [] };
            this.logDeploy("provisioning", `Starting deploy for ${name} (${id})`);
            await this.save();
          },
        });
      } catch (err) {
        toolResult = `Tool ${tc.name} threw an error: ${String(err)}`;
      }
      if (this.abandonedTurns.has(pending.turnId)) return "done";
      await this.recordTaskChanges(pending, session.files, files);
      // A refused or read-only tool leaves the source, and so what the browser found in it, as it was.
      const sourceChanged =
        files.size !== Object.keys(session.files).length ||
        Object.entries(session.files).some(([path, content]) => files.get(path) !== content);
      session.files = Object.fromEntries(files);
      if (sourceChanged) delete session.previewDiagnostics;
      session.baselineFiles = Object.fromEntries(baselineFiles);
      const result = { id: tc.id, content: boundedToolOutput(toolResult), isError: failedToolResult(tc.name, { content: toolResult }) };
      await emit({ type: "tool_result", data: JSON.stringify(toolResultEvent(tc, result)) });
      pending.infraResults.push(result);
      if (pending.infraResults.length < pending.infraQueue.length) return 0;
    }
    if (pending.publish) return this.finishPublish(session, pending);

    // All infra tools done: one tool_result message matching the assistant's calls.
    session.messages.push({ role: "tool_result", content: "", toolResults: pending.infraResults, turnId: pending.turnId });
    capMessages(session);
    const hasError = pending.infraResults.some((r) => r.isError === true);
    const followups = pending.followups ?? 0;
    if (followups >= MAX_INFRA_FOLLOWUPS || (pending.totalSteps ?? 0) >= MAX_MODEL_STEPS)
      return this.stopIncompleteTurn(session, pending, ACTION_LIMIT_NOTICE);
    await this.save();
    await this.syncToD1();

    // Reads advance the original task, not a synthetic "summarise" task.
    pending.followups = followups + 1;
    const followUpPrompt = continuationPrompt(pending.message, hasError);
    pending.phase = "followup";
    pending.loopIndex = 0;
    pending.retries = 0;
    pending.anyToolCalls = false;
    pending.fileReads = undefined;
    pending.infraQueue = [];
    pending.infraResults = [];
    pending.messagesCursor = session.messages.length;
    const followup = await this.taskContext(session, pending.turnId);
    pending.prepared = prepareTurn(pending.aiConfig, followup.history, followUpPrompt, this.config, followup.ctx);
    pending.newMessages = [{ role: "user", content: followUpPrompt, internal: true }];
    return 0;
  }

  /** The orchestrator's publish ran: record the outcome as the task's result. No model reads it. A failure becomes a fix task in afterTurn. */
  private async finishPublish(session: SessionState, pending: PendingTurn): Promise<"done"> {
    const result = pending.infraResults[0];
    const content = result?.content ?? "The publish did not run.";
    const summary = taskText(scrubber(pending.aiConfig)(content.split("\n")[0] ?? content), 500);
    if (content.includes(REPO_MOVED_PREFIX)) {
      // Not a failed build: nothing was pushed and the live version is unchanged.
      pending.failureReason = summary;
      pending.repoMoved = true;
    } else if (result?.isError !== false) {
      pending.failureReason = summary;
      pending.deployError ??= taskText(scrubber(pending.aiConfig)(content), 3000);
    }
    session.messages.push({
      role: "assistant",
      content: result?.isError === false ? content.slice(0, 2000) : summary,
      turnId: pending.turnId,
    });
    capMessages(session);
    pending.turnSaved = true;
    await this.save();
    await this.syncToD1();
    return "done";
  }

  // ── Budgets (#1045) ──

  private async readBudget(): Promise<BudgetState> {
    const stored = await this.state.storage.get(BUDGET_KEY);
    return stored ? readBudgetState(stored) : emptyBudget();
  }

  private async writeBudget(budget: BudgetState): Promise<void> {
    await this.state.storage.put(BUDGET_KEY, budget);
  }

  private async projectUse(budget?: BudgetState): Promise<BudgetUse> {
    const session = await this.load();
    return { steps: (budget ?? (await this.readBudget())).steps, tokens: tokensOf(session.tokenUsage) };
  }

  /** Why the running task may not take another model call, or null. */
  private async taskBudgetStop(pending: PendingTurn): Promise<string | null> {
    const task = await this.state.storage.get<PromptTask>(taskKey(pending.turnId));
    return task ? taskOverBudget((await this.readBudget()).settings, task) : null;
  }

  /** The task stops at its cap and waits for the user, who can give it more budget or skip it. */
  private async stopForBudget(session: SessionState, pending: PendingTurn, reason: string): Promise<number | "done"> {
    const question = budgetQuestion(reason);
    pending.question = question;
    pending.budgetStop = true;
    pending.anyToolCalls = false;
    pending.newMessages.push({ role: "assistant", content: question.text });
    this.commitPhaseMessages(session, pending);
    return this.finishLlmPhase(session, pending);
  }

  private async stopIncompleteTurn(session: SessionState, pending: PendingTurn, message: string): Promise<"done"> {
    pending.failureReason = message;
    this.logError("agent-incomplete", `incomplete-task: ${message}`);
    await this.emitter(pending)({ type: "error", data: message });
    session.messages.push({ role: "assistant", content: message, turnId: pending.turnId });
    capMessages(session);
    await this.save();
    await this.syncToD1();
    return "done";
  }

  private async completeTurn(pending: PendingTurn): Promise<void> {
    await this.finishTask(pending);
    if (pending.question && !pending.failureReason) await this.sendPush("Your task needs an answer");
    await this.emitter(pending)({ type: "done", data: "" });
    await this.flushEvents();
    await this.clearPendingTurn(pending.turnId);
    await this.save();
    await this.syncToD1();
    await this.afterTurn(pending);
  }

  /** End a turn with an error that is durable in session.errors and D1. */
  private async failTurn(pending: PendingTurn, message: string, source: string, stalled: boolean): Promise<void> {
    if (stalled) this.abandonedTurns.add(pending.turnId);
    const safe = scrubber(pending.aiConfig)(message);
    pending.failureReason = safe;
    const session = await this.load();
    this.logError(source, safe);
    await this.emitter(pending, true)({ type: "error", data: safe });
    // A turn that failed before its first save gets the error
    // appended to the saved user message. A stall always gets one, so the chat
    // shows why the build stopped instead of just going quiet.
    if (stalled || !pending.turnSaved) {
      if (pending.phase === "main" && !pending.turnSaved) this.commitPhaseMessages(session, pending);
      session.messages.push({ role: "assistant", content: `Error: ${safe}`, turnId: pending.turnId });
      capMessages(session);
    }
    await this.finishTask(pending, stalled);
    await this.flushEvents();
    await this.clearPendingTurn(pending.turnId);
    await this.save();
    await this.syncToD1();
    await this.afterTurn(pending);
  }

  private async clearPendingTurn(turnId: string): Promise<void> {
    const current = await this.state.storage.get<PendingTurn>("pendingTurn");
    if (current?.turnId === turnId) {
      const log = await this.loadTurnLog(turnId);
      if (log) await this.putTurnLog({ ...log, startedAt: log.startedAt ?? current.startedAt, completedAt: Date.now() });
      await this.state.storage.delete("pendingTurn");
    }
  }

  // ── Orchestrator and backlog (#1044) ──

  private async readBacklog(tasks?: PromptTask[]): Promise<BacklogState> {
    const stored = await this.state.storage.get<BacklogState>(BACKLOG_KEY);
    if (stored) return { ...emptyBacklog(true), ...stored };
    // A session from before the orchestrator needs no approval of a backlog.
    const session = await this.load();
    return emptyBacklog(!!session.appId || (tasks ?? (await this.readTasks())).length > 0);
  }

  private async writeBacklog(backlog: BacklogState): Promise<void> {
    await this.state.storage.put(BACKLOG_KEY, backlog);
  }

  private async readOrchMessages(): Promise<OrchestratorMessage[]> {
    return (await this.state.storage.get<OrchestratorMessage[]>(ORCH_MESSAGES_KEY)) ?? [];
  }

  private async pushOrchMessage(role: OrchestratorMessage["role"], content: string): Promise<void> {
    const messages = [...(await this.readOrchMessages()), { role, content: content.slice(0, 3000), at: Date.now() }];
    await this.state.storage.put(ORCH_MESSAGES_KEY, messages.slice(-MAX_ORCHESTRATOR_MESSAGES));
  }

  private async orchestratorView(): Promise<OrchestratorView> {
    const tasks = await this.readTasks();
    const backlog = await this.readBacklog(tasks);
    const settings = await this.state.storage.get<{ provider: string; model: string }>(ORCH_SETTINGS_KEY);
    const budget = await this.readBudget();
    return {
      items: backlog.items,
      awaitingApproval: backlog.awaitingApproval,
      messages: await this.readOrchMessages(),
      model: settings?.model ?? null,
      provider: settings?.provider ?? null,
      active: !!(await this.state.storage.get("pendingTurn")),
      paused: backlog.paused,
      waiting: tasks.filter((task) => task.status === "needs_input").map((task) => task.id),
      budget: budgetView(budget, await this.projectUse(budget), tasks),
    };
  }

  /** The planner's model: the user's choice for this provider, else a cheaper model of the selected provider. */
  private async orchestratorModel(aiConfig: AIConfig): Promise<string> {
    const settings = await this.state.storage.get<{ provider: string; model: string }>(ORCH_SETTINGS_KEY);
    return settings?.model && settings.provider === aiConfig.provider
      ? settings.model
      : orchestratorDefaultModel(aiConfig.provider, aiConfig.model);
  }

  /** The reason a request's aiConfig cannot run a task, or null. */
  private aiConfigError(aiConfig: AIConfig | undefined): string | null {
    if (!aiConfig?.provider || !aiConfig.model) return "aiConfig.provider and aiConfig.model are required";
    if (!aiConfig.apiKey) return "No API key found. Add one in Profile → AI Providers, or configure it in the platform key vault.";
    if (!["anthropic", "openai", "google", "github", "openrouter"].includes(aiConfig.provider)) return "Invalid provider.";
    return null;
  }

  /** Start the first upcoming task if nothing runs and nothing holds the backlog. Returns the task started. */
  private async scheduleNext(creds: RunCreds | null): Promise<BacklogItem | null> {
    if (!creds || (await this.state.storage.get("pendingTurn"))) return null;
    const tasks = await this.readTasks();
    const backlog = await this.readBacklog(tasks);
    if (startBlock(backlog, tasks)) return null;
    const [item, ...rest] = backlog.items;
    if (!item) return null;
    if (await this.projectBudgetHolds(backlog)) return null;
    await this.writeBacklog({
      ...backlog,
      items: rest,
      proceed: backlog.proceed.filter((id) => tasks.some((task) => task.id === id && task.status === "needs_input")),
    });
    const started = await this.beginTurn(creds, { turnId: item.id, message: item.prompt, resume: false, item, chained: true });
    // Held for the user's answer, the task waits as a task. Held for any other reason, it goes back to the front of the backlog.
    if ("held" in started && !(await this.state.storage.get(repoHoldKey(item.id)))) {
      const current = await this.readBacklog();
      await this.writeBacklog({ ...current, items: [item, ...current.items] });
      return null;
    }
    return item;
  }

  /** The project cap holds the backlog. Says so once in the orchestrator chat; raising the cap lifts it. */
  private async projectBudgetHolds(backlog: BacklogState): Promise<boolean> {
    const budget = await this.readBudget();
    const reason = projectOverBudget(budget.settings, await this.projectUse(budget));
    if (!reason) {
      if (budget.reported) await this.writeBudget({ ...budget, reported: false });
      return false;
    }
    if (!budget.reported) {
      await this.writeBudget({ ...budget, reported: true });
      const count = backlog.items.length;
      await this.pushOrchMessage(
        "assistant",
        `I paused the backlog: ${reason}. ${count === 1 ? "One task is" : `${count} tasks are`} waiting. Raise the budget in the conversation menu (the three dots) and they start again.`,
      );
    }
    return true;
  }

  /** What follows a turn: a failed task or deploy gets a fix (or a question), then the next task starts. */
  private async afterTurn(pending: PendingTurn): Promise<void> {
    const creds: RunCreds = { aiConfig: pending.aiConfig, authHeader: pending.authHeader };
    try {
      const task = await this.state.storage.get<PromptTask>(taskKey(pending.turnId));
      if (task && task.status !== "needs_input") {
        const failed = task.status === "failed" || task.status === "interrupted";
        if (pending.repoMoved) {
          // The publish syncs the draft from the repo first, so a second try pushes against the repo's current head.
          const refused = await this.startPublish(creds, {});
          if (!refused) return;
          await this.pushOrchMessage("assistant", `The repo changed while I was publishing, and I could not publish again: ${refused}.`);
        } else if (pending.deployError) await this.handleFailure({ task, kind: "deploy", text: pending.deployError });
        else if (failed) await this.handleFailure({ task, kind: "task", text: task.reason ?? "The task stopped without a result." });
        else if (task.status === "completed" && (await this.afterFinished(task, creds))) return;
      }
      await this.scheduleNext(creds);
    } catch (err) {
      this.logError("orchestrator", scrubber(pending.aiConfig)(String(err)));
      await this.save();
    }
  }

  /** A task finished well. Track unpublished changes and publish when its group is done. Returns true when a publish started. */
  private async afterFinished(task: PromptTask, creds: RunCreds): Promise<boolean> {
    const tasks = await this.readTasks();
    let backlog = await this.readBacklog(tasks);
    const dirty = task.origin === "publish" ? false : backlog.dirty || task.changedFiles.length > 0;
    // A publish that went through ends the failure: the next one starts counting from zero (#1049).
    if (task.origin === "publish") backlog = resetFailures(backlog, PUBLISH_ROOT);
    if (dirty !== backlog.dirty || task.origin === "publish") {
      backlog = { ...backlog, dirty };
      await this.writeBacklog(backlog);
    }
    if (!shouldPublish(backlog, task, tasks)) return false;
    const refused = await this.startPublish(creds, {});
    if (refused) await this.pushOrchMessage("assistant", `The work is done but I could not publish it: ${refused}`);
    return !refused;
  }

  /** Publish the draft as the orchestrator's own task. Returns why it could not start, or null. */
  private async startPublish(creds: RunCreds, request: PublishRequest2): Promise<string | null> {
    if (await this.state.storage.get("pendingTurn")) return "a task is running; the draft is published when the work is done";
    if (!this.deployEnv()) return "the deploy environment is not available";
    const session = await this.load();
    // A delta computed against a stale baseline would replace what was pushed to the repo since (#1048).
    if (session.appId) {
      const blocked = await this.repoGatePublish(creds, session, request);
      if (blocked) return blocked;
    }
    const tasks = await this.readTasks();
    const now = Date.now();
    let call: ToolCall;
    if (session.appId) {
      call = {
        id: crypto.randomUUID(),
        name: "push_update",
        input: { id: session.appId, message: publishMessage(tasks, request.message) },
      };
    } else {
      const listing = await this.firstListing(creds, session, tasks, request.listing);
      call = { id: crypto.randomUUID(), name: "deploy", input: { ...listing } };
    }
    // The repo gate and the listing's model call let other requests in: a task may have started meanwhile.
    if (await this.state.storage.get("pendingTurn")) return "a task started meanwhile; the draft is published when the work is done";
    if (request.byUser) {
      await this.writeBacklog(resetFailures(await this.readBacklog(tasks), PUBLISH_ROOT));
      // A publish that waits for an answer is replaced by this one.
      for (const waiting of tasks) if (await this.asksAboutPublish(waiting)) await this.closeWaiting(waiting, "Published again.");
    }
    const item = makeItem({ title: "Publish the draft", prompt: "Publish the draft" }, "publish", now, { fixOf: PUBLISH_ROOT });
    await this.beginTurn(creds, { turnId: item.id, message: item.prompt, resume: false, item, chained: true, publish: call });
    return null;
  }

  // ── The draft against the repo (#1048) ──

  /** Bring the draft up to date with the repo's head. Null for a session with no app yet. */
  private async syncRepo(session: SessionState, policy?: ConflictPolicy): Promise<RepoSyncResult | null> {
    if (!session.appId) return null;
    const result = await syncFromRepo({
      repo: `${this.config.org}/${session.appId}`,
      recorded: session.repoHead,
      files: session.files,
      baseline: session.baselineFiles,
      agentName: this.config.agentName,
      token: this.env.GITHUB_TOKEN,
      policy,
    });
    if (result.status === "current" || result.status === "synced") {
      const moved = session.repoHead !== result.head;
      session.repoHead = result.head;
      if (result.status === "synced") {
        delete session.previewDiagnostics;
        this.trimFiles(session);
        this.logDeploy("synced", result.note.slice(0, 300));
      }
      if (moved || result.status === "synced") await this.save();
    } else if (result.status === "unknown") {
      this.logError("repo-sync", result.error);
    }
    return result;
  }

  /** Before a task starts: sync the draft, hold the task when the user must choose, or start it from the user's answer. */
  private async repoGate(
    creds: RunCreds,
    turn: { turnId: string; message: string; resume: boolean; item?: BacklogItem; chained?: boolean },
  ): Promise<{ turn: typeof turn; note?: string } | { held: string } | { pending: PendingTurn }> {
    const session = await this.load();
    if (!session.appId) return { turn };
    const hold = turn.resume ? await this.state.storage.get<RepoHold>(repoHoldKey(turn.turnId)) : undefined;
    let policy: ConflictPolicy | undefined;
    if (hold) {
      const choice = conflictChoice(turn.message);
      if (!choice) return { held: `Choose one of the options: "${KEEP_REPO}" or "${KEEP_MINE}".` };
      policy = choice;
    }
    const result = await this.syncRepo(session, policy);
    if (result?.status === "conflict")
      return { held: await this.holdForConflict(creds, result.conflicts, turn.turnId, this.turnHold(turn)) };
    if (result?.status === "unknown") {
      // A task can still run: publishing checks again and refuses a stale push.
      if (hold) return { held: `I could not check the repo (${result.error}). Answer again to retry.` };
      await this.pushOrchMessage(
        "assistant",
        `I could not check the app's repo for changes made outside the builder (${result.error}). Publishing will check again.`,
      );
      return { turn };
    }
    if (hold) await this.state.storage.delete(repoHoldKey(turn.turnId));
    const synced = result?.status === "synced" ? result : undefined;
    if (synced) await this.pushOrchMessage("assistant", `${synced.note} I told the agent.`);
    if (!hold) return { turn, note: synced?.note };
    if (hold.start.kind === "turn") {
      const { message, resume, item, chained } = hold.start;
      return { turn: { turnId: turn.turnId, message, resume, item, chained }, note: synced?.note };
    }
    // The held task was a publish: it is settled and a new publish starts from the synced draft.
    const task = await this.state.storage.get<PromptTask>(taskKey(turn.turnId));
    if (task) {
      const { question: _q, options: _o, ...rest } = task;
      await this.storeTask({
        ...rest,
        status: "completed",
        completedAt: Date.now(),
        result: "The repo's changes were brought into the draft; publishing again.",
      });
    }
    const refused = await this.startPublish(creds, hold.start.request);
    if (refused) return { held: `Could not publish: ${refused}.` };
    const started = await this.state.storage.get<PendingTurn>("pendingTurn");
    return started ? { pending: started } : { held: "The publish did not start." };
  }

  private turnHold(turn: { message: string; resume: boolean; item?: BacklogItem; chained?: boolean }): RepoHold["start"] {
    return { kind: "turn", message: turn.message, resume: turn.resume, item: turn.item, chained: turn.chained };
  }

  /** Before a push: sync the draft. Returns why the publish may not start, or null. */
  private async repoGatePublish(creds: RunCreds, session: SessionState, request: PublishRequest2): Promise<string | null> {
    const result = await this.syncRepo(session);
    if (result?.status === "conflict") {
      const taskId = crypto.randomUUID();
      await this.holdForConflict(creds, result.conflicts, taskId, { kind: "publish", request });
      return `the draft and the repo both changed ${pathList(result.conflicts)}; I asked which version to keep`;
    }
    if (result?.status === "unknown")
      return `I could not check the app's repo for changes made outside the builder (${result.error}), so nothing was pushed`;
    if (result?.status === "synced") await this.pushOrchMessage("assistant", result.note);
    return null;
  }

  /** The task waits for the user: keep the repo's version of the conflicting files, or overwrite them. Returns what the user is told. */
  private async holdForConflict(creds: RunCreds, conflicts: string[], taskId: string, start: RepoHold["start"]): Promise<string> {
    const question = taskText(
      `The app's repo changed outside the builder, and the draft has unpublished edits to the same ${conflicts.length === 1 ? "file" : "files"}: ${pathList(conflicts)}. Publishing now would overwrite the repo's version. Which one should win?`,
      1000,
    );
    await this.state.storage.put(repoHoldKey(taskId), { taskId, conflicts, start } satisfies RepoHold);
    const now = Date.now();
    const existing = await this.state.storage.get<PromptTask>(taskKey(taskId));
    const base =
      existing ??
      (start.kind === "turn"
        ? freshTask(taskId, taskText(scrubber(creds.aiConfig)(start.message)), now, start.item)
        : freshTask(
            taskId,
            "Publish the draft",
            now,
            makeItem({ title: "Publish the draft", prompt: "Publish the draft" }, "publish", now, { fixOf: PUBLISH_ROOT }),
          ));
    // Changed files make the waiting task hold the backlog, so no later task works on the stale draft.
    await this.storeTask({
      ...taskChanges(base, {}, new Map(conflicts.map((path) => [path, ""]))),
      status: "needs_input",
      question,
      options: [KEEP_REPO, KEEP_MINE],
      completedAt: now,
    });
    await this.pushOrchMessage("assistant", `${question} Answer on the waiting task.`);
    await this.sendPush("Your task needs an answer");
    return question;
  }

  /** A publish that waits for Try again / Stop after its fixes failed (not one held on a repo conflict, #1048). */
  private async asksAboutPublish(task: PromptTask): Promise<boolean> {
    return task.status === "needs_input" && task.origin === "publish" && !(await this.state.storage.get(repoHoldKey(task.id)));
  }

  /** A waiting task the user no longer needs to answer. */
  private async closeWaiting(task: PromptTask, reason: string): Promise<void> {
    const { question: _q, options: _o, ...rest } = task;
    await this.storeTask({ ...rest, status: "interrupted", reason, completedAt: Date.now() });
    await this.state.storage.delete(repoHoldKey(task.id));
  }

  /** The user's answer to a publish that kept failing: Stop leaves it, anything else publishes once more with the count at zero. */
  private async answerPublish(creds: RunCreds, task: PromptTask, answer: string): Promise<string | null> {
    if (stopsPublish(answer)) {
      await this.writeBacklog(resetFailures(await this.readBacklog(), PUBLISH_ROOT));
      await this.closeWaiting(task, "Stopped by the user.");
      await this.pushOrchMessage("assistant", "I left the publish as it is. Press Publish draft when you want to try again.");
      return null;
    }
    return this.startPublish(creds, { byUser: true });
  }

  /** Resume a waiting task with the user's answer, its failures counting from zero. Returns why it could not start, or null. */
  private async resumeWaiting(creds: RunCreds, task: PromptTask, answer: string): Promise<string | null> {
    await this.writeBacklog(resetFailures(await this.readBacklog(), task.fixOf ?? task.id));
    const started = await this.beginTurn(creds, { turnId: task.id, message: answer, resume: true });
    return "held" in started ? started.held : null;
  }

  /** The store listing of a first publish: the planner's proposal from the project's tasks, cleaned, with the project's own words as fallback. */
  private async firstListing(
    creds: RunCreds,
    session: SessionState,
    tasks: PromptTask[],
    given?: Record<string, unknown>,
  ): Promise<Listing> {
    let proposed = given ?? {};
    if (!proposed.name) {
      const summary = tasks
        .filter((task) => task.status === "completed")
        .slice(0, 12)
        .map((task) => `- ${taskText(task.title ?? task.prompt, 300)}`)
        .join("\n");
      const system = `Choose the store listing for the app below by calling publish once, with id, name, category, icon, iconBg and description. Categories: ${this.config.categories}. Reply with no other text.\n\nThe app was built by these tasks:\n${summary || "- (none yet)"}`;
      const models = [...new Set([await this.orchestratorModel(creds.aiConfig), creds.aiConfig.model])];
      for (const model of models) {
        const reply = await runOrchestratorModel(
          { ...creds.aiConfig, model },
          system,
          [{ role: "user", content: "Choose the listing." }],
          ORCHESTRATOR_TOOLS.filter((tool) => tool.name === "publish"),
          this.env,
        );
        addUsage(session.tokenUsage, reply.usage);
        if (!reply.error) {
          proposed = reply.calls.find((call) => call.name === "publish")?.input ?? {};
          break;
        }
      }
      await this.save();
    }
    const first = tasks[0];
    return listingFrom(proposed, {
      name: session.appName ?? (first ? taskText(first.title ?? first.prompt, 60) : ""),
      description: first?.prompt ?? "",
      categories: this.config.categories.split(",").map((category) => category.trim().toLowerCase()),
      connected: session.preset === "connected",
    });
  }

  private async handleFailure(report: FailureReport): Promise<void> {
    const tasks = await this.readTasks();
    const { backlog, decision } = planFailure(await this.readBacklog(tasks), report, tasks, Date.now());
    await this.writeBacklog(backlog);
    // A publish that keeps failing waits for the user too (Try again / Stop): its answer goes to /orchestrator/answer, not to a model.
    if (decision.action === "ask") {
      // The publish's own failures count under PUBLISH_ROOT, but its fix tasks fail too: the question sits on the publish, never on a fix (#1058).
      const root =
        decision.rootId === PUBLISH_ROOT
          ? ([...tasks].reverse().find((task) => task.origin === "publish") ?? report.task)
          : (tasks.find((task) => task.id === decision.rootId) ?? report.task);
      await this.storeTask({
        ...root,
        status: "needs_input",
        question: taskText(decision.question, 1000),
        options: decision.options,
        completedAt: root.completedAt ?? Date.now(),
      });
      await this.sendPush("Your task needs an answer");
    }
    await this.pushOrchMessage(
      "assistant",
      decision.action === "ask" && decision.rootId === PUBLISH_ROOT
        ? `The publish still fails after ${MAX_FIX_ATTEMPTS} automatic fixes, so I stopped. Answer "Try again" to publish once more or "Stop" to leave it. Nothing else publishes until you do.`
        : decision.message,
    );
  }

  private async handleOrchestratorMessage(request: Request): Promise<Response> {
    const reply = (body: unknown, status = 200) => json(body, status, request, this.config.domain);
    const body = await request.json<{ message?: string; aiConfig?: AIConfig }>().catch(() => null);
    const message = typeof body?.message === "string" ? body.message.trim().slice(0, 6000) : "";
    if (!body || !message) return reply({ error: "message is required" }, 400);
    const invalid = this.aiConfigError(body.aiConfig);
    if (invalid) return reply({ error: invalid }, 400);
    const aiConfig = body.aiConfig as AIConfig;
    const creds: RunCreds = { aiConfig, authHeader: request.headers.get("Authorization") || undefined };
    const session = await this.load();
    await this.pushOrchMessage("user", message);

    // The model call can take seconds: the project's state is read again afterwards.
    const tasks = await this.readTasks();
    const before = await this.readBacklog(tasks);
    const system = `${orchestratorSystemPrompt()}\n\n${orchestratorContext({
      appId: session.appId,
      deploy: session.deployStatus
        ? session.deployStatus.phase === "error"
          ? `error: ${session.deployStatus.error.slice(0, 160)}`
          : session.deployStatus.phase
        : null,
      tasks,
      backlog: before,
      firstBacklog: needsApproval(before, { appId: session.appId, taskCount: tasks.length }),
      budget: budgetView(await this.readBudget(), await this.projectUse(), tasks),
    })}`;
    const chat = alternating((await this.readOrchMessages()).slice(-12)).map(
      (row) => ({ role: row.role, content: row.content }) as Message,
    );
    // The planner's model first; the task model once if that one is refused (an account may not have the cheaper one).
    const models = [...new Set([await this.orchestratorModel(aiConfig), aiConfig.model])];
    let result: Awaited<ReturnType<typeof runOrchestratorModel>> | null = null;
    for (const model of models) {
      result = await runOrchestratorModel({ ...aiConfig, model }, system, chat, ORCHESTRATOR_TOOLS, this.env);
      addUsage(session.tokenUsage, result.usage);
      if (!result.error) break;
      this.logError("orchestrator", scrubber(aiConfig)(result.error));
    }

    const now = Date.now();
    const current = await this.readTasks();
    let backlog = await this.readBacklog(current);
    const approval = needsApproval(backlog, { appId: session.appId, taskCount: current.length });
    let text: string;
    let applied: ReturnType<typeof applyOrchestratorCalls> | null = null;
    if (!result || result.error) {
      // The planner is unavailable: the message still becomes a task rather than being lost.
      const added = addItems(backlog, [{ prompt: message }], "user", now);
      backlog = { ...added.backlog, awaitingApproval: backlog.awaitingApproval || (approval && added.added.length > 0) };
      text = "I could not plan this with the model, so I added your message as a single task.";
    } else {
      applied = applyOrchestratorCalls({ backlog, tasks: current, needsApproval: approval, now }, result.calls);
      backlog = applied.backlog;
      const said =
        result.text.trim() || applied.done.join(" ") || (result.calls.length ? "" : "I did not catch that. Could you say it another way?");
      text = [said, ...applied.refused].filter(Boolean).join("\n");
    }
    await this.writeBacklog(backlog);
    const notes = applied ? await this.runEffects(applied.effects, creds) : [];
    await this.pushOrchMessage("assistant", [text, ...notes].filter(Boolean).join("\n") || "Done.");
    await this.save();
    await this.scheduleNext(creds);
    return reply(await this.orchestratorView());
  }

  /** What the model's calls ask of the session itself. Returns notes for the user when one could not be done. */
  private async runEffects(
    effects: { answers: Array<{ taskId: string; text: string }>; cancelWaiting: string[]; publish: PublishRequest | null },
    creds: RunCreds,
  ): Promise<string[]> {
    const notes: string[] = [];
    if (effects.publish) {
      const refused = await this.startPublish(creds, { message: effects.publish.message, listing: effects.publish.listing, byUser: true });
      if (refused) notes.push(`I could not publish: ${refused}.`);
    }
    for (const id of effects.cancelWaiting) {
      const task = await this.state.storage.get<PromptTask>(taskKey(id));
      if (task?.status === "needs_input") await this.closeWaiting(task, "Given up by the user.");
    }
    const answer = effects.answers[0];
    if (answer) {
      if (await this.state.storage.get("pendingTurn"))
        notes.push("A task is running, so your answer was not passed on yet. Tell me again when it has finished.");
      else {
        const waiting = await this.state.storage.get<PromptTask>(taskKey(answer.taskId));
        if (waiting && (await this.asksAboutPublish(waiting))) {
          const refused = await this.answerPublish(creds, waiting, answer.text);
          if (refused) notes.push(`I could not publish: ${refused}.`);
        } else if (waiting?.status === "needs_input") {
          const held = await this.resumeWaiting(creds, waiting, answer.text);
          if (held) notes.push(held);
        }
      }
    }
    return notes;
  }

  /** The console's backlog controls: approve, add, reorder, edit, remove. */
  private async handleBacklogEdit(request: Request, action: "approve" | "add" | "reorder" | "update" | "remove"): Promise<Response> {
    const reply = (body: unknown, status = 200) => json(body, status, request, this.config.domain);
    const body = await request
      .json<{ aiConfig?: AIConfig; prompt?: string; title?: string; order?: unknown; id?: unknown }>()
      .catch(() => null);
    if (!body || typeof body !== "object") return reply({ error: "invalid JSON body" }, 400);
    let creds: RunCreds | null = null;
    if (action === "approve" || action === "add") {
      const invalid = this.aiConfigError(body.aiConfig);
      if (invalid) return reply({ error: invalid }, 400);
      creds = { aiConfig: body.aiConfig as AIConfig, authHeader: request.headers.get("Authorization") || undefined };
    }
    const tasks = await this.readTasks();
    let backlog = await this.readBacklog(tasks);
    const id = typeof body.id === "string" ? body.id : "";
    switch (action) {
      case "approve":
        backlog = { ...backlog, awaitingApproval: false, approved: true };
        break;
      case "add": {
        const prompt = typeof body.prompt === "string" ? body.prompt : "";
        if (!prompt.trim()) return reply({ error: "prompt is required" }, 400);
        const added = addItems(backlog, [{ title: typeof body.title === "string" ? body.title : undefined, prompt }], "user", Date.now());
        if (!added.added.length) return reply({ error: "The backlog is full." }, 409);
        backlog = added.backlog;
        break;
      }
      case "reorder": {
        const order = Array.isArray(body.order) ? body.order.filter((row): row is string => typeof row === "string") : [];
        backlog = { ...backlog, items: reorderBacklog(backlog.items, order, new Set(tasks.map((task) => task.id)), false).items };
        break;
      }
      case "update": {
        const next = updateItem(backlog, id, { title: body.title, prompt: body.prompt });
        if (!next) return reply({ error: "No upcoming task with that id." }, 404);
        backlog = next;
        break;
      }
      case "remove": {
        const next = removeItem(backlog, id);
        if (!next) return reply({ error: "No upcoming task with that id." }, 404);
        backlog = next;
        break;
      }
    }
    await this.writeBacklog(backlog);
    if (action === "approve") await this.pushOrchMessage("assistant", "Approved. The tasks run one at a time, in this order.");
    await this.scheduleNext(creds);
    return reply(await this.orchestratorView());
  }

  /** The console's Publish draft button and Remote AI publish_draft: the same path as the orchestrator's own publish. */
  private async handlePublish(request: Request): Promise<Response> {
    const body = await request.json<{ aiConfig?: AIConfig }>().catch(() => null);
    const invalid = this.aiConfigError(body?.aiConfig);
    if (invalid) return json({ error: invalid }, 400, request, this.config.domain);
    const creds: RunCreds = { aiConfig: body?.aiConfig as AIConfig, authHeader: request.headers.get("Authorization") || undefined };
    const refused = await this.startPublish(creds, { byUser: true });
    if (refused) return json({ error: `Could not publish: ${refused}.` }, 409, request, this.config.domain);
    return json(await this.orchestratorView(), 200, request, this.config.domain);
  }

  /** Pause or resume the backlog (#1049). A running task finishes; nothing starts or publishes while paused. */
  private async handlePause(request: Request, paused: boolean): Promise<Response> {
    const body = await request.json<{ aiConfig?: AIConfig }>().catch(() => null);
    const tasks = await this.readTasks();
    const backlog = await this.readBacklog(tasks);
    if (backlog.paused !== paused) {
      await this.writeBacklog({ ...backlog, paused });
      await this.pushOrchMessage(
        "assistant",
        paused
          ? "Paused. The task that is running finishes; nothing else starts or publishes until you resume."
          : "Resumed. The tasks run one at a time again.",
      );
    }
    if (!paused) {
      // Resuming needs the user's key, like any start.
      const creds = this.aiConfigError(body?.aiConfig)
        ? null
        : { aiConfig: body?.aiConfig as AIConfig, authHeader: request.headers.get("Authorization") || undefined };
      if (!(await this.scheduleNext(creds)) && creds) {
        // Work that finished while paused is published now.
        const now = await this.readTasks();
        const current = await this.readBacklog(now);
        if (current.dirty && !current.items.length && !current.awaitingApproval && !now.some((task) => task.status === "needs_input"))
          await this.startPublish(creds, {});
      }
    }
    return json(await this.orchestratorView(), 200, request, this.config.domain);
  }

  /** The console's answer to a publish that waits (Try again / Stop). */
  private async handleAnswerPublish(request: Request): Promise<Response> {
    const body = await request.json<{ taskId?: string; answer?: string; aiConfig?: AIConfig }>().catch(() => null);
    const task = typeof body?.taskId === "string" ? await this.state.storage.get<PromptTask>(taskKey(body.taskId)) : undefined;
    // The console sends every answer to a waiting publish here: one that kept failing, and one held on a repo conflict.
    if (task?.status !== "needs_input" || task.origin !== "publish")
      return json({ error: "That publish is not waiting for an answer." }, 400, request, this.config.domain);
    return this.answerPublishTask(request, task, { message: body?.answer, aiConfig: body?.aiConfig });
  }

  private async answerPublishTask(request: Request, task: PromptTask, body: { message?: string; aiConfig?: AIConfig }): Promise<Response> {
    const invalid = this.aiConfigError(body.aiConfig);
    if (invalid) return json({ error: invalid }, 400, request, this.config.domain);
    const creds: RunCreds = { aiConfig: body.aiConfig as AIConfig, authHeader: request.headers.get("Authorization") || undefined };
    const answer = typeof body.message === "string" ? body.message : "";
    const failed = await this.asksAboutPublish(task);
    if (!failed && (await this.state.storage.get("pendingTurn")))
      return json({ error: "A task is running; answer when it has finished." }, 409, request, this.config.domain);
    const refused = failed ? await this.answerPublish(creds, task, answer) : await this.resumeWaiting(creds, task, answer);
    if (refused) return json({ error: `Could not publish: ${refused}.` }, 409, request, this.config.domain);
    return json(await this.orchestratorView(), 200, request, this.config.domain);
  }

  private async handleOrchestratorSettings(request: Request): Promise<Response> {
    const body = await request.json<{ provider?: unknown; model?: unknown; budget?: unknown; aiConfig?: AIConfig }>().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "invalid JSON body" }, 400, request, this.config.domain);
    if (body.budget && typeof body.budget === "object") {
      // Caps the request leaves out stay as they are.
      const current = await this.readBudget();
      await this.writeBudget({ ...current, settings: readBudgetSettings({ ...current.settings, ...body.budget }), reported: false });
      // A raised cap lets a held backlog start again.
      const creds = this.aiConfigError(body.aiConfig)
        ? null
        : { aiConfig: body.aiConfig as AIConfig, authHeader: request.headers.get("Authorization") || undefined };
      await this.scheduleNext(creds);
      return json(await this.orchestratorView(), 200, request, this.config.domain);
    }
    if (typeof body.provider === "string" && typeof body.model === "string" && body.model.trim() && body.model.length <= 100)
      await this.state.storage.put(ORCH_SETTINGS_KEY, { provider: body.provider.slice(0, 40), model: body.model.trim() });
    else await this.state.storage.delete(ORCH_SETTINGS_KEY);
    return json(await this.orchestratorView(), 200, request, this.config.domain);
  }

  /** GET /status — current session state */
  private async handleStatus(request: Request): Promise<Response> {
    const session = await this.load();
    const pending = await this.state.storage.get<PendingTurn>("pendingTurn");
    const turnActive = !!pending;
    const diagnostics = await this.diagnosticSnapshot(session, pending);
    return json(
      {
        diagnostics,
        messageCount: session.messages.length,
        fileCount: Object.keys(session.files).length,
        tokenUsage: session.tokenUsage,
        deployStatus: session.deployStatus,
        appId: session.appId,
        archetype: session.archetype ?? "generic",
        appUrl: session.deployStatus?.phase === "live" ? session.deployStatus.appUrl : null,
        devStatus: this.computeDevStatus(session, turnActive),
      },
      200,
      request,
      this.config.domain,
    );
  }

  private async diagnosticSnapshot(session: SessionState, pending: PendingTurn | undefined) {
    const revision = await workspaceRevision(previewFiles(session.files));
    const log = await this.loadTurnLog();
    const budget = pending?.phase.endsWith("infra") ? INFRA_STALL_THRESHOLD_MS : STALL_THRESHOLD_MS;
    const tasks = await this.readTasks();
    return sessionDiagnostics(session, pending, log, revision, Date.now(), budget, tasks, await this.readBacklog(tasks));
  }

  /** Read stored state only. Do not call activePendingTurn(): that method may
   * fail and clear an old turn while a diagnostic read must preserve evidence. */
  private async handleDiagnostics(request: Request): Promise<Response> {
    const session = await this.load();
    const pending = await this.state.storage.get<PendingTurn>("pendingTurn");
    const response = json(await this.diagnosticSnapshot(session, pending), 200, request, this.config.domain);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  /**
   * Coarse "what is the agent doing right now" for the My Apps list.
   *   working   — a chat turn is actively streaming in this DO (pulsing)
   *   deploying — provisioning/building/pushing
   *   error     — last deploy failed (red)
   *   idle      — finished / never started / disconnected (blank)
   * `working` reflects an active turn (in memory, or a persisted alarm-loop
   * turn), which stays true while the turn runs server-side even after the
   * client disconnects — so the list shows the agent is still building after
   * you've switched apps.
   */
  private computeDevStatus(session: SessionState, turnActive: boolean): { state: string; detail: string } {
    const phase = session.deployStatus?.phase;
    const deploying = !!phase && !["live", "error"].includes(phase);
    if (turnActive) return { state: "working", detail: "Building…" };
    if (deploying) return { state: "deploying", detail: `Deploying — ${phase}` };
    if (phase === "error") {
      return { state: "error", detail: (session.deployStatus?.error || "Build failed").slice(0, 80) };
    }
    if (phase === "live") return { state: "idle", detail: "Live" };
    return { state: "idle", detail: session.messages.length > 1 ? "Idle" : "Empty" };
  }

  /** GET /files — list files with sizes */
  private async handleListFiles(request: Request): Promise<Response> {
    const session = await this.load();
    const files = Object.entries(session.files).map(([path, content]) => ({
      path,
      size: content.length,
    }));
    return json({ files }, 200, request, this.config.domain);
  }

  /** Source is owner-authenticated; only the parent builder fetches it, never the preview origin. */
  private async handleWorkspace(request: Request): Promise<Response> {
    this.workspaceSeenAt = Date.now();
    const active = !!(await this.activePendingTurn());
    const session = await this.load();
    const files = previewFiles(session.files);
    const revision = await workspaceRevision(files);
    const response = json({ files, revision, active, appId: session.appId, appName: session.appName }, 200, request, this.config.domain);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  /**
   * The TypeScript errors the open builder page found in the current source, or
   * null when none are known. Deploy asks this (#1019). A page that is open and
   * has not reported yet is given a bounded time, once per revision; a closed
   * page, a typecheck that cannot run, or a timeout all answer null, so the
   * deploy goes ahead and CI's own typecheck is the check.
   */
  private async currentTypeErrors(session: SessionState): Promise<string[] | null> {
    const revision = await workspaceRevision(previewFiles(session.files));
    const known = () => {
      const found = session.previewDiagnostics;
      return found?.revision === revision ? found.typeErrors : undefined;
    };
    let errors = known();
    if (errors === undefined && this.typecheckWaitedFor !== revision) {
      this.typecheckWaitedFor = revision;
      const deadline = Date.now() + TYPECHECK_WAIT_MS;
      while (errors === undefined && Date.now() < deadline && Date.now() - this.workspaceSeenAt < PAGE_OPEN_MS) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        errors = known();
      }
    }
    return errors?.length ? errors : null;
  }

  private async handleWorkspaceErrors(request: Request): Promise<Response> {
    const reply = (body: unknown, status = 200) => {
      const response = json(body, status, request, this.config.domain);
      response.headers.set("Cache-Control", "no-store");
      return response;
    };
    // Stream with a cap rather than buffering an arbitrary client body.
    const reader = request.body?.getReader();
    if (!reader) return reply({ error: "Preview diagnostics required." }, 400);
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 16_384) {
        await reader.cancel();
        return reply({ error: "Preview diagnostics are too large." }, 413);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return reply({ error: "Invalid preview diagnostics." }, 400);
    }
    const diagnostics = parsePreviewDiagnostics(body);
    if (!diagnostics) return reply({ error: "Invalid preview diagnostics." }, 400);
    const session = await this.load();
    const source = session.files;
    if (diagnostics.revision !== (await workspaceRevision(previewFiles(source))) || session.files !== source) {
      return reply({ error: "The preview has changed; refresh before reporting errors." }, 409);
    }
    session.previewDiagnostics = diagnostics;
    await this.save();
    return reply({ ok: true });
  }

  private logError(source: string, message: string) {
    if (!this.session) return;
    this.session.errors.push({ timestamp: new Date().toISOString(), source, message: message.slice(0, 500) });
    // Keep last 50 errors
    if (this.session.errors.length > 50) this.session.errors = this.session.errors.slice(-50);
  }

  /** Append a deploy event to the persistent log. */
  private logDeploy(phase: string, detail: string) {
    if (!this.session) return;
    this.session.deployLog.push({ timestamp: new Date().toISOString(), phase, detail: detail.slice(0, 500) });
    // Cap at 200 entries (a single deploy is ~5-10 events; keeps history across deploys)
    if (this.session.deployLog.length > 200) this.session.deployLog = this.session.deployLog.slice(-200);
  }

  /** Write transcript + deploy_log + errors to D1 for durable admin/debug persistence beyond DO eviction. */
  private async syncToD1(): Promise<void> {
    if (!this.session?.sessionId) return;
    try {
      await this.env.DB.prepare(
        `UPDATE agent_sessions SET messages = ?, deploy_log = ?, errors = ?, deploy_state = ?, updated_at = ? WHERE session_id = ?`,
      )
        .bind(
          JSON.stringify(publicHistory(this.session.messages)),
          JSON.stringify(this.session.deployLog),
          JSON.stringify(this.session.errors),
          this.session.deployStatus ? JSON.stringify(this.session.deployStatus) : null,
          Date.now(),
          this.session.sessionId,
        )
        .run();
    } catch {
      // D1 sync is best-effort — DO storage is still authoritative while alive
    }
    await this.syncUsageToD1();
  }

  /**
   * Usage columns (#16), written separately from the transcript so a failure
   * here, e.g. the agent deploying before the backend's migration ran, never
   * costs the messages/errors sync above, and never reaches chat.
   */
  private async syncUsageToD1(): Promise<void> {
    const session = this.session;
    if (!session?.sessionId) return;
    try {
      await this.env.DB.prepare(
        `UPDATE agent_sessions SET input_tokens = ?, output_tokens = ?, ai_provider = ?, ai_model = ?, ai_source = ? WHERE session_id = ?`,
      )
        .bind(
          Math.max(0, Math.round(session.tokenUsage?.input ?? 0)),
          Math.max(0, Math.round(session.tokenUsage?.output ?? 0)),
          session.aiProvider ?? null,
          session.aiModel ?? null,
          session.aiSource ?? null,
          session.sessionId,
        )
        .run();
    } catch {
      /* best-effort */
    }
  }

  /** Remember what this turn uses and who pays for it (#16), before any
   *  validation, so a "No API key found" turn still shows what was tried. */
  private async recordAiSource(body: Partial<ChatBody>): Promise<void> {
    const session = await this.load();
    session.aiProvider = body.aiConfig?.provider ?? null;
    session.aiModel = body.aiConfig?.model ?? null;
    session.aiSource = body.aiSource && AI_SOURCES.includes(body.aiSource) ? body.aiSource : "none";
  }

  /** GET /errors — return server-side errors for debugging */
  private async handleErrors(request: Request): Promise<Response> {
    const session = await this.load();
    return json({ errors: session.errors }, 200, request, this.config.domain);
  }

  /** GET /history — return all conversation messages for restoring UI */
  private async handleHistory(request: Request): Promise<Response> {
    const session = await this.load();
    const history = publicHistory(session.messages);
    return json(
      {
        messages: history,
        tasks: await this.readTasks(),
        orchestrator: await this.orchestratorView(),
        appId: session.appId,
        appName: session.appName,
        deployStatus: session.deployStatus,
        deployLog: session.deployLog,
        errors: session.errors,
        tokenUsage: session.tokenUsage,
        archetype: session.archetype ?? "generic",
        fileCount: Object.keys(session.files).length,
      },
      200,
      request,
      this.config.domain,
    );
  }

  /** Apply or preview canonical first-party capabilities in the builder's virtual app. */
  private async handleCapabilities(request: Request): Promise<Response> {
    const reply = (body: unknown, status = 200) => json(body, status, request, this.config.domain);
    const body = await request.json<{ capabilities?: string[]; dryRun?: boolean; update?: boolean }>().catch(() => null);
    if (
      !Array.isArray(body?.capabilities) ||
      body.capabilities.length === 0 ||
      body.capabilities.length > 32 ||
      body.capabilities.some((id) => typeof id !== "string")
    )
      return reply({ error: "capabilities must be a non-empty array of capability IDs" }, 400);
    if (body.dryRun !== true && (await this.activePendingTurn()))
      return reply({ error: "Cannot apply capabilities while a build is in progress." }, 409);
    const session = await this.load();
    try {
      const result = await applyCapabilitiesToTemplate(
        session.files,
        body.capabilities,
        body.dryRun === true,
        body.update === true,
        canPrepareFreshCapabilityPackages(session),
      );
      if (body.dryRun !== true) {
        session.files = result.files;
        delete session.previewDiagnostics;
        await this.save();
      }
      return reply({ dryRun: body.dryRun === true, changes: result.changes, prerequisites: result.prerequisites });
    } catch (error) {
      return reply({ error: error instanceof Error ? error.message : "Capability planning failed" }, 400);
    }
  }

  /** POST /import — open an existing app in this session (#12). Body: { appId }.
   *  Only the app's owner (by apps.owner_login) or a platform admin may, and a
   *  session bound to another app can't be re-pointed. The repo's files become
   *  both the session's files and its baseline, so a later push_update sends
   *  only real edits instead of overwriting the app with a scaffold. */
  private async handleImport(request: Request): Promise<Response> {
    const reply = (body: unknown, status: number) => json(body, status, request, this.config.domain);
    const body = await request.json<{ appId?: string }>().catch(() => null);
    const appId = body?.appId;
    if (!appId || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(appId)) return reply({ error: "valid appId required" }, 400);

    const session = await this.load();
    if (session.appId && session.appId !== appId) return reply({ error: "session already linked to a different app" }, 409);
    // A running turn holds its own copy of the files and would write it back
    // over the import (#592).
    if (await this.activePendingTurn()) return reply({ error: "Cannot import while a build is in progress." }, 409);

    const isAdmin = session.ownerIsAdmin ?? false;
    if (!this.env.DB && !isAdmin) return reply({ error: "cannot verify app ownership right now" }, 503);
    const owner = this.env.DB ? await readAppOwner(this.env.DB, appId, this.config.store) : null;
    const access = editAccess(owner, { id: session.ownerId, login: session.ownerLogin }, isAdmin);
    if (access === "unknown_app") return reply({ error: `no ${this.config.noun} "${appId}"` }, 404);
    if (access === "not_owner") return reply({ error: `you do not own "${appId}"` }, 403);

    // The head first: files read after it can only be newer, which the next sync takes as no change.
    const head = await fetchRepoHead(`${this.config.org}/${appId}`, this.config.agentName, this.env.GITHUB_TOKEN);
    if (!head) return reply({ error: `Could not read repo ${this.config.org}/${appId}` }, 404);
    const imported = await fetchRepoFiles(`${this.config.org}/${appId}`, this.config.agentName, this.env.GITHUB_TOKEN);
    if (!imported.ok) return reply({ error: imported.error }, imported.status);

    const appUrl = `https://${appId}.${this.config.domain}`;
    session.files = imported.files;
    delete session.previewDiagnostics;
    session.baselineFiles = { ...imported.files };
    session.repoHead = head;
    session.freshTemplate = false;
    session.appId = appId;
    session.appName = owner?.display_name || appId;
    session.deployStatus = { phase: "live", appUrl };
    this.logDeploy("live", `Imported ${Object.keys(imported.files).length} files from ${this.config.org}/${appId}`);
    await this.save();

    return reply({ ok: true, appId, appUrl, appName: session.appName, fileCount: Object.keys(imported.files).length }, 200);
  }

  /** POST /reset — start over */
  private async handleReset(request: Request): Promise<Response> {
    const running = await this.state.storage.get<PendingTurn>("pendingTurn");
    if (running) this.abandonedTurns.add(running.turnId);
    const taskIds = (await this.state.storage.get<string[]>(TASK_IDS_KEY)) ?? [];
    // Every turn's event log (the latest and the one before it) and every repo hold goes with the project.
    const perTurn = [
      ...(await this.state.storage.list({ prefix: turnEventsKey("") })).keys(),
      ...(await this.state.storage.list({ prefix: repoHoldKey("") })).keys(),
    ];
    this.eventBuffer = null;
    await this.state.storage.delete([
      BACKLOG_KEY,
      BUDGET_KEY,
      ORCH_MESSAGES_KEY,
      OLDER_TURN_ID_KEY,
      TASK_IDS_KEY,
      ...taskIds.map(taskKey),
      "pendingTurn",
      "turnEvents",
      LATEST_TURN_ID_KEY,
      ...perTurn,
    ]);
    await this.state.storage.deleteAlarm();
    this.session = this.freshSession({
      ownerId: this.session?.ownerId ?? null,
      tokenHash: this.session?.tokenHash ?? null,
      tokenValidatedAt: this.session?.tokenValidatedAt ?? null,
      archetype: this.session?.archetype,
    });
    await this.save();
    return json({ ok: true }, 200, request, this.config.domain);
  }

  /** POST /delete — remove the whole project: this object's storage and the session row (#1055). Owner only (checked by
   *  the caller). Refused while a task runs, and for a project bound to a published app, which it never touches. */
  private async handleDelete(request: Request): Promise<Response> {
    const reply = (body: unknown, status: number) => json(body, status, request, this.config.domain);
    const session = await this.load();
    const sessionId = request.headers.get("X-Session-Id") ?? session.sessionId;
    const row = sessionId
      ? await this.env.DB.prepare("SELECT app_id, deployed FROM agent_sessions WHERE session_id = ? AND user_id = ?")
          .bind(sessionId, session.ownerId)
          .first<{ app_id: string | null; deployed: number }>()
          .catch(() => null)
      : null;
    if (session.appId || session.deployStatus?.phase === "live" || row?.app_id || row?.deployed)
      return reply({ error: "This project is bound to a published app. Deleting it would not remove the app, so it is kept." }, 409);
    // Checked last: reading the row let other requests in, and nothing from here to deleteAll yields (#1059).
    if (await this.activePendingTurn()) return reply({ error: "A task is running. Wait for it to finish, then delete the project." }, 409);
    await this.state.storage.deleteAll();
    await this.state.storage.deleteAlarm();
    this.session = null;
    this.persistedFiles.clear();
    this.persistedBaseline.clear();
    this.eventBuffer = null;
    if (sessionId)
      await this.env.DB.prepare("DELETE FROM agent_sessions WHERE session_id = ? AND user_id = ?").bind(sessionId, session.ownerId).run();
    return reply({ ok: true }, 200);
  }

  /** POST /push-subscribe — store push subscription for notifications */
  private async handlePushSubscribe(request: Request): Promise<Response> {
    const sub = await request.json<PushSubscription>();
    if (!sub.endpoint) {
      return json({ error: "endpoint required" }, 400, request, this.config.domain);
    }
    // Validate push endpoint is a known push service (prevents SSRF via push notifications)
    try {
      const host = new URL(sub.endpoint).hostname;
      const allowed =
        host.endsWith(".push.services.mozilla.com") ||
        host.endsWith(".google.com") ||
        host.endsWith(".googleapis.com") ||
        host.endsWith(".windows.com") ||
        host.endsWith(".push.apple.com") ||
        host.endsWith(".web.push.apple.com") ||
        host.endsWith(".notify.windows.com");
      if (!allowed) {
        return json({ error: "Invalid push endpoint domain" }, 400, request, this.config.domain);
      }
    } catch {
      return json({ error: "Invalid push endpoint URL" }, 400, request, this.config.domain);
    }
    await this.state.storage.put("pushSubscription", sub);
    return json({ ok: true }, 200, request, this.config.domain);
  }

  /** Send a push notification to the subscribed client */
  private async sendPush(_message: string): Promise<void> {
    if (!this.env.VAPID_PUBLIC_KEY || !this.env.VAPID_PRIVATE_KEY) return;
    const sub = await this.state.storage.get<PushSubscription>("pushSubscription");
    if (!sub) return;
    try {
      await sendWebPush(sub, this.env.VAPID_PUBLIC_KEY, this.env.VAPID_PRIVATE_KEY);
    } catch {
      // Push failed (subscription expired, etc.) — don't crash the session
    }
  }
}

async function hashToken(token: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

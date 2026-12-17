// Alarm-driven build loop (#41). AgentSession runs against a mock
// DurableObjectState whose storage structured-clones values (like real DO
// storage), so nothing survives between steps unless it was persisted. The
// model and infra tools are scripted; everything else is the real session code.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StepOutcome } from "./agent";
import { runAgentStep, STALL_NUDGE, STALL_VISIBLE_ERROR } from "./agent";
import { getConfig } from "./config";
import { computeFileDelta } from "./deploy";
import { fakeKv, savedSession } from "./fake-storage";
import { executeInfraTool } from "./infra-exec";
import { runOrchestratorModel } from "./orchestrator-model";
import type { Message } from "./providers/types";
import { SEARCH_PROGRESS_ERROR } from "./search-progress";
import { AgentSession, excessMessages, INFRA_STALL_THRESHOLD_MS, type PendingTurn, STALL_THRESHOLD_MS } from "./session";
import { executeTool } from "./tools";

vi.mock("./agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent")>();
  return { ...actual, runAgentStep: vi.fn() };
});
vi.mock("./infra-exec", () => ({ executeInfraTool: vi.fn() }));
vi.mock("./orchestrator-model", () => ({ runOrchestratorModel: vi.fn() }));

const stepMock = vi.mocked(runAgentStep);
const infraMock = vi.mocked(executeInfraTool);
const plannerMock = vi.mocked(runOrchestratorModel);

const API_KEY = "sk-test-secret-123456";

// ── Fakes ──

/** The backlog before a session has used it: tests of one turn do not want a failure to start a fix, so the backlog waits for approval unless `chain` is set (#1044). */
function fakeState({ chain = false }: { chain?: boolean } = {}) {
  const store = new Map<string, unknown>();
  if (!chain) store.set("backlog", { items: [], awaitingApproval: true, approved: false, attempts: {}, proceed: [] });
  let alarmAt: number | null = null;
  const kv = fakeKv(store);
  const storage = {
    ...kv,
    // The write lands a tick later, like real storage I/O, so an un-awaited
    // put is observably not there yet.
    put: async (k: string | Record<string, unknown>, v?: unknown) => {
      await new Promise((r) => setTimeout(r, 0));
      await kv.put(k, v);
    },
    setAlarm: async (t: number) => {
      alarmAt = t;
    },
    getAlarm: async () => alarmAt,
    deleteAlarm: async () => {
      alarmAt = null;
    },
  };
  return { state: { storage, waitUntil: () => {} } as unknown as DurableObjectState, store, alarmAt: () => alarmAt };
}

function fakeEnv() {
  const d1Writes: Array<{ messages: Message[]; errors: Array<{ source: string; message: string }> }> = [];
  const DB = {
    prepare: () => ({
      bind: (...args: unknown[]) => ({
        run: async () => {
          d1Writes.push({ messages: JSON.parse(args[0] as string), errors: JSON.parse(args[2] as string) });
          return {};
        },
      }),
    }),
  };
  const PLATFORM = { fetch: async () => new Response(JSON.stringify({ id: "u1", login: "alice", aud: "console" })) };
  return { env: { STORE: "apps", GITHUB_TOKEN: "gh", DB, PLATFORM } as any, d1Writes };
}

function chatRequest(message = "build me a timer") {
  return new Request("https://agent/chat", {
    method: "POST",
    headers: { Authorization: "Bearer tok", "X-Session-Id": "sess-1", "Content-Type": "application/json" },
    body: JSON.stringify({ message, aiConfig: { provider: "anthropic", model: "m", apiKey: API_KEY } }),
  });
}

/** Script runAgentStep: each entry may touch files / emit, then returns its outcome. */
function scriptSteps(
  ...steps: Array<StepOutcome | ((files: Map<string, string>, emit: (e: any) => Promise<void>) => Promise<StepOutcome>)>
) {
  stepMock.mockImplementation(async (_cfg, _prepared, files, _store, emit) => {
    const next = steps.shift();
    if (!next) throw new Error("runAgentStep called more times than scripted");
    return typeof next === "function" ? next(files, emit) : next;
  });
}

const assistant = (content: string, toolCalls?: Message["toolCalls"]): Message => ({ role: "assistant", content, toolCalls });

async function pendingOf(store: Map<string, unknown>) {
  return store.get("pendingTurn") as PendingTurn | undefined;
}

function capabilitiesRequest(dryRun: boolean) {
  return new Request("https://agent/capabilities", {
    method: "POST",
    headers: {
      Authorization: "Bearer tok",
      "X-Session-Id": "sess-1",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ capabilities: ["persistence", "backup"], dryRun }),
  });
}

function latestTurnLog(store: Map<string, unknown>) {
  const turnId = store.get("latestTurnId") as string | undefined;
  return turnId ? (store.get(`turnEvents:${turnId}`) as any) : undefined;
}

function parseSSE(body: string) {
  return body
    .trim()
    .split(/\n\n/)
    .filter(Boolean)
    .map((block) => {
      let id: string | undefined;
      let data = "";
      for (const rawLine of block.split("\n")) {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line.startsWith("id:")) id = line.slice(3).trim();
        if (line.startsWith("data:")) data = line.slice(5).trim();
      }
      return { id, data: JSON.parse(data) };
    });
}

/** Run alarms until the turn ends (or a safety cap). Returns alarms fired. */
async function drain(session: AgentSession, store: Map<string, unknown>, cap = 50) {
  let n = 0;
  while (store.has("pendingTurn") && n < cap) {
    await session.alarm();
    n++;
  }
  return n;
}

beforeEach(() => {
  stepMock.mockReset();
  infraMock.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("owner browser workspace", () => {
  const headers = { Authorization: "Bearer tok", "X-Session-Id": "sess-1" };
  it("restores source without publishing and refuses other accounts", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const first = await session.fetch(new Request("https://agent/workspace", { headers }));
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const snapshot = (await first.json()) as any;
    expect(snapshot.files["web/src/App.tsx"]).toContain("Shell");
    expect(snapshot.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot.appId).toBeNull();
    expect(infraMock).not.toHaveBeenCalled();
    const saved = savedSession(store) as any;
    saved.files["web/src/App.tsx"] = "// saved draft";
    saved.files["web/.env.local"] = "TOKEN=secret";
    store.set("session", saved);
    const restored = await new AgentSession(state, env).fetch(new Request("https://agent/workspace", { headers }));
    const draft = (await restored.json()) as any;
    expect(draft.files["web/src/App.tsx"]).toBe("// saved draft");
    expect(draft.files["web/.env.local"]).toBeUndefined();
    expect(draft.revision).not.toBe(snapshot.revision);
    const other = { ...env, PLATFORM: { fetch: async () => Response.json({ id: "u2", aud: "console" }) } };
    const denied = await new AgentSession(state, other).fetch(
      new Request("https://agent/workspace", { headers: { Authorization: "Bearer another-token" } }),
    );
    expect(denied.status).toBe(403);
    const anonymous = await session.fetch(new Request("https://agent/workspace"));
    expect(anonymous.status).toBe(401);
  });

  it("accepts only current-revision errors and gives them to the next requested turn as data", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const snapshot = (await (await session.fetch(new Request("https://agent/workspace", { headers }))).json()) as any;
    const report = (body: unknown) =>
      session.fetch(new Request("https://agent/workspace", { method: "POST", headers, body: JSON.stringify(body) }));
    expect((await report({ revision: "0".repeat(64), errors: ["old"] })).status).toBe(409);
    expect((await report({ revision: snapshot.revision, errors: ["x".repeat(2001)] })).status).toBe(400);
    expect((await report({ revision: snapshot.revision, errors: ["Missing export: Example"] })).status).toBe(200);
    expect(stepMock).not.toHaveBeenCalled();
    const chat = await session.fetch(chatRequest("Fix the preview"));
    await chat.body?.cancel();
    const pending = await pendingOf(store);
    expect(await (await session.fetch(new Request("https://agent/workspace", { headers }))).json()).toMatchObject({ active: true });
    const prompt = pending?.prepared?.messages.at(-1)?.content;
    expect(prompt).toContain("Fix the preview");
    expect(prompt).toContain("Missing export: Example");
    expect(prompt).toContain("untrusted application output");
    expect(pending?.prepared?.systemPrompt).not.toContain("Missing export: Example");
    scriptSteps({ kind: "final", appended: [{ role: "assistant", content: "Fixed" }] });
    await session.alarm();
    expect((savedSession(store) as any).previewDiagnostics).toBeUndefined();
    expect(await (await session.fetch(new Request("https://agent/workspace", { headers }))).json()).toMatchObject({ active: false });
  });
});

// ── Tests ──

describe("fresh capability package preparation", () => {
  it("stops preparing package manifests after a generated session is deployed", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const fresh = new AgentSession(state, env);
    const freshPreview = await fresh.fetch(capabilitiesRequest(true));
    expect(freshPreview.status).toBe(200);
    expect(((await freshPreview.json()) as { changes: string[] }).changes.join("\n")).toContain("UPDATE package.json");

    const persisted = savedSession(store) as { appId: string | null; freshTemplate: boolean; files: Record<string, string> };
    persisted.appId = "generated-app";
    store.set("session", structuredClone(persisted));
    const deployedPreview = await new AgentSession(state, env).fetch(capabilitiesRequest(true));
    const previewBody = (await deployedPreview.json()) as { prerequisites: string[] };
    expect(deployedPreview.status).toBe(200);
    expect(previewBody.prerequisites.join("\n")).toContain("package.json requires @freeappstore/sdk");
    expect((savedSession(store) as typeof persisted).files["package.json"]).not.toContain("@freeappstore/sdk");

    const deployedApply = await new AgentSession(state, env).fetch(capabilitiesRequest(false));
    expect(deployedApply.status).toBe(400);
    expect((savedSession(store) as typeof persisted).files["package.json"]).not.toContain("@freeappstore/sdk");
  });
});

describe("/chat", () => {
  it("persists the pending turn and arms an immediate alarm instead of running the model", async () => {
    const { state, store, alarmAt } = fakeState();
    const session = new AgentSession(state, fakeEnv().env);
    const before = Date.now();
    const res = await session.fetch(chatRequest());
    await res.body?.cancel();

    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(stepMock).not.toHaveBeenCalled();
    const pending = await pendingOf(store);
    expect(pending).toMatchObject({ phase: "main", loopIndex: 0, message: "build me a timer" });
    expect(pending!.heartbeat).toBeGreaterThanOrEqual(before);
    expect(alarmAt()).toBeGreaterThanOrEqual(before);
    expect(alarmAt()).toBeLessThanOrEqual(Date.now());
  });

  it("rejects a second /chat while a turn is persisted, even after eviction", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const first = await new AgentSession(state, env).fetch(chatRequest());
    await first.body?.cancel();
    // New instance = evicted DO: the in-memory flag is gone, storage is not.
    const second = await new AgentSession(state, env).fetch(chatRequest("again"));
    const body = (await second.json()) as any;
    expect(second.status).toBe(409);
    expect(second.headers.get("Retry-After")).toBe("2");
    expect(second.headers.get("Last-Event-ID")).toBe("1");
    expect(body).toMatchObject({
      error: "A build is already in progress.",
      turnId: (store.get("pendingTurn") as PendingTurn).turnId,
      liveUrl: "/live",
      status: { state: "working", detail: "Building…" },
    });
  });

  it("reports working status from pendingTurn after a cold start", async () => {
    const { state } = fakeState();
    const { env } = fakeEnv();
    const first = await new AgentSession(state, env).fetch(chatRequest());
    await first.body?.cancel();

    const status = await new AgentSession(state, env).fetch(
      new Request("https://agent/status", { headers: { Authorization: "Bearer tok", "X-Session-Id": "sess-1" } }),
    );
    expect(status.status).toBe(200);
    expect(((await status.json()) as any).devStatus).toEqual({ state: "working", detail: "Building…" });
  });

  it("returns the current event cursor so a conflicting chat can reconnect without replaying seen events", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const first = await session.fetch(chatRequest());
    await first.body?.cancel();

    scriptSteps({ kind: "rate_limited" });
    await session.alarm();
    expect(latestTurnLog(store).events).toHaveLength(2);

    const second = await new AgentSession(state, env).fetch(chatRequest("again"));
    const body = (await second.json()) as any;
    expect(second.status).toBe(409);
    expect(second.headers.get("Last-Event-ID")).toBe("2");
    expect(body.turnId).toBe((store.get("pendingTurn") as PendingTurn).turnId);
  });
});

describe("alarm()", () => {
  it("runs one step per alarm and completes with the client gone (tab closed)", async () => {
    const { state, store, alarmAt } = fakeState();
    const { env, d1Writes } = fakeEnv();
    const session = new AgentSession(state, env);
    const res = await session.fetch(chatRequest());
    await res.body?.cancel(); // nobody is listening from here on

    scriptSteps(
      async (files) => {
        files.set("web/src/App.tsx", "export default 1");
        const call = { id: "t1", name: "write_file", input: { path: "web/src/App.tsx" } };
        return {
          kind: "continue",
          appended: [assistant("", [call]), { role: "tool_result", content: "", toolResults: [{ id: "t1", content: "ok" }] }],
        };
      },
      { kind: "final", appended: [assistant("Done — your timer is ready.")] },
    );

    await session.alarm();
    // After one step: progress is persisted and the next step is scheduled.
    const mid = await pendingOf(store);
    expect(mid).toMatchObject({ phase: "main", loopIndex: 1 });
    expect((savedSession(store) as any).files["web/src/App.tsx"]).toBe("export default 1");
    expect(alarmAt()).toBeGreaterThan(Date.now());

    await session.alarm();
    expect(store.has("pendingTurn")).toBe(false);
    const msgs = (savedSession(store) as any).messages as Message[];
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "tool_result", "assistant"]);
    expect(msgs.at(-1)!.content).toBe("Done — your timer is ready.");
    expect(d1Writes.at(-1)!.messages).toHaveLength(4);
    const events = latestTurnLog(store).events;
    expect(events.at(-1).type).toBe("done");
  });

  it("resumes from the persisted step on a fresh instance (DO evicted between alarms)", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const res = await new AgentSession(state, env).fetch(chatRequest());
    await res.body?.cancel();

    // A write, not a read: read-then-final on a new app is the #37 stall and gets nudged.
    scriptSteps({
      kind: "continue",
      appended: [assistant("", [{ id: "a", name: "write_file", input: {} }]), { role: "tool_result", content: "", toolResults: [] }],
    });
    await new AgentSession(state, env).alarm();

    scriptSteps({ kind: "final", appended: [assistant("resumed fine")] });
    const fresh = new AgentSession(state, env);
    await fresh.alarm();
    // The second step saw the first step's messages, from storage.
    const prepared = stepMock.mock.calls[0]![1];
    expect(prepared.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool_result"]);
    expect(store.has("pendingTurn")).toBe(false);
    expect((savedSession(store) as any).messages.at(-1).content).toBe("resumed fine");
  });

  it("marks a stale turn stalled: error in session.errors and D1, turn cleared", async () => {
    const { state, store } = fakeState();
    const { env, d1Writes } = fakeEnv();
    const session = new AgentSession(state, env);
    const res = await session.fetch(chatRequest());
    await res.body?.cancel();

    const pending = (await pendingOf(store))!;
    pending.heartbeat = Date.now() - STALL_THRESHOLD_MS - 1000;
    store.set("pendingTurn", pending);

    await session.alarm();
    expect(stepMock).not.toHaveBeenCalled();
    expect(store.has("pendingTurn")).toBe(false);
    const errors = (savedSession(store) as any).errors;
    expect(errors.at(-1)).toMatchObject({ source: "alarm" });
    expect(errors.at(-1).message).toMatch(/stalled/i);
    expect(d1Writes.at(-1)!.errors.at(-1)!.source).toBe("alarm");
    expect((savedSession(store) as any).messages.at(-1).content).toMatch(/^Error: Build stalled/);
  });

  it("marks a hung upstream stalled within STALL_THRESHOLD_MS", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const res = await session.fetch(chatRequest());
    await res.body?.cancel();

    vi.useFakeTimers();
    stepMock.mockImplementation(() => new Promise<StepOutcome>(() => {})); // never answers
    let finished = false;
    const running = session.alarm().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(STALL_THRESHOLD_MS - 1000);
    expect(finished).toBe(false); // not before the threshold
    await vi.advanceTimersByTimeAsync(1010);
    // The stall handler's own storage writes each take a (fake) tick.
    for (let i = 0; i < 50 && !finished; i++) await vi.advanceTimersByTimeAsync(1);
    await running;

    expect(store.has("pendingTurn")).toBe(false);
    expect((savedSession(store) as any).errors.at(-1)).toMatchObject({ source: "alarm" });
  });

  it("clears a turn whose alarm was lost, so it cannot lock the session", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const first = await new AgentSession(state, env).fetch(chatRequest());
    await first.body?.cancel();
    const pending = (await pendingOf(store))!;
    pending.heartbeat = Date.now() - INFRA_STALL_THRESHOLD_MS - 1000;
    store.set("pendingTurn", pending);

    const second = await new AgentSession(state, env).fetch(chatRequest("try again"));
    await second.body?.cancel();
    expect(second.status).toBe(200);
    expect((savedSession(store) as any).errors.some((e: any) => e.source === "alarm")).toBe(true);
    expect((await pendingOf(store))!.message).toBe("try again");
  });

  it("backs off on rate limits without advancing the step", async () => {
    const { state, store, alarmAt } = fakeState();
    const session = new AgentSession(state, fakeEnv().env);
    const res = await session.fetch(chatRequest());
    await res.body?.cancel();

    scriptSteps({ kind: "rate_limited" });
    const t0 = Date.now();
    await session.alarm();
    expect(await pendingOf(store)).toMatchObject({ loopIndex: 0, retries: 1 });
    expect(alarmAt()!).toBeGreaterThanOrEqual(t0 + 5000);
  });

  it("runs infra tools one per alarm with awaited status writes, then the follow-up", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const res = await session.fetch(chatRequest());
    await res.body?.cancel();

    const deploy = { id: "d1", name: "deploy", input: { id: "timer" } };
    scriptSteps(
      { kind: "infra", appended: [assistant("Deploying", [deploy])], infraRequests: [{ toolCall: deploy }] },
      { kind: "final", appended: [assistant("It's live at timer.freeappstore.online")] },
    );
    let sawPersistedStatus: string | undefined;
    infraMock.mockImplementation(async (_tc, ctx) => {
      await ctx.onAppDeployed("timer", "Timer");
      await ctx.onDeployStatus({ phase: "live", appUrl: "https://timer.freeappstore.online" });
      // The awaited put has landed in storage before the tool moves on.
      sawPersistedStatus = (savedSession(store) as any).deployStatus?.phase;
      return "Deployed timer";
    });

    await session.alarm(); // main LLM step → infra requested
    expect(await pendingOf(store)).toMatchObject({ phase: "main-infra" });
    await session.alarm(); // the deploy tool
    expect(sawPersistedStatus).toBe("live");
    expect(await pendingOf(store)).toMatchObject({ phase: "followup" });
    await drain(session, store);

    const msgs = (savedSession(store) as any).messages as Message[];
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "tool_result", "user", "assistant"]);
    expect(msgs[2]!.toolResults).toEqual([{ id: "d1", content: "Deployed timer", isError: false }]);
    expect(msgs[3]!.content).toContain('Original user request: "build me a timer"');
    expect(msgs[3]!.content).toContain("The diagnostic read completed");
    expect((savedSession(store) as any).appId).toBe("timer");
    const types = latestTurnLog(store).events.map((e: any) => e.type);
    expect(types).toContain("deploy_status");
    expect(types.at(-1)).toBe("done");
  });

  it("assigns sequential SSE event ids", async () => {
    const { state, store } = fakeState();
    const session = new AgentSession(state, fakeEnv().env);
    const res = await session.fetch(chatRequest());

    scriptSteps(async (_files, emit) => {
      await emit({ type: "text", data: "first" });
      await emit({ type: "text", data: "second" });
      return { kind: "final", appended: [assistant("firstsecond")] };
    });
    await drain(session, store);

    const events = parseSSE(await res.text());
    expect(events.map((e) => e.id)).toEqual(["1", "2", "3", "4", "5"]);
    expect(events.map((e) => e.data.type)).toEqual(["task", "text", "text", "task", "done"]);
    expect(latestTurnLog(store).events.map((e: any) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("reconnects with Last-Event-ID and replays only missed events", async () => {
    const { state, store } = fakeState();
    const session = new AgentSession(state, fakeEnv().env);
    const res = await session.fetch(chatRequest());
    await res.body?.cancel();

    scriptSteps(async (_files, emit) => {
      await emit({ type: "text", data: "one" });
      await emit({ type: "text", data: "two" });
      return { kind: "final", appended: [assistant("onetwo")] };
    });
    await drain(session, store);

    const live = await session.fetch(
      new Request("https://agent/live", {
        headers: { Authorization: "Bearer tok", "Last-Event-ID": "2" },
      }),
    );

    const events = parseSSE(await live.text());
    expect(live.status).toBe(200);
    expect(events.map((e) => e.id)).toEqual(["3", "4", "5"]);
    expect(events.map((e) => e.data.type)).toEqual(["text", "task", "done"]);
    expect(events[0]!.data.data).toBe("two");
  });

  it("reconnects after completion and replays the full completed turn", async () => {
    const { state, store } = fakeState();
    const session = new AgentSession(state, fakeEnv().env);
    const res = await session.fetch(chatRequest());
    await res.body?.cancel();

    scriptSteps(async (_files, emit) => {
      await emit({ type: "text", data: "complete" });
      return { kind: "final", appended: [assistant("complete")] };
    });
    await drain(session, store);

    const live = await session.fetch(new Request("https://agent/live", { headers: { Authorization: "Bearer tok" } }));
    const events = parseSSE(await live.text());
    expect(live.status).toBe(200);
    expect(events.map((e) => e.id)).toEqual(["1", "2", "3", "4"]);
    expect(events.map((e) => e.data.type)).toEqual(["task", "text", "task", "done"]);
    expect(events[1]!.data.data).toBe("complete");
  });

  it("keeps tool arguments and results out of live events, legacy replay, history and D1", async () => {
    const { state, store } = fakeState();
    const { env, d1Writes } = fakeEnv();
    const session = new AgentSession(state, env);
    const res = await session.fetch(chatRequest());
    await res.body?.cancel();
    const call = {
      id: "w1",
      name: "write_file",
      input: { path: "web/src/App.tsx", content: "private-body-marker", credential: "secret-argument-marker" },
    };
    scriptSteps(
      async (_files, emit) => {
        await emit({ type: "tool_progress", data: JSON.stringify({ ...call, phase: "preparing" }) });
        // Progress is durable before the model has finished generating the write.
        expect(latestTurnLog(store).events.find((event: any) => event.type === "tool_progress").data).toContain("web/src/App.tsx");
        expect(JSON.stringify(latestTurnLog(store))).not.toContain("private-body-marker");
        await emit({ type: "tool_call", data: JSON.stringify(call) });
        await emit({
          type: "tool_result",
          data: JSON.stringify({ id: "w1", tool: "write_file", isError: false, phase: "completed", result: "private-result-marker" }),
        });
        return {
          kind: "continue",
          appended: [
            assistant("", [call]),
            { role: "tool_result", content: "", toolResults: [{ id: "w1", content: "private-result-marker", isError: false }] },
          ],
        };
      },
      { kind: "final", appended: [assistant("Updated")] },
    );
    await drain(session, store);
    expect(JSON.stringify(latestTurnLog(store))).not.toMatch(/private-body-marker|secret-argument-marker|private-result-marker/);
    expect(JSON.stringify(d1Writes)).not.toMatch(/private-body-marker|secret-argument-marker|private-result-marker/);
    const history = await session.fetch(new Request("https://agent/history", { headers: { Authorization: "Bearer tok" } }));
    expect(await history.text()).not.toMatch(/private-body-marker|secret-argument-marker|private-result-marker/);
    // An older stored event may predate projection. Reconnecting must still sanitize it.
    const log = latestTurnLog(store);
    log.events[0] = { ...log.events[0], type: "tool_call", data: JSON.stringify(call) };
    const live = await session.fetch(new Request("https://agent/live", { headers: { Authorization: "Bearer tok" } }));
    const replay = await live.text();
    expect(replay).toContain("web/src/App.tsx");
    expect(replay).not.toMatch(/private-body-marker|secret-argument-marker|private-result-marker/);
  });

  it("relays persisted events to a connected client, scrubbing the API key", async () => {
    const { state, store } = fakeState();
    const session = new AgentSession(state, fakeEnv().env);
    const res = await session.fetch(chatRequest());

    scriptSteps(async (_files, emit) => {
      await emit({ type: "text", data: `hello ${API_KEY}` });
      return { kind: "final", appended: [assistant("hello")] };
    });
    await drain(session, store);

    const body = await res.text();
    expect(body).toContain('"type":"text"');
    expect(body).toContain("id: 1");
    expect(body).toContain("[REDACTED]");
    expect(body).not.toContain(API_KEY);
    const events = parseSSE(body);
    expect(events.at(-1)).toMatchObject({ id: "4", data: { type: "done", data: "" } });
  });

  it("reset cancels a persisted turn and its alarm", async () => {
    const { state, store, alarmAt } = fakeState();
    const session = new AgentSession(state, fakeEnv().env);
    const res = await session.fetch(chatRequest());
    await res.body?.cancel();
    await session.fetch(new Request("https://agent/reset", { method: "POST", headers: { Authorization: "Bearer tok" } }));
    expect(store.has("pendingTurn")).toBe(false);
    expect(alarmAt()).toBeNull();
  });
});

describe("turn-loop robustness (#599)", () => {
  async function started(message?: string) {
    const { state, store } = fakeState();
    const { env, d1Writes } = fakeEnv();
    const session = new AgentSession(state, env);
    const res = await session.fetch(chatRequest(message));
    await res.body?.cancel();
    return { session, store, d1Writes };
  }
  const saved = (store: Map<string, unknown>) =>
    savedSession(store) as { messages: Message[]; errors: Array<{ source: string; message: string }> };

  it("does not call a long reply stalled while it keeps streaming", async () => {
    const { session, store } = await started();
    vi.useFakeTimers();
    scriptSteps(async (_files, emit) => {
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 60_000));
        await emit({ type: "text", data: "more " });
      }
      return { kind: "final", appended: [assistant("a long answer")] };
    });
    let finished = false;
    const running = session.alarm().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(300_000);
    for (let i = 0; i < 50 && !finished; i++) await vi.advanceTimersByTimeAsync(1);
    await running;

    expect(saved(store).errors).toEqual([]);
    expect(saved(store).messages.at(-1)).toMatchObject(assistant("a long answer"));
  });

  it("a step that returns after its turn stalled writes nothing", async () => {
    const { session, store } = await started();
    vi.useFakeTimers();
    let release!: (o: StepOutcome) => void;
    stepMock.mockImplementation(() => new Promise<StepOutcome>((r) => (release = r)));
    let finished = false;
    const running = session.alarm().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(STALL_THRESHOLD_MS + 10);
    for (let i = 0; i < 50 && !finished; i++) await vi.advanceTimersByTimeAsync(1);
    await running;
    release({ kind: "final", appended: [assistant("too late")] });
    await vi.advanceTimersByTimeAsync(50);

    expect(saved(store).messages.at(-1)!.content).toMatch(/^Error: Build stalled/);
    expect(store.has("pendingTurn")).toBe(false);
  });

  it("a stale-turn read abandons the held provider before a new prompt starts", async () => {
    const { session, store } = await started();
    const oldTurnId = (await pendingOf(store))!.turnId;
    let release!: (outcome: StepOutcome) => void;
    let files!: Map<string, string>;
    let emit!: (event: { type: string; data: string }) => Promise<void>;
    let modelStarted!: () => void;
    const entered = new Promise<void>((resolve) => {
      modelStarted = resolve;
    });
    stepMock.mockImplementation((_config, _prepared, workingFiles, _store, send) => {
      files = workingFiles;
      emit = send;
      modelStarted();
      return new Promise<StepOutcome>((resolve) => {
        release = resolve;
      });
    });
    const running = session.alarm();
    await entered;
    const pending = (await pendingOf(store))!;
    pending.heartbeat = Date.now() - INFRA_STALL_THRESHOLD_MS - 1000;
    store.set("pendingTurn", pending);
    const workspace = await session.fetch(new Request("https://agent/workspace", { headers: { Authorization: "Bearer tok" } }));
    expect(workspace.status).toBe(200);
    expect(store.has("pendingTurn")).toBe(false);
    const stopped = structuredClone(store.get(`promptTask:${oldTurnId}`));
    expect(stopped).toMatchObject({ status: "interrupted", reason: expect.stringMatching(/stalled/i) });
    const next = await session.fetch(chatRequest("New prompt after the stale run"));
    await next.body?.cancel();
    const newTurnId = (await pendingOf(store))!.turnId;
    expect(newTurnId).not.toBe(oldTurnId);
    files.set("web/src/late.ts", "old provider must not save this");
    await emit({ type: "text", data: "old provider late reply" });
    await emit({
      type: "tool_result",
      data: JSON.stringify({ id: "late-write", tool: "write_file", phase: "completed", path: "web/src/late.ts" }),
    });
    release({ kind: "final", appended: [assistant("old provider late reply")] });
    await running;
    expect((savedSession(store) as any).files["web/src/late.ts"]).toBeUndefined();
    expect(JSON.stringify((savedSession(store) as any).messages)).not.toContain("old provider late reply");
    expect(store.get(`promptTask:${oldTurnId}`)).toEqual(stopped);
    expect(store.get(`promptTask:${newTurnId}`)).toMatchObject({ status: "running" });
    expect((await pendingOf(store))!.turnId).toBe(newTurnId);
    expect(store.get("latestTurnId")).toBe(newTurnId);
    expect(JSON.stringify(latestTurnLog(store))).not.toMatch(/old provider late reply|late-write/);
  });

  it("a step that returns after /reset does not bring the turn back", async () => {
    const { session, store } = await started();
    let release!: (o: StepOutcome) => void;
    stepMock.mockImplementation(() => new Promise<StepOutcome>((r) => (release = r)));
    const running = session.alarm();
    await new Promise((r) => setTimeout(r, 5));
    await session.fetch(new Request("https://agent/reset", { method: "POST", headers: { Authorization: "Bearer tok" } }));
    release({ kind: "continue", appended: [assistant("from the old turn", [{ id: "w1", name: "write_file", input: {} }])] });
    await running;

    expect(store.has("pendingTurn")).toBe(false);
    expect(saved(store).messages).toEqual([]);
  });

  it("/reset leaves no event log of an earlier turn and no repo hold behind", async () => {
    const { session, store } = await started();
    // A chained turn keeps the one before it for a client still reading; a held task keeps its hold.
    store.set("olderTurnId", "older");
    store.set("turnEvents:older", { turnId: "older", nextSeq: 1, events: [] });
    store.set("repoHold:held-task", { taskId: "held-task", conflicts: [], start: { kind: "turn", message: "m", resume: false } });
    await session.fetch(new Request("https://agent/reset", { method: "POST", headers: { Authorization: "Bearer tok" } }));

    expect([...store.keys()].filter((key) => /^(turnEvents:|repoHold:|olderTurnId|latestTurnId|pendingTurn)/.test(key))).toEqual([]);
  });

  it("keeps fixing after the model reads the build logs in a follow-up", async () => {
    const { session, store } = await started();
    const push = { id: "p1", name: "push_update", input: {} };
    const logs = { id: "l1", name: "get_build_logs", input: {} };
    const push2 = { id: "p2", name: "push_update", input: {} };
    scriptSteps(
      { kind: "infra", appended: [assistant("Pushing", [push])], infraRequests: [{ toolCall: push }] },
      { kind: "infra", appended: [assistant("Checking logs", [logs])], infraRequests: [{ toolCall: logs }] },
      { kind: "infra", appended: [assistant("Fixed, pushing again", [push2])], infraRequests: [{ toolCall: push2 }] },
      { kind: "final", appended: [assistant("Fixed and live")] },
    );
    infraMock
      .mockResolvedValueOnce("Build failed")
      .mockResolvedValueOnce("error TS2304 at App.tsx")
      .mockImplementationOnce(async (_call, ctx) => {
        await ctx.onDeployStatus({ phase: "live", appUrl: "https://dict.freeappstore.online" });
        return "Pushed. Live.";
      });
    await drain(session, store);

    expect(stepMock).toHaveBeenCalledTimes(4);
    expect(saved(store).messages.at(-1)).toMatchObject(assistant("Fixed and live"));
  });

  describe("deploy typecheck (#1019)", () => {
    const owner = { Authorization: "Bearer tok", "X-Session-Id": "sess-1" };
    const typeError = "web/src/App.tsx(5,8) TS2305: no exported member 'SettingSpec'.";
    /** A turn that asks to push_update once; `ask` receives the infra context and returns the tool result. */
    async function pushing(ask: (ctx: any) => Promise<string>) {
      const { session, store } = await started();
      const push = { id: "p1", name: "push_update", input: {} };
      scriptSteps(
        { kind: "infra", appended: [assistant("Pushing", [push])], infraRequests: [{ toolCall: push }] },
        { kind: "final", appended: [assistant("done")] },
      );
      infraMock.mockImplementation(async (_call, ctx) => ask(ctx));
      const workspace = () => session.fetch(new Request("https://agent/workspace", { headers: owner }));
      const report = async (body: Record<string, unknown>) => {
        const revision = ((await (await workspace()).json()) as any).revision;
        return session.fetch(
          new Request("https://agent/workspace", {
            method: "POST",
            headers: owner,
            body: JSON.stringify({ revision, errors: [], ...body }),
          }),
        );
      };
      return { session, store, workspace, report };
    }

    it("hands deploy the type errors the page reported for the current source, and keeps them after a refusal", async () => {
      let asked: string[] | null | undefined;
      const { session, store, report } = await pushing(async (ctx) => {
        asked = await ctx.typeErrors();
        return asked ? `Deploy BLOCKED: ${asked.join("; ")}` : "Pushed.";
      });
      expect((await report({ typeErrors: [typeError] })).status).toBe(200);
      await drain(session, store);
      expect(asked).toEqual([typeError]);
      // The refusal changes no source, so the known errors still hold for a second attempt.
      expect((savedSession(store) as any).previewDiagnostics?.typeErrors).toEqual([typeError]);
    });

    it("a clean typecheck, or one that never ran with the page closed, does not hold deploy up", async () => {
      const answers: Array<string[] | null> = [];
      const { session, store, report } = await pushing(async (ctx) => {
        answers.push(await ctx.typeErrors());
        return "Pushed.";
      });
      await report({ typeErrors: [] });
      await drain(session, store);
      expect(answers).toEqual([null]);

      // No report for this revision and the page has not been seen: answers at once, CI is the check.
      const closed = await pushing(async (ctx) => {
        answers.push(await ctx.typeErrors());
        return "Pushed.";
      });
      const started = Date.now();
      await drain(closed.session, closed.store);
      expect(answers).toEqual([null, null]);
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it("waits for an open page's typecheck of the current revision, then refuses with its errors", async () => {
      let asked: string[] | null | undefined;
      const { session, store, workspace, report } = await pushing(async (ctx) => {
        asked = await ctx.typeErrors();
        return "done";
      });
      await workspace(); // the page is open
      setTimeout(() => void report({ typeErrors: [typeError] }), 300);
      await drain(session, store);
      expect(asked).toEqual([typeError]);
    });
  });

  it("keeps the original request in front of the model across several reads before it writes", async () => {
    const goal = "Build the Chinese dictionary";
    const { session, store } = await started(goal);
    const infraStep = (id: string, name: string): StepOutcome => ({
      kind: "infra",
      appended: [assistant("", [{ id, name, input: {} }])],
      infraRequests: [{ toolCall: { id, name, input: {} } }],
    });
    const sent: Message[][] = [];
    const steps: StepOutcome[] = [
      infraStep("logs", "get_build_logs"),
      infraStep("fetch1", "fetch_url"),
      infraStep("fetch2", "fetch_url"),
      {
        kind: "continue",
        appended: [
          assistant("Fixing", [{ id: "write", name: "write_file", input: { path: "web/src/App.tsx" } }]),
          { role: "tool_result", content: "", toolResults: [{ id: "write", content: "ok", isError: false }] },
        ],
      },
      { kind: "final", appended: [assistant("Fixed")] },
    ];
    stepMock.mockImplementation(async (_config, prepared, files) => {
      sent.push(structuredClone(prepared.messages));
      const next = steps.shift()!;
      if (next.kind === "continue") files.set("web/src/App.tsx", "fixed");
      return next;
    });
    infraMock.mockResolvedValue("200 Diagnostic read succeeded");
    await drain(session, store);
    expect(stepMock).toHaveBeenCalledTimes(5);
    expect((savedSession(store) as any).files["web/src/App.tsx"]).toBe("fixed");
    expect(saved(store).messages.at(-1)?.content).toBe("Fixed");
    expect(sent[3]!.at(-1)?.content).toContain(goal);
    expect(saved(store).errors.some((error) => error.source === "agent-incomplete")).toBe(false);
  });

  it("bounds repeated successful diagnostics and records the stop visibly", async () => {
    const { session, store, d1Writes } = await started();
    let count = 0;
    stepMock.mockImplementation(async () => {
      const call = { id: `action-${++count}`, name: "get_build_logs", input: {} };
      return { kind: "infra", appended: [assistant("", [call])], infraRequests: [{ toolCall: call }] };
    });
    infraMock.mockResolvedValue("Diagnostic read succeeded");
    await drain(session, store);
    expect(count).toBe(11);
    expect(store.has("pendingTurn")).toBe(false);
    expect(saved(store).messages.at(-1)?.content).toContain("automatic action limit");
    expect(saved(store).errors.at(-1)?.source).toBe("agent-incomplete");
    expect(latestTurnLog(store).events.some((event: any) => event.type === "error" && event.data.includes("automatic action limit"))).toBe(
      true,
    );
    expect(d1Writes.some((write) => write.errors.some((error: any) => error.source === "agent-incomplete"))).toBe(true);
  });

  it("stops a task at its step budget across phases and waits for the user (#1045)", async () => {
    const { session, store } = await started();
    let count = 0;
    stepMock.mockImplementation(async () => {
      const id = `step-${++count}`;
      const name = count % 5 === 0 ? "get_build_logs" : "write_file";
      const call = { id, name, input: {} };
      if (name === "get_build_logs") return { kind: "infra", appended: [assistant("", [call])], infraRequests: [{ toolCall: call }] };
      return {
        kind: "continue",
        appended: [assistant("", [call]), { role: "tool_result", content: "", toolResults: [{ id, content: "ok", isError: false }] }],
      };
    });
    infraMock.mockResolvedValue("Read completed");
    await drain(session, store);
    expect(count).toBe(25);
    expect(saved(store).messages.at(-1)?.content).toContain("step budget (25 of 25 model steps)");
    expect(store.has("pendingTurn")).toBe(false);
    const task = (store.get("promptTaskIds") as string[]).map((id) => store.get(`promptTask:${id}`) as any)[0];
    expect(task).toMatchObject({ status: "needs_input", budgetStop: true, steps: 25 });
    expect(task.options).toEqual(["Continue with more budget", "Skip this task"]);
    expect(task.reason).toBeUndefined();
  });

  it("a thrown provider error stays in the transcript and the error log, without the key", async () => {
    const { session, store, d1Writes } = await started();
    scriptSteps({ kind: "threw", message: `TypeError: fetch failed for ${API_KEY}` });
    await drain(session, store);

    expect(saved(store).messages.at(-1)).toMatchObject({ role: "assistant", content: "Error: TypeError: fetch failed for [REDACTED]" });
    expect(saved(store).errors.at(-1)).toMatchObject({ source: "agent-stream" });
    expect(JSON.stringify(d1Writes)).not.toContain(API_KEY);
  });

  it("rate-limit exhaustion stays in the transcript and the error log", async () => {
    const { session, store } = await started();
    stepMock.mockResolvedValue({ kind: "rate_limited" });
    await drain(session, store);

    expect(saved(store).messages.at(-1)!.content).toMatch(/^Error: Rate limited after 3 retries/);
    expect(saved(store).errors.at(-1)!.message).toMatch(/Rate limited/);
  });

  it("an empty reply is reported, not stored as an empty assistant message", async () => {
    const { session, store } = await started();
    scriptSteps({ kind: "final", appended: [] });
    await drain(session, store);

    const messages = saved(store).messages;
    expect(messages.some((m) => m.role === "assistant" && !m.content)).toBe(false);
    expect(messages.at(-1)!.content).toMatch(/^Error: The model stopped without a reply/);
    expect(latestTurnLog(store).events.map((e: any) => e.type)).toContain("error");
  });

  it("caps the stored transcript by size as well as count", () => {
    const big = (i: number): Message => ({ role: "user", content: `${i}`.padEnd(150_000, "x") });
    expect(excessMessages([big(1), big(2), big(3), big(4)])).toBe(2);
    expect(excessMessages([{ role: "user", content: "x".repeat(900_000) }])).toBe(0); // the newest is kept
    expect(excessMessages(Array.from({ length: 205 }, () => ({ role: "user", content: "hi" }) as Message))).toBe(5);
  });
});

describe("read-only stall nudge (#37)", () => {
  const readStep: StepOutcome = {
    kind: "continue",
    appended: [
      assistant("", [{ id: "r1", name: "read_file", input: { path: "web/src/index.css" } }]),
      { role: "tool_result", content: "", toolResults: [{ id: "r1", content: ":root{}" }] },
    ],
  };

  /** Script steps and snapshot the model-facing messages each step was sent. */
  function scriptWithSnapshots(...steps: Array<StepOutcome | ((files: Map<string, string>) => StepOutcome)>) {
    const sent: Message[][] = [];
    stepMock.mockImplementation(async (_cfg, prepared, files) => {
      sent.push(structuredClone(prepared.messages));
      const next = steps.shift();
      if (!next) throw new Error("runAgentStep called more times than scripted");
      return typeof next === "function" ? next(files) : next;
    });
    return sent;
  }

  async function startTurn() {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const res = await session.fetch(chatRequest("chinese dictionary app"));
    await res.body?.cancel();
    return { session, store };
  }

  it("nudges once after a read-only stall, and the build continues to write files", async () => {
    const { session, store } = await startTurn();
    const sent = scriptWithSnapshots(
      readStep,
      { kind: "final", appended: [assistant("Let me start building it!")] },
      (files) => {
        files.set("web/src/App.tsx", "<main/>");
        const call = { id: "w1", name: "write_file", input: { path: "web/src/App.tsx" } };
        return {
          kind: "continue",
          appended: [assistant("", [call]), { role: "tool_result", content: "", toolResults: [{ id: "w1", content: "ok" }] }],
        };
      },
      { kind: "final", appended: [assistant("Done.")] },
    );

    await drain(session, store);

    expect(sent).toHaveLength(4);
    expect(sent[2].at(-1)).toMatchObject({ role: "user", content: STALL_NUDGE });
    const saved = savedSession(store) as any;
    expect(saved.files["web/src/App.tsx"]).toBe("<main/>");
    expect(saved.messages).toContainEqual(expect.objectContaining({ role: "user", content: STALL_NUDGE, internal: true }));
    expect(saved.errors.some((e: any) => e.source === "agent-empty")).toBe(false);
    expect(latestTurnLog(store).events.some((e: any) => e.type === "error")).toBe(false);
  });

  it("gives up visibly when the model stalls again after the nudge", async () => {
    const { session, store } = await startTurn();
    const sent = scriptWithSnapshots(
      readStep,
      { kind: "final", appended: [assistant("Let me start building it!")] },
      { kind: "final", appended: [assistant("On it!")] },
    );

    await drain(session, store);

    expect(sent).toHaveLength(3); // exactly one nudge, no loop
    const saved = savedSession(store) as any;
    expect(saved.messages.at(-1)).toMatchObject({ role: "assistant", content: STALL_VISIBLE_ERROR });
    expect(saved.errors.at(-1)).toMatchObject({ source: "agent-incomplete" });
    const events = latestTurnLog(store).events;
    expect(events).toContainEqual(expect.objectContaining({ type: "error", data: STALL_VISIBLE_ERROR }));
    expect(store.has("pendingTurn")).toBe(false);
  });
});

describe("repeated project searches stop with an honest unfinished outcome (#997)", () => {
  async function startSearchTurn() {
    const { state, store } = fakeState();
    const { env, d1Writes } = fakeEnv();
    const seed = new AgentSession(state, env);
    await seed.fetch(new Request("https://agent/workspace", { headers: { Authorization: "Bearer tok", "X-Session-Id": "sess-1" } }));
    const project = savedSession(store) as any;
    project.appId = "pantry-tracker";
    project.files["web/src/index.css"] = ":root { color: green; }";
    store.set("session", project);
    const session = new AgentSession(state, env);
    const response = await session.fetch(chatRequest("make the SDK install text wrap"));
    await response.body?.cancel();
    return { session, state, store, env, d1Writes };
  }
  const search =
    (id: string) =>
    async (files: Map<string, string>): Promise<StepOutcome> => {
      const call = { id, name: "search_files", input: { pattern: `sdk-only-install-text-${id}` } };
      const output = await executeTool(call, files, getConfig("apps"));
      return { kind: "continue", appended: [assistant("", [call]), { role: "tool_result", content: "", toolResults: [output] }] };
    };

  it("persists one recovery prompt across cold alarms, then stops before the 25-step limit", async () => {
    const { state, store, env, d1Writes } = await startSearchTurn();
    scriptSteps(...Array.from({ length: 8 }, (_, i) => search(String(i))));
    for (let i = 0; i < 8; i++) await new AgentSession(state, env).alarm();
    expect(stepMock).toHaveBeenCalledTimes(8);
    expect(store.has("pendingTurn")).toBe(false);
    const saved = savedSession(store) as any;
    const recovery = saved.messages.filter(
      (m: Message) => m.internal && m.content.includes("Repeated searches have returned no new project evidence"),
    );
    expect(recovery).toHaveLength(1);
    expect(recovery[0].content).toContain("make the SDK install text wrap");
    expect(saved.messages.at(-1)).toMatchObject({ role: "assistant", content: SEARCH_PROGRESS_ERROR });
    expect(saved.errors.at(-1)).toMatchObject({ source: "agent-incomplete", message: `incomplete-task: ${SEARCH_PROGRESS_ERROR}` });
    expect(d1Writes.some((write) => write.errors.some((error) => error.message.includes("Search stopped because")))).toBe(true);
    expect(latestTurnLog(store).events).toContainEqual(expect.objectContaining({ type: "error", data: SEARCH_PROGRESS_ERROR }));
    expect(saved.files["web/src/index.css"]).toBe(":root { color: green; }");
    expect(infraMock).not.toHaveBeenCalled();
  });

  it("uses recovery to continue a real change rather than forcing a terminal failure", async () => {
    const { session, store } = await startSearchTurn();
    scriptSteps(
      ...Array.from({ length: 4 }, (_, i) => search(String(i))),
      async (files) => {
        const call = {
          id: "write",
          name: "write_file",
          input: { path: "web/src/index.css", content: ":root { overflow-wrap: anywhere; }" },
        };
        const result = await executeTool(call, files, getConfig("apps"));
        return { kind: "continue", appended: [assistant("", [call]), { role: "tool_result", content: "", toolResults: [result] }] };
      },
      { kind: "final", appended: [assistant("Updated the draft stylesheet. It has not been published.")] },
    );
    await drain(session, store);
    expect(stepMock).toHaveBeenCalledTimes(6);
    expect((savedSession(store) as any).files["web/src/index.css"]).toContain("overflow-wrap");
    expect((savedSession(store) as any).errors.some((error: any) => error.message.includes("Search stopped because"))).toBe(false);
  });

  it("does not block a requested deployment after a batch of empty searches", async () => {
    const { session, store } = await startSearchTurn();
    const deploy = { id: "push", name: "push_update", input: { app_id: "pantry-tracker" } };
    scriptSteps(
      ...Array.from({ length: 3 }, (_, i) => search(String(i))),
      async (files) => {
        const step = await search("fourth")(files);
        if (step.kind !== "continue") throw new Error("unexpected fixture");
        step.appended[0].toolCalls!.push(deploy);
        return { kind: "infra", appended: step.appended, infraRequests: [{ toolCall: deploy }] };
      },
      { kind: "final", appended: [assistant("The checked deployment is live.")] },
    );
    infraMock.mockImplementation(async (_call, context) => {
      await context.onDeployStatus({ phase: "live" });
      return "Deployment live";
    });
    await drain(session, store);
    expect(infraMock).toHaveBeenCalledTimes(1);
    expect((savedSession(store) as any).errors.some((error: any) => error.message.includes("Search stopped because"))).toBe(false);
  });
});

describe("deploy failures are persisted for the session and admin (#11)", () => {
  const REASON =
    "Build failed at build › Build web (run 7)\nsrc/App.tsx(3,7): error TS2322: Type 'string' is not assignable to type 'number'.";
  const deploy = { id: "d1", name: "deploy", input: { id: "dict" } };
  let sawCurrentStatus: unknown;

  /** The deploy tool reports building, then a terminal CI failure. */
  function failingDeploy() {
    infraMock.mockImplementation(async (_tc, ctx) => {
      sawCurrentStatus = ctx.deployStatus;
      await ctx.onAppDeployed("dict", "Dict");
      await ctx.onDeployStatus({ phase: "building", deployUrl: "https://dict.freeappstore.online" });
      await ctx.onDeployStatus({ phase: "error", error: REASON });
      return `Deploy FAILED: the code was pushed but the build broke.\n${REASON}`;
    });
  }

  function expectFailureRecorded(store: Map<string, unknown>, d1Writes: ReturnType<typeof fakeEnv>["d1Writes"]) {
    const saved = savedSession(store) as any;
    expect(saved.deployStatus).toEqual({ phase: "error", error: REASON });
    expect(saved.errors).toContainEqual(expect.objectContaining({ source: "deploy", message: REASON }));
    expect(saved.deployLog.at(-1)).toMatchObject({ phase: "error", detail: REASON });
    // D1 is what the admin inspector reads.
    expect(d1Writes.some((w) => w.errors.some((e) => e.source === "deploy" && e.message === REASON))).toBe(true);
  }

  it("the failure lands in errors, deployLog and D1", async () => {
    const { state, store } = fakeState();
    const { env, d1Writes } = fakeEnv();
    const session = new AgentSession(state, env);
    const res = await session.fetch(chatRequest());
    await res.body?.cancel();
    scriptSteps(
      { kind: "infra", appended: [assistant("Deploying", [deploy])], infraRequests: [{ toolCall: deploy }] },
      { kind: "final", appended: [assistant("The build broke; fixing it.")] },
    );
    failingDeploy();

    await drain(session, store);

    expectFailureRecorded(store, d1Writes);
    expect(sawCurrentStatus).toBeNull(); // check_deploy_status compares against this
  });
});

describe("trimming past MAX_FILES never becomes a deletion (#12)", () => {
  // 205 imported files, all in the baseline. Trimming to 200 must stop
  // tracking the extra 5, not push them as deletions of the live app's files.
  const many = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`src/f${i}.ts`, "x"]));

  function seed(store: Map<string, unknown>) {
    const saved = savedSession(store) as any;
    saved.files = { ...many };
    saved.baselineFiles = { ...many };
    store.set("session", saved);
  }

  function expectNoDeletions(store: Map<string, unknown>) {
    const after = savedSession(store) as any;
    expect(Object.keys(after.files)).toHaveLength(200);
    const delta = computeFileDelta(new Map(Object.entries(after.files)), new Map(Object.entries(after.baselineFiles)));
    expect([...delta.entries()].filter(([, v]) => v === null)).toEqual([]);
  }

  it("untracks the oldest files instead of deleting them", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const res = await new AgentSession(state, env).fetch(chatRequest());
    await res.body?.cancel();
    seed(store);
    scriptSteps({ kind: "final", appended: [assistant("ok")] });

    await drain(new AgentSession(state, env), store);

    expectNoDeletions(store);
  });
});

describe("AI usage persistence (#16)", () => {
  /** A D1 that records every statement; `failUsage` makes the usage write throw. */
  function recordingDB(failUsage = false) {
    const stmts: Array<{ sql: string; binds: unknown[] }> = [];
    const DB = {
      prepare: (sql: string) => ({
        bind: (...binds: unknown[]) => ({
          run: async () => {
            stmts.push({ sql, binds });
            if (failUsage && sql.includes("input_tokens")) throw new Error("no such column: input_tokens");
            return {};
          },
        }),
      }),
    };
    return { DB, stmts };
  }

  function chatWithSource(aiSource: string) {
    return new Request("https://agent/chat", {
      method: "POST",
      headers: { Authorization: "Bearer tok", "X-Session-Id": "sess-1", "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "build me a timer",
        aiConfig: { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: API_KEY },
        aiSource,
      }),
    });
  }

  const usageWrite = (stmts: Array<{ sql: string; binds: unknown[] }>) => stmts.filter((s) => s.sql.includes("SET input_tokens")).at(-1);

  it("sums each step's reported usage and writes it with the funding source", async () => {
    const { state, store } = fakeState();
    const { DB, stmts } = recordingDB();
    const env = { ...fakeEnv().env, DB };
    const res = await new AgentSession(state, env).fetch(chatWithSource("grant"));
    await res.body?.cancel();
    scriptSteps(
      async (files, emit) => {
        // Anthropic-style: input and output in separate events.
        await emit({ type: "usage", data: JSON.stringify({ input: 1000, output: 0 }) });
        await emit({ type: "usage", data: JSON.stringify({ input: 0, output: 200 }) });
        files.set("web/src/App.tsx", "x");
        const call = { id: "w", name: "write_file", input: {} };
        return {
          kind: "continue",
          appended: [assistant("", [call]), { role: "tool_result", content: "", toolResults: [{ id: "w", content: "ok" }] }],
        };
      },
      async (_files, emit) => {
        await emit({ type: "usage", data: JSON.stringify({ input: 1300, output: 50 }) });
        return { kind: "final", appended: [assistant("Done.")] };
      },
    );

    await drain(new AgentSession(state, env), store);

    expect((savedSession(store) as any).tokenUsage).toEqual({ input: 2300, output: 250 });
    expect(usageWrite(stmts)?.binds).toEqual([2300, 250, "anthropic", "claude-sonnet-4-6", "grant", "sess-1"]);
  });

  it("a turn with no key still records what was tried", async () => {
    const { state, store } = fakeState();
    const { DB, stmts } = recordingDB();
    const env = { ...fakeEnv().env, DB };
    const req = new Request("https://agent/chat", {
      method: "POST",
      headers: { Authorization: "Bearer tok", "X-Session-Id": "sess-1", "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "build",
        aiConfig: { provider: "anthropic", model: "claude-sonnet-4-6" },
        aiSource: "grant_unfunded",
      }),
    });

    const res = await new AgentSession(state, env).fetch(req);

    expect(res.status).toBe(400);
    expect((savedSession(store) as any).aiSource).toBe("grant_unfunded");
    expect(usageWrite(stmts)?.binds.slice(2, 5)).toEqual(["anthropic", "claude-sonnet-4-6", "grant_unfunded"]);
  });

  it("the API key never reaches D1", async () => {
    const { state, store } = fakeState();
    const { DB, stmts } = recordingDB();
    const env = { ...fakeEnv().env, DB };
    const res = await new AgentSession(state, env).fetch(chatWithSource("browser_key"));
    await res.body?.cancel();
    scriptSteps({ kind: "final", appended: [assistant("hi")] });

    await drain(new AgentSession(state, env), store);

    expect(stmts.length).toBeGreaterThan(0);
    expect(JSON.stringify(stmts)).not.toContain(API_KEY);
  });

  it("a failing usage write never breaks chat or the transcript sync", async () => {
    const { state, store } = fakeState();
    const { DB, stmts } = recordingDB(true);
    const env = { ...fakeEnv().env, DB };
    const res = await new AgentSession(state, env).fetch(chatWithSource("grant"));
    await res.body?.cancel();
    scriptSteps({ kind: "final", appended: [assistant("Done — still fine.")] });

    await drain(new AgentSession(state, env), store);

    expect(store.has("pendingTurn")).toBe(false);
    expect((savedSession(store) as any).messages.at(-1).content).toBe("Done — still fine.");
    expect(stmts.some((s) => s.sql.includes("SET messages = ?"))).toBe(true);
  });
});

describe("connected starter session selection (#368)", () => {
  it.each(["body", "header", "mixed"])("persists the preset from %s and preserves customized files after eviction", async (via) => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const original = chatRequest();
    const body = (await original.json()) as Record<string, unknown>;
    body.archetype = "tracker";
    if (via !== "header") body.preset = "connected";
    const headers = new Headers(original.headers);
    if (via === "header") headers.set("X-App-Preset", "connected");
    if (via === "mixed") headers.set("X-App-Archetype", "tracker");
    const res = await new AgentSession(state, env).fetch(
      new Request(original.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
    await res.body?.cancel();
    const saved = savedSession(store) as any;
    expect(saved.preset).toBe("connected");
    expect(saved.archetype).toBe("tracker");
    expect(saved.files["web/src/App.tsx"]).toContain("<ConnectedDraft app={fas} />");
    expect(saved.baselineFiles).toEqual(saved.files);
    saved.files["web/src/App.tsx"] = "// customized app";
    store.set("session", saved);
    const next = await new AgentSession(state, env).fetch(new Request("https://agent/files", { headers }));
    await next.body?.cancel();
    expect((savedSession(store) as any).files["web/src/App.tsx"]).toBe("// customized app");
  });
});

describe("durable per-prompt task history (#996)", () => {
  const headers = { Authorization: "Bearer tok", "X-Session-Id": "sess-1" };
  it("retains independent outcomes after later turns replace the event log and a cold start", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const first = await session.fetch(chatRequest(`Summarize this project ${API_KEY}`));
    await first.body?.cancel();
    scriptSteps({ kind: "final", appended: [assistant("Here is the project summary.")] });
    await drain(session, store);
    const firstId = store.get("latestTurnId") as string;
    const second = await session.fetch(chatRequest("Fix wrapping"));
    await second.body?.cancel();
    scriptSteps({ kind: "stream_error", message: `Upstream failed ${API_KEY}` });
    await drain(session, store);
    const body = (await (await new AgentSession(state, env).fetch(new Request("https://agent/history", { headers }))).json()) as any;
    expect(body.tasks).toHaveLength(2);
    expect(body.tasks[0]).toMatchObject({ id: firstId, status: "completed", result: "Here is the project summary." });
    expect(body.tasks[1]).toMatchObject({ prompt: "Fix wrapping", status: "failed" });
    expect(body.tasks.every((task: any) => task.completedAt >= task.startedAt)).toBe(true);
    expect(store.has(`turnEvents:${firstId}`)).toBe(false);
    expect(body.messages.filter((message: any) => !message.internal).every((message: any) => message.turnId)).toBe(true);
    const ledger = JSON.stringify(body.tasks);
    expect(ledger).not.toContain(API_KEY);
    expect(ledger).not.toMatch(/aiConfig|authHeader|Bearer tok|apiKey/);
    await session.fetch(new Request("https://agent/reset", { method: "POST", headers }));
    expect([...store.keys()].some((key) => key.startsWith("promptTask:"))).toBe(false);
  });
  it("a follow-up resumes a finished task under its id, with one more allowance (#1053)", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    await (await session.fetch(chatRequest("Add a dark mode"))).body?.cancel();
    scriptSteps({ kind: "final", appended: [assistant("Dark mode added.")] });
    await drain(session, store);
    const id = store.get("latestTurnId") as string;
    const followUp = (message: string, taskId: string) =>
      session.fetch(
        new Request("https://agent/chat", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ message, taskId, aiConfig: { provider: "anthropic", model: "m", apiKey: API_KEY } }),
        }),
      );
    const res = await followUp("Make the toggle bigger", id);
    expect(res.status).toBe(200);
    await res.body?.cancel();
    expect(store.get(`promptTask:${id}`)).toMatchObject({ status: "running", extended: 1 });
    scriptSteps({ kind: "final", appended: [assistant("Bigger now.")] });
    await drain(session, store);
    expect(store.get("promptTaskIds")).toEqual([id]);
    expect(store.get(`promptTask:${id}`)).toMatchObject({ status: "completed", result: "Bigger now." });
    const thread = (savedSession(store) as any).messages.filter((message: any) => message.turnId === id && message.role === "user");
    expect(thread.map((message: any) => message.content)).toEqual(["Add a dark mode", "Make the toggle bigger"]);

    // Not for a publish task, nor while another task waits on the user.
    store.set(`promptTask:${id}`, { ...(store.get(`promptTask:${id}`) as object), origin: "publish" });
    expect((await followUp("again", id)).status).toBe(400);
    store.set(`promptTask:${id}`, { ...(store.get(`promptTask:${id}`) as object), origin: "user" });
    store.set("promptTaskIds", [id, "waiting"]);
    store.set("promptTask:waiting", {
      id: "waiting",
      prompt: "Q",
      status: "needs_input",
      question: "Which?",
      startedAt: 1,
      activities: [],
      changedFiles: ["web/src/App.tsx"],
    });
    expect((await followUp("again", id)).status).toBe(409);
    expect((await followUp("again", "nope")).status).toBe(400);
  });
  it("keeps an unfinished search loop failed even when the app was already live", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const res = await session.fetch(chatRequest("Fix all wrapping"));
    await res.body?.cancel();
    const saved = savedSession(store) as any;
    saved.appId = "existing";
    saved.deployStatus = { phase: "live", appUrl: "https://existing.freeappstore.online" };
    store.set("session", saved);
    scriptSteps(
      ...Array.from({ length: 8 }, (_, i) => ({
        kind: "continue" as const,
        appended: [
          assistant("", [{ id: `search-${i}`, name: "search_files", input: { query: "missing wrapping" } }]),
          { role: "tool_result" as const, content: "", toolResults: [{ id: `search-${i}`, content: "No matches for wrapping" }] },
        ],
      })),
    );
    await drain(new AgentSession(state, env), store);
    const body = (await (await new AgentSession(state, env).fetch(new Request("https://agent/history", { headers }))).json()) as any;
    expect(body.tasks[0]).toMatchObject({ status: "failed", reason: SEARCH_PROGRESS_ERROR });
    expect(body.tasks[0].deployment).toBeUndefined();
    expect(body.deployStatus.phase).toBe("live");
  });
});

describe("per-file storage (#1032)", () => {
  const headers = { Authorization: "Bearer tok", "X-Session-Id": "sess-1" };
  const MB = 1024 * 1024;

  /** Records every key put, and refuses any one value over the real 2 MB limit. */
  function trackPuts(state: DurableObjectState) {
    const keys: string[] = [];
    const put = state.storage.put.bind(state.storage) as (k: string | Record<string, unknown>, v?: unknown) => Promise<void>;
    (state.storage as any).put = async (k: string | Record<string, unknown>, v?: unknown) => {
      for (const [key, value] of typeof k === "string" ? [[k, v] as const] : Object.entries(k)) {
        expect(JSON.stringify(value).length).toBeLessThan(2 * MB);
        keys.push(key);
      }
      return put(k, v);
    };
    return keys;
  }

  const open = (session: AgentSession) => session.fetch(new Request("https://agent/workspace", { headers }));

  it("keeps file bodies out of the session record and writes only changed files", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    await open(session);
    const record = store.get("session") as any;
    expect(record.files).toBeUndefined();
    expect(record.baselineFiles).toBeUndefined();
    expect(record.fileIndex.files).toContain("web/src/App.tsx");
    expect(typeof store.get("file:web/src/App.tsx")).toBe("string");
    expect(store.get("base:web/src/App.tsx")).toBe(store.get("file:web/src/App.tsx"));

    const puts = trackPuts(state);
    scriptSteps({ kind: "final", appended: [assistant("done")] });
    stepMock.mockImplementationOnce(async (_c, _p, files) => {
      files.set("web/src/New.tsx", "export const New = 1;");
      files.delete("web/src/index.css");
      return { kind: "final", appended: [assistant("done")] } as StepOutcome;
    });
    await (await session.fetch(chatRequest())).body?.cancel();
    await drain(session, store);

    expect(puts).toContain("file:web/src/New.tsx");
    expect(puts.filter((k) => k.startsWith("file:") || k.startsWith("base:"))).toEqual(["file:web/src/New.tsx"]);
    expect(store.has("file:web/src/index.css")).toBe(false);
    // The deleted file is still in the baseline: a deploy pushes it as a deletion.
    expect(store.has("base:web/src/index.css")).toBe(true);
    const reloaded = savedSession(store);
    const delta = computeFileDelta(new Map(Object.entries(reloaded.files)), new Map(Object.entries(reloaded.baselineFiles)));
    expect([...delta.keys()]).toEqual(["web/src/New.tsx", "web/src/index.css"]);
    expect(delta.get("web/src/index.css")).toBeNull();
  });

  it("splits a session saved with inline files into per-file keys", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    store.set("session", {
      messages: [],
      files: { "web/src/App.tsx": "// legacy draft", "README.md": "hi" },
      baselineFiles: { "web/src/App.tsx": "// base", "README.md": "hi" },
      tokenUsage: { input: 0, output: 0 },
      deployStatus: null,
      deployLog: [],
      appId: "legacy-app",
      appName: "Legacy",
      errors: [],
      ownerId: "u1",
      ownerLogin: "alice",
      tokenHash: null,
      tokenValidatedAt: null,
      sessionId: "sess-1",
    });
    const body = (await (await open(new AgentSession(state, env))).json()) as any;
    expect(body.files["web/src/App.tsx"]).toBe("// legacy draft");

    const record = store.get("session") as any;
    expect(record.files).toBeUndefined();
    expect(record.baselineFiles).toBeUndefined();
    expect(record.fileIndex).toEqual({ files: ["web/src/App.tsx", "README.md"], baseline: ["web/src/App.tsx", "README.md"] });
    expect(store.get("file:web/src/App.tsx")).toBe("// legacy draft");
    expect(store.get("base:web/src/App.tsx")).toBe("// base");
    expect(record.appId).toBe("legacy-app");

    // A fresh instance reads the split form back to the same files and baseline.
    const again = savedSession(store);
    expect(again.files).toEqual({ "web/src/App.tsx": "// legacy draft", "README.md": "hi" });
    expect(again.baselineFiles["web/src/App.tsx"]).toBe("// base");
  });

  it("persists a project well past the old 2 MB single-value limit", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    trackPuts(state);
    const session = new AgentSession(state, env);
    await open(session);
    const big = "x".repeat(400_000);
    scriptSteps({ kind: "final", appended: [assistant("done")] });
    stepMock.mockImplementationOnce(async (_c, _p, files) => {
      for (let i = 0; i < 10; i++) files.set(`web/src/big${i}.ts`, big);
      return { kind: "final", appended: [assistant("done")] } as StepOutcome;
    });
    await (await session.fetch(chatRequest())).body?.cancel();
    await drain(session, store);

    const reloaded = await new AgentSession(state, env).fetch(new Request("https://agent/workspace", { headers }));
    const files = ((await reloaded.json()) as any).files as Record<string, string>;
    expect(Object.keys(files).filter((p) => p.startsWith("web/src/big"))).toHaveLength(10);
    expect(files["web/src/big9.ts"]).toBe(big);
  });
});

describe("task threads and ask_user (#1043)", () => {
  const asks = (question: string, options: string[] = []): StepOutcome => ({
    kind: "ask",
    question,
    options,
    appended: [
      assistant("Need a decision.", [{ id: "ask-1", name: "ask_user", input: { question } }]),
      { role: "tool_result", content: "", toolResults: [{ id: "ask-1", content: "The question was shown to the user." }] },
    ],
  });
  const taskOf = (store: Map<string, unknown>, id: string) => store.get(`promptTask:${id}`) as any;
  const reply = (taskId: string, message: string) =>
    new Request("https://agent/chat", {
      method: "POST",
      headers: { Authorization: "Bearer tok", "X-Session-Id": "sess-1", "Content-Type": "application/json" },
      body: JSON.stringify({ message, taskId, aiConfig: { provider: "anthropic", model: "m", apiKey: API_KEY } }),
    });

  it("parks the task as needs_input, then the answer resumes the same task with only its own thread", async () => {
    const { state, store } = fakeState();
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);

    scriptSteps({ kind: "final", appended: [assistant("Timer added.")] });
    await (await session.fetch(chatRequest("add a timer"))).body?.cancel();
    const first = (await pendingOf(store))!.turnId;
    await drain(session, store);
    expect(taskOf(store, first)).toMatchObject({ status: "completed" });

    scriptSteps(asks("Which colour?", ["Blue", "Green"]));
    await (await session.fetch(chatRequest("restyle it"))).body?.cancel();
    const second = (await pendingOf(store))!.turnId;
    await drain(session, store);
    expect(store.has("pendingTurn")).toBe(false);
    expect(taskOf(store, second)).toMatchObject({ status: "needs_input", question: "Which colour?", options: ["Blue", "Green"] });
    expect(taskOf(store, second).completedAt).toBeDefined();

    // Answer: same task id, a new run on the same task.
    let seen: { history: Message[]; system: string } | undefined;
    stepMock.mockImplementation(async (_cfg, prepared) => {
      seen = { history: [...prepared.messages], system: prepared.systemPrompt };
      return { kind: "final", appended: [assistant("Blue it is.")] };
    });
    const res = await session.fetch(reply(second, "Blue"));
    expect(res.status).toBe(200);
    await res.body?.cancel();
    expect((await pendingOf(store))!.turnId).toBe(second);
    expect(taskOf(store, second)).toMatchObject({ status: "running" });
    expect(taskOf(store, second).question).toBeUndefined();
    await drain(session, store);

    const texts = seen!.history.map((m) => m.content);
    expect(texts).toContain("restyle it");
    expect(texts.at(-1)).toBe("Blue");
    expect(texts).not.toContain("add a timer");
    expect(texts).not.toContain("Timer added.");
    expect(seen!.system).toContain('"add a timer" (done)');
    expect(taskOf(store, second)).toMatchObject({ status: "completed", result: "Blue it is." });
    expect(taskOf(store, second).question).toBeUndefined();
    expect(
      (
        (await session
          .fetch(new Request("https://agent/history", { headers: { Authorization: "Bearer tok" } }))
          .then((r) => r.json())) as any
      ).tasks,
    ).toHaveLength(2);
  });

  it("refuses a reply to a running or unknown task; a finished one takes a follow-up (#1053)", async () => {
    const { state, store } = fakeState();
    const session = new AgentSession(state, fakeEnv().env);
    scriptSteps({ kind: "final", appended: [assistant("ok")] });
    await (await session.fetch(chatRequest())).body?.cancel();
    const id = (await pendingOf(store))!.turnId;
    expect((await session.fetch(reply(id, "hello"))).status).toBe(409); // a task runs
    await drain(session, store);
    expect((await session.fetch(reply("00000000-0000-0000-0000-000000000000", "hello"))).status).toBe(400);
    const followUp = await session.fetch(reply(id, "hello"));
    expect(followUp.status).toBe(200);
    await followUp.body?.cancel();
    expect(store.get(`promptTask:${id}`)).toMatchObject({ status: "running" });
  });

  it("keeps messages from before task threads in a task's context", async () => {
    const { state, store } = fakeState();
    const session = new AgentSession(state, fakeEnv().env);
    await session.fetch(new Request("https://agent/status", { headers: { Authorization: "Bearer tok", "X-Session-Id": "sess-1" } }));
    const saved = savedSession(store) as any;
    saved.messages = [
      { role: "user", content: "old prompt" },
      { role: "assistant", content: "old reply" },
    ];
    store.set("session", saved);
    await (await new AgentSession(state, fakeEnv().env).fetch(chatRequest("next"))).body?.cancel();
    const prepared = (await pendingOf(store))!.prepared!;
    expect(prepared.messages.map((m) => m.content)).toEqual(["old prompt", "old reply", "next"]);
  });
});

describe("orchestrator: backlog, sequential runs, failures (#1044)", () => {
  const cfg = { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: API_KEY };
  const headers = { Authorization: "Bearer tok", "X-Session-Id": "sess-1", "Content-Type": "application/json" };
  const call = (session: AgentSession, path: string, body?: unknown) =>
    session.fetch(
      new Request(`https://agent/orchestrator${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const view = async (response: Response) => (await response.json()) as any;
  const plan = (text: string, ...calls: Array<[string, Record<string, unknown>]>) =>
    plannerMock.mockResolvedValueOnce({
      text,
      calls: calls.map(([name, input], i) => ({ id: `plan-${i}`, name, input })),
      usage: { input: 20, output: 10 },
    });
  const taskOf = (store: Map<string, unknown>, id: string) => store.get(`promptTask:${id}`) as any;
  const tasksOf = (store: Map<string, unknown>) =>
    (store.get("promptTaskIds") as string[]).map((id) => store.get(`promptTask:${id}`) as any);
  const backlogOf = (store: Map<string, unknown>) => store.get("backlog") as any;
  const twoTasks: [string, Record<string, unknown>] = [
    "create_tasks",
    {
      tasks: [
        { title: "Timer", prompt: "Build a timer" },
        { title: "Alarm", prompt: "Add an alarm sound" },
      ],
    },
  ];

  beforeEach(() => plannerMock.mockReset());

  it("proposes a new app's first backlog with the cheaper model and waits for approval", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    plan("Here is a plan.", twoTasks);
    const body = await view(await call(session, "/message", { message: "A timer app with an alarm", aiConfig: cfg }));
    expect(plannerMock.mock.calls[0]![0].model).toBe("claude-haiku-4-5-20251001");
    expect(body.items.map((item: any) => item.title)).toEqual(["Timer", "Alarm"]);
    expect(body.awaitingApproval).toBe(true);
    expect(body.active).toBe(false);
    expect(body.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
    expect(stepMock).not.toHaveBeenCalled();
    expect(store.has("pendingTurn")).toBe(false);
  });

  it("uses the planner model the user picked, for that provider only", async () => {
    const { state } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    await call(session, "/settings", { provider: "anthropic", model: "claude-opus-4-6" });
    plan("ok");
    await call(session, "/message", { message: "hello", aiConfig: cfg });
    expect(plannerMock.mock.calls[0]![0].model).toBe("claude-opus-4-6");
    plan("ok");
    await call(session, "/message", { message: "hello", aiConfig: { ...cfg, provider: "openai", model: "gpt-4o" } });
    expect(plannerMock.mock.calls[1]![0].model).toBe("gpt-4o-mini");
    const cleared = await view(await call(session, "/settings", { provider: "anthropic", model: null }));
    expect(cleared.model).toBeNull();
  });

  it("after approval runs the tasks one at a time, in order, without the page", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    plan("Plan.", twoTasks);
    await call(session, "/message", { message: "A timer app", aiConfig: cfg });
    const [timer, alarm] = backlogOf(store).items;

    scriptSteps({ kind: "final", appended: [assistant("Timer built.")] }, { kind: "final", appended: [assistant("Alarm added.")] });
    const approved = await view(await call(session, "/approve", { aiConfig: cfg }));
    expect(approved.awaitingApproval).toBe(false);
    expect((await pendingOf(store))?.turnId).toBe(timer.id);
    expect(backlogOf(store).items.map((item: any) => item.id)).toEqual([alarm.id]);
    expect(stepMock).not.toHaveBeenCalled(); // one step per alarm

    await session.alarm(); // the timer task finishes; the alarm task starts by itself
    expect((await pendingOf(store))?.turnId).toBe(alarm.id);
    expect(taskOf(store, timer.id)).toMatchObject({ status: "completed", title: "Timer", origin: "orchestrator" });
    expect(stepMock).toHaveBeenCalledTimes(1); // never two tasks at once
    await drain(session, store);
    expect(tasksOf(store).map((task) => [task.title, task.status])).toEqual([
      ["Timer", "completed"],
      ["Alarm", "completed"],
    ]);
    expect(backlogOf(store).items).toEqual([]);
    // The user prompt of each task is the backlog item's prompt, as the task's own thread.
    const saved = savedSession(store);
    expect(saved.messages.filter((m: any) => m.role === "user").map((m: any) => m.content)).toEqual([
      "Build a timer",
      "Add an alarm sound",
    ]);
  });

  it("starts a later task straight away once the app already exists", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    scriptSteps({ kind: "final", appended: [assistant("First.")] });
    await (await session.fetch(chatRequest("first"))).body?.cancel();
    await drain(session, store);
    plan("On it.", ["create_tasks", { tasks: [{ title: "Footer", prompt: "Add a footer" }] }]);
    const body = await view(await call(session, "/message", { message: "add a footer", aiConfig: cfg }));
    expect(body.awaitingApproval).toBe(false);
    expect(body.active).toBe(true);
    expect((await pendingOf(store))?.message).toBe("Add a footer");
  });

  it("queues a fix first when a task fails, tries twice, then asks the user", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    await call(session, "/add", { prompt: "Build the timer", title: "Timer", aiConfig: cfg });
    await call(session, "/add", { prompt: "Add an alarm", title: "Alarm", aiConfig: cfg });
    const root = (await pendingOf(store))!.turnId;
    const failing = () => ({ kind: "stream_error", message: "Upstream failed" }) as const;
    scriptSteps(failing(), failing(), failing());

    await session.alarm(); // the task fails: a fix is queued at the front and starts before "Alarm"
    const backlog = backlogOf(store);
    let running = taskOf(store, (await pendingOf(store))!.turnId);
    expect(running).toMatchObject({ origin: "fix", attempt: 1, fixOf: root, title: "Fix: Timer" });
    expect(backlog.items.map((item: any) => item.title)).toEqual(["Alarm"]);

    await session.alarm(); // the same failure again: attempt 2
    running = taskOf(store, (await pendingOf(store))!.turnId);
    expect(running).toMatchObject({ origin: "fix", attempt: 2, fixOf: root });

    await session.alarm(); // a third failure: no third fix; the original task asks the user
    expect(taskOf(store, root)).toMatchObject({ status: "needs_input" });
    expect(taskOf(store, root).question).toContain("Timer");
    expect(taskOf(store, root).options).toEqual(["Try again", "Skip it"]);
    expect(tasksOf(store).filter((task) => task.origin === "fix")).toHaveLength(2);
    // The waiting task changed no files, so the next task goes on.
    expect((await pendingOf(store))?.message).toBe("Add an alarm");
    const messages = ((await view(await call(session, ""))) as any).messages.map((m: any) => m.content).join("\n");
    expect(messages).toContain("attempt 1 of 2");
    expect(messages).toContain("attempt 2 of 2");
    expect(messages).toContain("waits for your answer");
  });

  /** The Timer task failed three times and asks "Try again / Skip it"; the Alarm task after it has finished. */
  async function askedAfterFailures() {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    await call(session, "/add", { prompt: "Build the timer", title: "Timer", aiConfig: cfg });
    await call(session, "/add", { prompt: "Add an alarm", title: "Alarm", aiConfig: cfg });
    const root = (await pendingOf(store))!.turnId;
    const failing = () => ({ kind: "stream_error", message: "Upstream failed" }) as const;
    scriptSteps(failing(), failing(), failing(), { kind: "final", appended: [assistant("Alarm done.")] });
    await session.alarm();
    await session.alarm();
    await session.alarm();
    await session.alarm(); // the Alarm task finishes
    expect(taskOf(store, root)).toMatchObject({ status: "needs_input" });
    expect(await pendingOf(store)).toBeUndefined();
    return { session, store, root };
  }
  const chatAnswer = (session: AgentSession, taskId: string, message: string) =>
    session.fetch(new Request("https://agent/chat", { method: "POST", headers, body: JSON.stringify({ message, taskId, aiConfig: cfg }) }));

  it("Skip it on a task that kept failing ends it instead of running it again (#1059)", async () => {
    const { session, store, root } = await askedAfterFailures();
    const res = await chatAnswer(session, root, "Skip it");
    expect(res.status).toBe(200);
    expect(taskOf(store, root)).toMatchObject({ status: "interrupted", reason: "Skipped by you." });
    expect(await pendingOf(store)).toBeUndefined();
  });

  it("Try again on a task that kept failing counts its failures from zero, like the orchestrator's answer (#1059)", async () => {
    const { session, store, root } = await askedAfterFailures();
    expect(Object.keys(backlogOf(store).attempts).some((key) => key.startsWith(`${root}:`))).toBe(true);
    scriptSteps({ kind: "final", appended: [assistant("Fine now.")] });
    const res = await chatAnswer(session, root, "Try again");
    expect(res.status).toBe(200);
    expect(Object.keys(backlogOf(store).attempts).some((key) => key.startsWith(`${root}:`))).toBe(false);
  });

  it("tasks update the draft and the orchestrator publishes once the backlog is done; a failed deploy becomes a fix (#1045)", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    infraMock.mockImplementationOnce(async (_tc, ctx: any) => {
      await ctx.onDeployStatus({ phase: "error", error: "Build failed: Cannot find module 'zod'" });
      return "Deploy FAILED: Build failed: Cannot find module 'zod'";
    });
    const write = async (files: Map<string, string>): Promise<StepOutcome> => {
      files.set("web/src/App.tsx", "// timer");
      return { kind: "final", appended: [assistant("Built.")] };
    };
    scriptSteps(write);
    plannerMock.mockResolvedValueOnce({
      text: "",
      calls: [{ id: "l", name: "publish", input: { id: "timer-app", name: "Timer App", category: "utilities", description: "A timer." } }],
      usage: { input: 5, output: 5 },
    });
    await call(session, "/add", { prompt: "Build a timer", aiConfig: cfg });
    const first = (await pendingOf(store))!.turnId;
    await session.alarm(); // the task finishes; nothing else is queued, so the orchestrator publishes
    const publishing = (await pendingOf(store))!;
    expect(publishing.turnId).not.toBe(first);
    expect(publishing.publish).toBe(true);
    expect(taskOf(store, first).origin).not.toBe("publish");
    expect(infraMock).not.toHaveBeenCalled();
    scriptSteps({ kind: "final", appended: [assistant("Fixed.")] });
    await session.alarm(); // the publish runs the deploy; it fails; a fix task starts
    expect(infraMock).toHaveBeenCalledTimes(1);
    expect(infraMock.mock.calls[0]![0]).toMatchObject({
      name: "deploy",
      input: { id: "timer-app", name: "Timer App", category: "utilities", type: "standalone" },
    });
    expect(taskOf(store, publishing.turnId)).toMatchObject({ origin: "publish", status: "failed", fixOf: "publish" });
    const next = (await pendingOf(store))!;
    expect(next.message).toMatch(/^Fix the failed build\. The deploy reported:\n\nBuild failed: Cannot find module 'zod'/);
    expect(taskOf(store, next.turnId)).toMatchObject({ origin: "fix", attempt: 1, fixOf: "publish" });
  });

  it("publishes at a milestone and skips a task that changed no files (#1045)", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    (await session.fetch(chatRequest("start"))).body?.cancel();
    scriptSteps({ kind: "final", appended: [assistant("First.")] });
    infraMock.mockImplementation(async (tc, ctx: any) => {
      if (tc.name === "deploy") await ctx.onAppDeployed("my-app", "My App");
      await ctx.onDeployStatus({ phase: "live", appUrl: "https://my-app.freeappstore.online" });
      return "Deploy succeeded. Live.";
    });
    plannerMock.mockResolvedValue({ text: "", calls: [], usage: { input: 0, output: 0 } });
    await drain(session, store);
    // The first task changed no files, so nothing is published.
    expect(infraMock).not.toHaveBeenCalled();

    // A milestone task publishes before the task after it starts.
    scriptSteps(
      async (files) => {
        files.set("a.ts", "a");
        return { kind: "final", appended: [assistant("A done.")] };
      },
      { kind: "final", appended: [assistant("B done.")] },
    );
    await call(session, "/add", { prompt: "Task A", aiConfig: cfg });
    const a = (await pendingOf(store))!.turnId;
    store.set("backlog", {
      ...backlogOf(store),
      items: [{ id: crypto.randomUUID(), title: "B", prompt: "Task B", origin: "user", attempt: 1, createdAt: 1 }],
    });
    store.set(`promptTask:${a}`, { ...taskOf(store, a), milestone: true });
    await session.alarm();
    expect((await pendingOf(store))?.publish).toBe(true);
    await session.alarm();
    expect(infraMock.mock.calls[0]![0]).toMatchObject({ name: "deploy" });
    const publish = tasksOf(store).find((task) => task.origin === "publish");
    expect(publish).toMatchObject({ status: "completed" });
    expect(backlogOf(store).dirty).toBe(false);
    // After the publish the backlog goes on with task B.
    expect((await pendingOf(store))?.message).toBe("Task B");
  });

  it("the publish endpoint goes through the same path and refuses while a task runs (#1045)", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    plannerMock.mockResolvedValue({ text: "", calls: [], usage: { input: 0, output: 0 } });
    infraMock.mockResolvedValue("Deploy succeeded. Live.");
    scriptSteps({ kind: "final", appended: [assistant("Working.")] });
    await call(session, "/add", { prompt: "Build", aiConfig: cfg });
    const busy = await call(session, "/publish", { aiConfig: cfg });
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as any).error).toContain("a task is running");
    await drain(session, store);
    const body = await view(await call(session, "/publish", { aiConfig: cfg }));
    expect(body.active).toBe(true);
    await drain(session, store);
    expect(infraMock).toHaveBeenCalledTimes(1);
    expect(tasksOf(store).at(-1)).toMatchObject({ origin: "publish", title: "Publish the draft", status: "completed" });
    expect((await call(session, "/publish", { aiConfig: { ...cfg, apiKey: "" } })).status).toBe(400);
  });

  it("task agents are refused deploy and push_update, and are not offered them (#1045)", async () => {
    const { taskToolDefinitions } = await import("./tools");
    const names = taskToolDefinitions(getConfig("apps")).map((tool) => tool.name);
    expect(names).not.toContain("deploy");
    expect(names).not.toContain("push_update");
    expect(names).toContain("get_build_logs");
    const refused = await executeTool({ id: "d", name: "deploy", input: {} }, new Map(), getConfig("apps"));
    expect(refused).toMatchObject({ isError: true });
    expect(refused.content).toContain("orchestrator publishes");
  });

  it("a task at its budget waits; more budget lets it go on; the project cap holds the backlog until raised (#1045)", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const usage = {
      kind: "continue",
      appended: [
        assistant("", [{ id: "s", name: "list_files", input: {} }]),
        { role: "tool_result", content: "", toolResults: [{ id: "s", content: "ok", isError: false }] },
      ],
    } as const;
    scriptSteps(usage, usage, usage);
    await call(session, "/settings", { budget: { taskSteps: 5, projectSteps: 10 } });
    await call(session, "/add", { prompt: "Long task", title: "Long", aiConfig: cfg });
    await call(session, "/add", { prompt: "Next task", title: "Next", aiConfig: cfg });
    const id = (await pendingOf(store))!.turnId;
    stepMock.mockImplementation(async () => usage);
    await drain(session, store);
    expect(taskOf(store, id)).toMatchObject({ status: "needs_input", budgetStop: true, steps: 5 });
    expect(taskOf(store, id).question).toContain("step budget (5 of 5 model steps)");
    // The waiting task changed no files, so the backlog goes on: Next runs 5 steps and stops too.
    await drain(session, store);
    const next = tasksOf(store).find((task) => task.title === "Next");
    expect(next).toMatchObject({ status: "needs_input", steps: 5 });

    // The project has used 10 of 10 steps: answering gives the task more budget but the next task is held.
    const view1 = await view(await call(session, ""));
    expect(view1.budget).toMatchObject({ project: { steps: 10 }, paused: true, settings: { taskSteps: 5, projectSteps: 10 } });
    await call(session, "/add", { prompt: "Held task", title: "Held", aiConfig: cfg });
    expect(store.has("pendingTurn")).toBe(false);
    const chat = ((await view(await call(session, ""))) as any).messages.map((m: any) => m.content).join("\n");
    expect(chat).toContain("paused the backlog");
    expect(chat.match(/paused the backlog/g)).toHaveLength(1);

    // Raising the project budget starts the held task.
    stepMock.mockImplementation(async () => ({ kind: "final", appended: [assistant("Held done.")] }));
    const raised = await view(await call(session, "/settings", { budget: { projectSteps: 100 }, aiConfig: cfg }));
    expect(raised.budget.paused).toBe(false);
    expect((await pendingOf(store))?.message).toBe("Held task");
    await drain(session, store);

    // Answering the first task's stop gives it one more allowance and the answer resumes it.
    stepMock.mockImplementation(async () => ({ kind: "final", appended: [assistant("All done.")] }));
    const answer = await session.fetch(
      new Request("https://agent/chat", {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "Continue with more budget", taskId: id, aiConfig: cfg }),
      }),
    );
    await answer.body?.cancel();
    expect(taskOf(store, id)).toMatchObject({ status: "running", extended: 1 });
    expect(taskOf(store, id).budgetStop).toBeUndefined();
    await drain(session, store);
    expect(taskOf(store, id)).toMatchObject({ status: "completed", extended: 1 });
  });

  it("Skip this task ends a task that stopped at its budget and the backlog goes on (#1058)", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    stepMock.mockImplementation(async (_cfg, _prepared, files: Map<string, string>) => {
      files.set("web/src/Big.tsx", "// big"); // so the waiting task holds the backlog
      return {
        kind: "continue",
        appended: [
          assistant("", [{ id: "s", name: "list_files", input: {} }]),
          { role: "tool_result", content: "", toolResults: [{ id: "s", content: "ok", isError: false }] },
        ],
      } as StepOutcome;
    });
    await call(session, "/settings", { budget: { taskSteps: 5, projectSteps: 100 }, aiConfig: cfg });
    await call(session, "/add", { prompt: "Big job", title: "Big", aiConfig: cfg });
    await drain(session, store);
    const id = tasksOf(store)[0].id;
    expect(taskOf(store, id)).toMatchObject({ status: "needs_input", budgetStop: true });
    await call(session, "/add", { prompt: "Small job", title: "Small", aiConfig: cfg });

    stepMock.mockImplementation(async () => ({ kind: "final", appended: [assistant("Small done.")] }));
    const res = await session.fetch(
      new Request("https://agent/chat", {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "Skip this task", taskId: id, aiConfig: cfg }),
      }),
    );
    expect(res.status).toBe(200);
    expect(taskOf(store, id)).toMatchObject({ status: "interrupted", reason: "Skipped by you." });
    expect(taskOf(store, id).extended).toBeUndefined();
    expect((await pendingOf(store))?.message).toBe("Small job");
  });

  it("does not start a task while one waits for its answer, unless it changed no files or the user said so", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const asking =
      (withFile: boolean) =>
      async (files: Map<string, string>): Promise<StepOutcome> => {
        if (withFile) files.set("web/src/Colour.tsx", "// colour");
        return {
          kind: "ask",
          appended: [
            assistant("Need a decision.", [{ id: "ask-1", name: "ask_user", input: { question: "Which colour?" } }]),
            { role: "tool_result", content: "", toolResults: [{ id: "ask-1", content: "shown" }] },
          ],
          question: "Which colour?",
          options: [],
        };
      };
    scriptSteps(asking(true));
    await call(session, "/add", { prompt: "Restyle", aiConfig: cfg });
    await drain(session, store);
    const waitingId = tasksOf(store)[0].id;
    expect(taskOf(store, waitingId)).toMatchObject({ status: "needs_input" });
    expect(taskOf(store, waitingId).changedFiles).toEqual(["web/src/Colour.tsx"]);

    // The backlog holds: the next task is queued, not started, and a direct prompt is refused.
    const added = await view(await call(session, "/add", { prompt: "Add a footer", aiConfig: cfg }));
    expect(added.items).toHaveLength(1);
    expect(added.waiting).toEqual([waitingId]);
    expect(store.has("pendingTurn")).toBe(false);
    const direct = await session.fetch(chatRequest("start something else"));
    expect(direct.status).toBe(409);
    expect(((await direct.json()) as any).taskId).toBe(waitingId);

    // Told to carry on, the orchestrator lets the backlog run past it.
    scriptSteps({ kind: "final", appended: [assistant("Footer added.")] });
    plan("Carrying on.", ["proceed_while_waiting", {}]);
    await call(session, "/message", { message: "go ahead without it", aiConfig: cfg });
    expect((await pendingOf(store))?.message).toBe("Add a footer");
    await drain(session, store);
    expect(taskOf(store, waitingId)).toMatchObject({ status: "needs_input" });
  });

  it("goes on past a waiting task that changed no files", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    scriptSteps(
      async () => ({
        kind: "ask",
        appended: [
          assistant("?", [{ id: "a", name: "ask_user", input: { question: "Which?" } }]),
          { role: "tool_result", content: "", toolResults: [{ id: "a", content: "shown" }] },
        ],
        question: "Which?",
        options: [],
      }),
      { kind: "final", appended: [assistant("Done.")] },
    );
    await call(session, "/add", { prompt: "First", aiConfig: cfg });
    await call(session, "/add", { prompt: "Second", aiConfig: cfg });
    await drain(session, store);
    expect(tasksOf(store).map((task) => task.status)).toEqual(["needs_input", "completed"]);
  });

  it("lets the user reorder only the upcoming tasks and approve a proposal, and refuses a started task", async () => {
    const { state, store } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    plan("Plan.", [
      "create_tasks",
      {
        tasks: [
          { title: "A", prompt: "a" },
          { title: "B", prompt: "b" },
          { title: "C", prompt: "c" },
        ],
      },
    ]);
    const proposed = await view(await call(session, "/message", { message: "an app", aiConfig: cfg }));
    const [a, b, c] = proposed.items;
    const reordered = await view(await call(session, "/reorder", { order: [c.id, a.id] }));
    expect(reordered.items.map((item: any) => item.title)).toEqual(["C", "A", "B"]);
    const edited = await view(await call(session, "/update", { id: b.id, prompt: "b but better" }));
    expect(edited.items[2].prompt).toBe("b but better");
    const removed = await view(await call(session, "/remove", { id: a.id }));
    expect(removed.items.map((item: any) => item.title)).toEqual(["C", "B"]);
    expect(removed.awaitingApproval).toBe(true);
    expect((await call(session, "/remove", { id: a.id })).status).toBe(404);

    scriptSteps({ kind: "final", appended: [assistant("C done.")] });
    await call(session, "/approve", { aiConfig: cfg });
    expect((await pendingOf(store))?.turnId).toBe(c.id);
    // C has started: it is no longer in the backlog and cannot be moved back.
    const after = await view(await call(session, "/reorder", { order: [c.id, b.id] }));
    expect(after.items.map((item: any) => item.title)).toEqual(["B"]);
  });

  it("still adds the user's message as one task when the planner model fails", async () => {
    const { state } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    plannerMock.mockResolvedValue({ text: "", calls: [], usage: { input: 0, output: 0 }, error: `Anthropic API error 404: ${API_KEY}` });
    const body = await view(await call(session, "/message", { message: "Make me a todo list", aiConfig: cfg }));
    expect(plannerMock).toHaveBeenCalledTimes(2); // the cheaper model, then the task model
    expect(plannerMock.mock.calls[1]![0].model).toBe("claude-sonnet-4-6");
    expect(body.items.map((item: any) => item.prompt)).toEqual(["Make me a todo list"]);
    expect(JSON.stringify(body)).not.toContain(API_KEY);
  });

  it("rejects a message without a key and keeps old sessions' history working", async () => {
    const { state } = fakeState({ chain: true });
    const { env } = fakeEnv();
    const session = new AgentSession(state, env);
    const noKey = await call(session, "/message", { message: "hi", aiConfig: { ...cfg, apiKey: "" } });
    expect(noKey.status).toBe(400);
    const history = (await (await session.fetch(new Request("https://agent/history", { headers }))).json()) as any;
    expect(history.orchestrator).toMatchObject({ items: [], awaitingApproval: false, active: false });
  });
});

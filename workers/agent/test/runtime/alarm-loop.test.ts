// The alarm-driven build loop (#41, epic #38) on a REAL Durable Object in
// workerd: real SQLite storage, real alarms, real D1. #41 was only tested
// against a mock DurableObjectState; this proves it survives what it exists
// for — the client leaving, the object being evicted between steps, the model
// failing, and a step hanging. The model is the scripted Anthropic stand-in in
// vitest.runtime.ts; everything else is the production code path.

import { runDurableObjectAlarm, runInDurableObject, evictDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { storedSession } from "./session-files";

const ALICE = { Authorization: "Bearer alice-session" };

type Pending = { turnId: string; heartbeat: number; phase: string } | undefined;

function stubFor(sessionId: string) {
  return env.SESSION.get(env.SESSION.idFromName(sessionId));
}

/** Start a turn the way the builder does, then close the tab straight away. */
async function startTurnAndLeave(sessionId: string, message: string, { orchestrate = false } = {}) {
  // These tests follow one turn. A failed turn would queue a fix and start it (#1044), and a finished one that changed
  // files is published (#1045), so the backlog waits for approval unless the test follows the orchestrator.
  await runInDurableObject(stubFor(sessionId), (_instance, state) =>
    state.storage.put("backlog", { items: [], awaitingApproval: !orchestrate, approved: orchestrate, attempts: {}, proceed: [], dirty: false }),
  );
  await env.DB.prepare("INSERT OR IGNORE INTO agent_sessions (session_id, user_id, name) VALUES (?, 'gh:1', 'New App')").bind(sessionId).run();
  const res = await exports.default.fetch(
    new Request(`https://agent.freeappstore.online/session/${sessionId}/chat`, {
      method: "POST",
      headers: { ...ALICE, "Content-Type": "application/json" },
      body: JSON.stringify({ message, aiConfig: { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "sk-test" } }),
    }),
  );
  expect(res.status).toBe(200);
  await res.body?.cancel(); // nobody is listening from here on
}

const pendingOf = (sessionId: string) =>
  runInDurableObject(stubFor(sessionId), (_instance, state) => state.storage.get<Pending>("pendingTurn"));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Observes the scripted provider rather than assuming the first SSE event is model progress. */
async function waitForHeldModel(script: string) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const response = await fetch(`https://control.test/held?script=${encodeURIComponent(script)}`);
    if (((await response.json()) as { held: number }).held === 1) return;
    await sleep(20);
  }
  throw new Error(`The alarm did not reach its held model request: ${script}`);
}

async function releaseHeldModel(script: string) {
  const response = await fetch(`https://control.test/release?script=${encodeURIComponent(script)}`);
  return ((await response.json()) as { released: number }).released;
}

/** Read the turn and alarm state from the object's own storage. */
const doState = (sessionId: string) =>
  runInDurableObject(stubFor(sessionId), async (_i, state) => ({
    pending: await state.storage.get<NonNullable<Pending>>("pendingTurn"),
    alarm: await state.storage.getAlarm(),
  }));

/**
 * Wait for the turn to finish. Alarms fire by themselves in workerd; a due
 * alarm is nudged so tests don't sit out the step delay. With `evictBetween`,
 * the object is evicted every time it's parked between steps (alarm
 * scheduled, nothing in flight), so each step starts on a fresh instance.
 */
async function waitForTurnEnd(sessionId: string, { evictBetween = false, timeoutMs = 6000 } = {}) {
  let evictions = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { pending, alarm } = await doState(sessionId);
    if (!pending) return { evictions };
    if (alarm !== null) {
      if (evictBetween) {
        await evictDurableObject(stubFor(sessionId));
        evictions++;
      }
      await runDurableObjectAlarm(stubFor(sessionId));
    } else {
      await sleep(20);
    }
  }
  throw new Error(`turn ${sessionId} did not finish`);
}

async function sessionRow(sessionId: string) {
  return env.DB.prepare("SELECT messages, errors, input_tokens, output_tokens, ai_source FROM agent_sessions WHERE session_id = ?")
    .bind(sessionId)
    .first<{ messages: string; errors: string | null; input_tokens: number; output_tokens: number; ai_source: string }>();
}

async function history(sessionId: string) {
  const res = await exports.default.fetch(new Request(`https://agent.freeappstore.online/session/${sessionId}/history`, { headers: ALICE }));
  return (await res.json()) as {
    tasks: Array<{ id: string; status: string; origin?: string; reason?: string; completedAt?: number }>;
    messages: Array<{
      role: string;
      content: string;
      toolCalls?: Array<{ id: string; name: string }>;
      toolResults?: Array<{ id: string; content: string; isError: boolean }>;
    }>;
  };
}

describe("alarm loop on a real Durable Object (#41)", () => {
  it("continues an unfinished announcement after scaffold writes, including across eviction (#980)", async () => {
    const id = "alarm-premature";
    await startTurnAndLeave(id, "premature dictionary build");
    await waitForTurnEnd(id, { evictBetween: true });
    const files = await runInDurableObject(stubFor(id), async (_i, state) => (await storedSession<{ files: Record<string, string> }>(state.storage))?.files);
    expect(files?.["web/src/dictionary.ts"]).toContain("hello");
    const messages = (await history(id)).messages;
    expect(messages.at(-1)?.content).toBe("Done — finished the dictionary.");
    expect(messages.filter((message) => message.role === "user")).toHaveLength(2); // public history marks the internal nudge
    expect(JSON.parse((await sessionRow(id))!.errors ?? "[]")).toEqual([]);
  });

  it("bounds narrative recovery to one attempt and persists a visible incomplete result (#980)", async () => {
    const id = "alarm-premature-stubborn";
    await startTurnAndLeave(id, "premature stubborn dictionary build");
    await waitForTurnEnd(id);
    expect((await history(id)).messages.at(-1)?.content).toContain("stopped before completing");
    const row = (await sessionRow(id))!;
    expect(JSON.parse(row.errors ?? "[]")).toContainEqual(expect.objectContaining({ source: "agent-incomplete" }));
    expect(row.output_tokens).toBe(60); // write + premature final + one recovery
  });

  it("records an interrupted provider EOF instead of silently finishing (#980)", async () => {
    const id = "alarm-truncated";
    await startTurnAndLeave(id, "truncated dictionary build");
    await waitForTurnEnd(id);
    expect((await history(id)).messages.at(-1)?.content).toContain("anthropic/incomplete-stream");
    expect(JSON.parse((await sessionRow(id))!.errors ?? "[]")).toContainEqual(expect.objectContaining({ source: "agent-stream", message: expect.stringContaining("incomplete-stream") }));
  });
  it("finishes a build with the tab closed: one step per alarm, persisted, mirrored to D1", async () => {
    await startTurnAndLeave("alarm-closed-tab", "build a timer");
    expect(await pendingOf("alarm-closed-tab")).toMatchObject({ phase: "main" });

    await waitForTurnEnd("alarm-closed-tab");

    expect(await pendingOf("alarm-closed-tab")).toBeUndefined();
    const files = await runInDurableObject(stubFor("alarm-closed-tab"), async (_i, state) => (await storedSession<{ files: Record<string, string> }>(state.storage))?.files);
    expect(files?.["web/src/App.tsx"]).toContain("Built");
    const messages = (await history("alarm-closed-tab")).messages;
    expect(messages.at(-1)).toMatchObject({ role: "assistant", content: "Done — built it." });
    expect(messages.find((message) => message.toolCalls?.length)).toMatchObject({
      role: "assistant",
      toolCalls: [{ id: "tu_1", name: "write_file" }],
    });
    expect(messages.find((message) => message.role === "tool_result")).toMatchObject({
      content: "",
      toolResults: [{ id: "tu_1", isError: false }],
    });

    const row = await sessionRow("alarm-closed-tab");
    expect(JSON.parse(row!.messages).at(-1).content).toBe("Done — built it.");
    expect(row).toMatchObject({ input_tokens: 200, output_tokens: 40, ai_source: "browser_key" });
  });

  it("runs the backlog's tasks one after another through the worker route, with the tab closed (#1044)", async () => {
    const id = "alarm-backlog";
    await env.DB.prepare("INSERT OR IGNORE INTO agent_sessions (session_id, user_id, name) VALUES (?, 'gh:1', 'New App')").bind(id).run();
    for (const prompt of ["explain the timer", "explain the alarm"]) {
      const res = await exports.default.fetch(
        new Request(`https://agent.freeappstore.online/session/${id}/orchestrator/add`, {
          method: "POST",
          headers: { ...ALICE, "Content-Type": "application/json" },
          body: JSON.stringify({ prompt, aiConfig: { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "sk-test" } }),
        }),
      );
      expect(res.status).toBe(200);
    }
    const deadline = Date.now() + 8000;
    let tasks = (await history(id)).tasks;
    while (Date.now() < deadline && !(tasks.length === 2 && tasks.every((task) => task.status === "completed"))) {
      const { alarm } = await doState(id);
      if (alarm !== null) await runDurableObjectAlarm(stubFor(id));
      else await sleep(20);
      tasks = (await history(id)).tasks;
    }
    expect(tasks.map((task) => task.status)).toEqual(["completed", "completed"]);
    const view = (await (await exports.default.fetch(new Request(`https://agent.freeappstore.online/session/${id}/orchestrator`, { headers: ALICE }))).json()) as {
      items: unknown[];
      active: boolean;
    };
    expect(view).toMatchObject({ items: [], active: false });
  });

  it("holds the backlog while paused and runs it after resume (#1049)", async () => {
    const id = "alarm-paused";
    await env.DB.prepare("INSERT OR IGNORE INTO agent_sessions (session_id, user_id, name) VALUES (?, 'gh:1', 'New App')").bind(id).run();
    const aiConfig = { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "sk-test" };
    const post = (path: string, body: unknown) =>
      exports.default.fetch(
        new Request(`https://agent.freeappstore.online/session/${id}/orchestrator${path}`, {
          method: "POST",
          headers: { ...ALICE, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const paused = await post("/pause", {});
    expect(await paused.json()).toMatchObject({ paused: true });
    const added = await post("/add", { prompt: "explain the timer", aiConfig });
    expect(await added.json()).toMatchObject({ paused: true, active: false, items: [{ prompt: "explain the timer" }] });
    await sleep(300);
    expect(await pendingOf(id)).toBeUndefined();
    expect((await history(id)).tasks).toEqual([]);

    const resumed = await post("/resume", { aiConfig });
    expect(await resumed.json()).toMatchObject({ paused: false, active: true });
    await waitForTurnEnd(id);
    expect((await history(id)).tasks.map((task) => task.status)).toEqual(["completed"]);
  });

  it("resumes from storage when the object is evicted between every step", async () => {
    await startTurnAndLeave("alarm-evicted", "build a timer");

    const { evictions } = await waitForTurnEnd("alarm-evicted", { evictBetween: true });

    expect(evictions).toBeGreaterThanOrEqual(1);
    expect(await pendingOf("alarm-evicted")).toBeUndefined();
    expect((await history("alarm-evicted")).messages.at(-1)?.content).toBe("Done — built it.");
  });

  it("ends a turn the model fails, records why in D1, and frees the session", async () => {
    await startTurnAndLeave("alarm-overloaded", "overloaded please");

    await waitForTurnEnd("alarm-overloaded");

    expect(await pendingOf("alarm-overloaded")).toBeUndefined();
    const errors = JSON.parse((await sessionRow("alarm-overloaded"))!.errors ?? "[]") as Array<{ source: string; message: string }>;
    expect(errors.some((e) => e.source === "agent-stream" && /529|overloaded/i.test(e.message))).toBe(true);

    // Not left locked: the next turn is accepted.
    await startTurnAndLeave("alarm-overloaded", "build a timer");
    expect(await pendingOf("alarm-overloaded")).toMatchObject({ phase: "main" });
  });

  it("marks a persisted turn stalled after a simulated crash during an in-flight model step", async () => {
    const id = "alarm-stalled";
    const script = "hold stalled build";
    try {
      await startTurnAndLeave(id, script);
      await waitForHeldModel(script);
      // Capture the exact durable crash point while the provider is blocked.
      const snapshot = await runInDurableObject(stubFor(id), async (_i, state) => {
        const pending = (await state.storage.get<NonNullable<Pending>>("pendingTurn"))!;
        return {
          pending,
          session: await state.storage.get("session"),
          task: await state.storage.get(`promptTask:${pending.turnId}`),
          log: await state.storage.get(`turnEvents:${pending.turnId}`),
        };
      });
      expect(snapshot.task).toMatchObject({ id: snapshot.pending.turnId, status: "running" });
      // The test pool's eviction is graceful: finish its held I/O before evicting,
      // then restore the captured storage snapshot to simulate an abrupt crash.
      expect(await releaseHeldModel(script)).toBe(1);
      await waitForTurnEnd(id);
      await evictDurableObject(stubFor(id));
      const staleHeartbeat = Date.now() - 60 * 60 * 1000;
      await runInDurableObject(stubFor(id), async (_i, state) => {
        await state.storage.put("session", snapshot.session);
        await state.storage.put("pendingTurn", { ...snapshot.pending, heartbeat: staleHeartbeat });
        await state.storage.put(`promptTask:${snapshot.pending.turnId}`, snapshot.task);
        await state.storage.put(`turnEvents:${snapshot.pending.turnId}`, snapshot.log);
        await state.storage.setAlarm(Date.now() + 60_000);
      });
      await evictDurableObject(stubFor(id));
      expect(await pendingOf(id)).toMatchObject({ phase: "main", heartbeat: staleHeartbeat });
      const before = await history(id);
      expect(before.messages.at(-1)?.content).toBe(script);
      expect(before.tasks).toContainEqual(expect.objectContaining({ id: snapshot.pending.turnId, status: "running" }));
      await runDurableObjectAlarm(stubFor(id));

      expect(await pendingOf(id)).toBeUndefined();
      const errors = JSON.parse((await sessionRow(id))!.errors ?? "[]") as Array<{ source: string; message: string }>;
      expect(errors.at(-1)).toMatchObject({ source: "alarm" });
      expect(errors.at(-1)?.message).toMatch(/stalled/i);
      const after = await history(id);
      expect(after.messages.at(-1)?.content).toMatch(/^Error: Build stalled/);
      expect(after.tasks).toContainEqual(expect.objectContaining({ id: snapshot.pending.turnId, status: "interrupted", reason: expect.stringMatching(/stalled/i), completedAt: expect.any(Number) }));
    } finally {
      await releaseHeldModel(script);
    }
  });

  it("refuses a second turn while one is in flight, with Retry-After", async () => {
    const script = "hold busy build";
    try {
      await startTurnAndLeave("alarm-busy", script);
      await waitForHeldModel(script);
      const second = await exports.default.fetch(
        new Request("https://agent.freeappstore.online/session/alarm-busy/chat", {
          method: "POST",
          headers: { ...ALICE, "Content-Type": "application/json" },
          body: JSON.stringify({ message: "again", aiConfig: { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "sk-test" } }),
        }),
      );
      expect(second.status).toBe(409);
      expect(second.headers.get("Retry-After")).toBeTruthy();
      expect(await releaseHeldModel(script), "only this test's model request is released").toBe(1);
      await waitForTurnEnd("alarm-busy");
    } finally {
      await releaseHeldModel(script);
    }
  });
});

/** One `/live` read for the session's latest turn, parsed into SSE events. */
async function live(sessionId: string, lastEventId?: string) {
  const headers: Record<string, string> = { ...ALICE };
  if (lastEventId !== undefined) headers["Last-Event-ID"] = lastEventId;
  const res = await exports.default.fetch(new Request(`https://agent.freeappstore.online/session/${sessionId}/live`, { headers }));
  expect(res.status).toBe(200);
  const text = await res.text(); // the relay closes once the turn has ended
  const events = text
    .split("\n\n")
    .filter((block) => block.includes("data:"))
    .map((block) => {
      const id = Number(/^id: (\d+)$/m.exec(block)?.[1]);
      const data = JSON.parse(/^data: (.*)$/m.exec(block)![1]) as { type: string; data: string };
      return { id, ...data };
    });
  return { events, lastEventIdHeader: res.headers.get("Last-Event-ID") };
}

describe("deploy turn on a real Durable Object (#38)", () => {
  /** Wait until the orchestrator's publish task (a task of its own) has finished. */
  async function waitForPublish(id: string, count: number, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { alarm, pending } = await doState(id);
      const done = (await history(id)).tasks.filter((task) => task.status === "completed" && task.origin === "publish");
      if (done.length >= count && !pending) return;
      if (alarm !== null) await runDurableObjectAlarm(stubFor(id));
      else await sleep(20);
    }
    throw new Error(`publish ${count} of ${id} did not finish`);
  }

  it(
    "a task updates the draft, then the orchestrator publishes: push_update, CI poll and deploy status in the live stream (#1045)",
    async () => {
      const id = "deploy-turn";
      await env.DB.prepare("INSERT OR IGNORE INTO apps (id, owner_login, created_at) VALUES ('dict', 'alice', 0)").run();
      // Open the existing app first (#12), so the session is bound to it and push_update is the right tool.
      const imported = await exports.default.fetch(
        new Request(`https://agent.freeappstore.online/session/${id}/import`, {
          method: "POST",
          headers: { ...ALICE, "Content-Type": "application/json" },
          body: JSON.stringify({ appId: "dict" }),
        }),
      );
      expect(imported.status).toBe(200);

      await startTurnAndLeave(id, "update the title", { orchestrate: true });
      // push_update polls GitHub Actions after an 8s pause (DEPLOY_POLL_INTERVAL_MS).
      await waitForPublish(id, 1, 25_000);

      // The task only updated the draft; the publish ran as its own task and turn.
      const tasks = (await history(id)).tasks;
      expect(tasks.map((task) => [task.origin ?? "user", task.status])).toEqual([
        ["user", "completed"],
        ["publish", "completed"],
      ]);
      const { events } = await live(id);
      const types = events.map((e) => e.type);
      const phases = events.filter((e) => e.type === "deploy_status").map((e) => (JSON.parse(e.data) as { phase: string }).phase);
      expect(phases).toEqual(["pushing", "building", "live"]);
      expect(events.filter((event) => event.type === "tool_result").map((event) => JSON.parse(event.data))).toContainEqual(
        expect.objectContaining({ tool: "push_update", isError: false, phase: "completed", input: { id: "dict" } }),
      );
      expect(types.at(-1)).toBe("done");
      expect(types).not.toContain("error");
      expect((await history(id)).messages.at(-1)).toMatchObject({ role: "assistant", content: expect.stringContaining("LIVE at https://dict.freeappstore.online") });

      // The deploy outcome is durable, and no LLM-phase failure was recorded.
      const row = await env.DB.prepare("SELECT deploy_state, errors FROM agent_sessions WHERE session_id = ?")
        .bind(id)
        .first<{ deploy_state: string; errors: string | null }>();
      expect(JSON.parse(row!.deploy_state)).toEqual({ phase: "live", appUrl: "https://dict.freeappstore.online" });
      const errors = JSON.parse(row!.errors ?? "[]") as Array<{ source: string }>;
      expect(errors.filter((e) => ["agent-empty", "agent-stream", "deploy"].includes(e.source))).toEqual([]);

      // What was pushed is now the baseline, so the next push sends only newer edits.
      const saved = await runInDurableObject(stubFor(id), (_i, state) =>
        storedSession(state.storage),
      );
      expect(saved?.files["web/src/App.tsx"]).toContain("Updated title");
      expect(saved?.baselineFiles).toEqual(saved?.files);

      // The Publish draft button takes the same path; with nothing newer the push is skipped, not re-built.
      const pressed = await exports.default.fetch(
        new Request(`https://agent.freeappstore.online/session/${id}/orchestrator/publish`, {
          method: "POST",
          headers: { ...ALICE, "Content-Type": "application/json" },
          body: JSON.stringify({ aiConfig: { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "sk-test" } }),
        }),
      );
      expect(pressed.status).toBe(200);
      await waitForPublish(id, 2, 25_000);
      const second = await live(id);
      const secondPhases = second.events
        .filter((e) => e.type === "deploy_status")
        .map((e) => (JSON.parse(e.data) as { phase: string }).phase);
      expect(secondPhases).toEqual(["pushing", "live"]);
      expect(second.events.at(-1)?.type).toBe("done");
    },
    60_000,
  );
});

describe("stream replay from Last-Event-ID on a real Durable Object (#38)", () => {
  it("replays only the events after the one the client last saw", async () => {
    const id = "replay-turn";
    await startTurnAndLeave(id, "build a timer");
    await waitForTurnEnd(id);

    const full = await live(id);
    const ids = full.events.map((e) => e.id);
    expect(ids.length).toBeGreaterThan(2);
    expect(ids).toEqual(ids.map((_, i) => i + 1)); // 1..n, in order
    expect(full.events.at(-1)?.type).toBe("done");
    expect(full.lastEventIdHeader).toBe(String(ids.length));

    // Reconnecting after event 1: everything from 2 on, nothing repeated.
    const resumed = await live(id, "1");
    expect(resumed.events.map((e) => e.id)).toEqual(ids.slice(1));
    expect(resumed.events).toEqual(full.events.slice(1));

    // Reconnecting after the last event: nothing to replay.
    expect((await live(id, String(ids.length))).events).toEqual([]);

    // A header that isn't an event ID replays from the start rather than skipping.
    expect((await live(id, "garbage")).events.map((e) => e.id)).toEqual(ids);
  });
});

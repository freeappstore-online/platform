// #1048: commits pushed to the app's repo outside the builder (the owner's machine, the app's CI bot)
// must never be overwritten by the session's stale files. AgentSession runs for real against a faked
// GitHub that keeps a commit log; the model and the infra tools are scripted.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StepOutcome } from "./agent";
import { runAgentStep } from "./agent";
import { fakeKv, savedSession } from "./fake-storage";
import { executeInfraTool } from "./infra-exec";
import { runOrchestratorModel } from "./orchestrator-model";
import type { Message } from "./providers/types";
import { REPO_MOVED_PREFIX } from "./repo-sync";
import { AgentSession, type PendingTurn } from "./session";

vi.mock("./agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent")>();
  return { ...actual, runAgentStep: vi.fn() };
});
vi.mock("./infra-exec", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./infra-exec")>();
  return { ...actual, executeInfraTool: vi.fn() };
});
vi.mock("./orchestrator-model", () => ({ runOrchestratorModel: vi.fn() }));

const stepMock = vi.mocked(runAgentStep);
const infraMock = vi.mocked(executeInfraTool);
const plannerMock = vi.mocked(runOrchestratorModel);

const cfg = { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "sk-test-secret-123456" };
const headers = { Authorization: "Bearer tok", "X-Session-Id": "sess-1", "Content-Type": "application/json" };
const TEXTS = "web/src/data/texts.ts";

// ── A GitHub with a commit log ──

class FakeRepo {
  files: Record<string, string>;
  head = "c0";
  private log: { sha: string; paths: string[] }[] = [{ sha: "c0", paths: [] }];
  private n = 0;
  constructor(files: Record<string, string>) {
    this.files = { ...files };
  }
  /** A commit by someone else: `null` removes a file. */
  commit(changes: Record<string, string | null>): string {
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) delete this.files[path];
      else this.files[path] = content;
    }
    this.head = `c${++this.n}`;
    this.log.push({ sha: this.head, paths: Object.keys(changes) });
    return this.head;
  }
  compare(from: string) {
    const index = this.log.findIndex((c) => c.sha === from);
    if (index < 0) return null;
    const paths = [...new Set(this.log.slice(index + 1).flatMap((c) => c.paths))];
    return {
      status: index === this.log.length - 1 ? "identical" : "ahead",
      files: paths.map((filename) => ({ filename, status: filename in this.files ? "modified" : "removed" })),
    };
  }
}

function mockGitHub(repo: FakeRepo, calls: string[] = []) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: repo.head } });
    const compare = url.match(/\/compare\/([^.]+)\.\.\.(.+)$/);
    if (compare) {
      const result = repo.compare(compare[1]!);
      return result ? Response.json(result) : new Response("{}", { status: 404 });
    }
    if (url.includes("/git/trees/main")) {
      return Response.json({ tree: Object.entries(repo.files).map(([path, content]) => ({ path, type: "blob", size: content.length })) });
    }
    const file = url.match(/\/contents\/(.+)\?ref=/);
    if (file) {
      const content = repo.files[decodeURIComponent(file[1]!)];
      return content === undefined ? new Response("", { status: 404 }) : new Response(content);
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
}

// ── The session ──

function fakeState() {
  const store = new Map<string, unknown>();
  const storage = { ...fakeKv(store), setAlarm: async () => {}, getAlarm: async () => null, deleteAlarm: async () => {} };
  return { state: { storage, waitUntil: () => {} } as unknown as DurableObjectState, store };
}

function fakeEnv() {
  const DB = {
    prepare: (sql: string) => ({
      bind: () => ({
        first: async () => (sql.includes("FROM apps WHERE id") ? { owner_login: "alice", display_name: "Lingua" } : null),
        run: async () => ({}),
      }),
    }),
  };
  const PLATFORM = {
    fetch: async () => Response.json({ id: "gh:1", login: "alice", githubLogin: "alice", roles: ["user"], aud: "console" }),
  };
  return { STORE: "apps", GITHUB_TOKEN: "gh", DB, PLATFORM } as any;
}

const call = (session: AgentSession, path: string, body?: unknown) =>
  session.fetch(
    new Request(`https://agent${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
const orch = (session: AgentSession, path: string, body?: unknown) => call(session, `/orchestrator${path}`, body);
const taskOf = (store: Map<string, unknown>, id: string) => store.get(`promptTask:${id}`) as any;
const tasksOf = (store: Map<string, unknown>) => ((store.get("promptTaskIds") as string[]) ?? []).map((id) => taskOf(store, id));
const pendingOf = (store: Map<string, unknown>) => store.get("pendingTurn") as PendingTurn | undefined;
const assistant = (content: string): Message => ({ role: "assistant", content });
const orchMessages = (store: Map<string, unknown>) =>
  ((store.get("orchMessages") as any[]) ?? []).map((m) => m.content as string).join("\n");

async function drain(session: AgentSession, store: Map<string, unknown>, cap = 50) {
  for (let n = 0; store.has("pendingTurn") && n < cap; n++) await session.alarm();
}

const REPO_AT_IMPORT = {
  [TEXTS]: "export const texts = ['old'];",
  "web/src/App.tsx": "export default () => 'app';",
  "web/public/narration.json": "{}",
  "package.json": '{"name":"lingua"}',
};

/** A session that opened the app, as the console does. A fresh AgentSession reads what the import stored. */
async function openApp(repo: FakeRepo) {
  const { state, store } = fakeState();
  const env = fakeEnv();
  const first = new AgentSession(state, env);
  const res = await call(first, "/import", { appId: "lingua" });
  expect(res.status).toBe(200);
  return { state, store, env, session: new AgentSession(state, env), repo };
}

const originalFetch = globalThis.fetch;
beforeEach(() => {
  stepMock.mockReset();
  infraMock.mockReset();
  plannerMock.mockReset();
  plannerMock.mockResolvedValue({ text: "", calls: [], usage: { input: 0, output: 0 } });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("the session records the commit it matches (#1048)", () => {
  it("an import stores the repo head it read", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { store } = await openApp(repo);
    expect(savedSession(store).repoHead).toBe("c0");
  });
});

describe("a repo that moved under the session (#1048)", () => {
  it("is re-imported before a task starts: changed, added and removed files, bot commits included, and the agent is told", async () => {
    const repo = new FakeRepo({ ...REPO_AT_IMPORT, "web/src/Old.tsx": "old" });
    mockGitHub(repo);
    const { store, session } = await openApp(repo);
    // The owner's push, and the CI bot's commit on top (a file the builder never edits).
    repo.commit({
      [TEXTS]: "export const texts = ['624 sourced texts'];",
      "web/src/SourceCredits.tsx": "credits",
      "web/src/Old.tsx": null,
    });
    repo.commit({ "web/public/narration.json": '{"voices":1}' });

    stepMock.mockImplementation(async () => ({ kind: "final", appended: [assistant("Done.")] }) as StepOutcome);
    await orch(session, "/add", { prompt: "Add a footer", aiConfig: cfg });

    const saved = savedSession(store);
    expect(saved.files[TEXTS]).toBe("export const texts = ['624 sourced texts'];");
    expect(saved.baselineFiles[TEXTS]).toBe(saved.files[TEXTS]);
    expect(saved.files["web/src/SourceCredits.tsx"]).toBe("credits");
    expect(saved.baselineFiles["web/src/SourceCredits.tsx"]).toBe("credits");
    expect(saved.files["web/src/Old.tsx"]).toBeUndefined();
    expect(saved.baselineFiles["web/src/Old.tsx"]).toBeUndefined();
    expect(saved.files["web/public/narration.json"]).toBe('{"voices":1}');
    expect(saved.repoHead).toBe("c2");
    // The user is told in the orchestrator chat; the task starts normally.
    expect(orchMessages(store)).toMatch(/repo changed outside the builder.*texts\.ts/);
    expect(pendingOf(store)?.message).toBe("Add a footer");
    await session.alarm();
    // The agent's system prompt carries the note.
    expect(stepMock.mock.calls[0]![1].systemPrompt).toContain("changed outside the builder");
  });

  it("does not touch the session when the repo has not moved", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    const calls: string[] = [];
    mockGitHub(repo, calls);
    const { store, session } = await openApp(repo);
    stepMock.mockImplementation(async () => ({ kind: "final", appended: [assistant("Done.")] }) as StepOutcome);
    await orch(session, "/add", { prompt: "Add a footer", aiConfig: cfg });
    expect(orchMessages(store)).not.toContain("outside the builder");
    expect(calls.some((url) => url.includes("/compare/"))).toBe(false);
  });

  it("holds a task in needs_input when the session has unpublished edits to a file the repo changed, and changes nothing", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { state, store, env } = await openApp(repo);
    // An earlier task left an unpublished edit to texts.ts in the draft.
    store.set(`file:${TEXTS}`, "export const texts = ['my edit'];");
    const session = new AgentSession(state, env);
    repo.commit({ [TEXTS]: "export const texts = ['624 sourced texts'];", "web/src/SourceCredits.tsx": "credits" });

    await orch(session, "/add", { prompt: "Add a footer", title: "Footer", aiConfig: cfg });

    expect(pendingOf(store)).toBeUndefined();
    expect(stepMock).not.toHaveBeenCalled();
    const [held] = tasksOf(store);
    expect(held).toMatchObject({ status: "needs_input", title: "Footer", changedFiles: [TEXTS] });
    expect(held.question).toContain(TEXTS);
    expect(held.options).toHaveLength(2);
    // Nothing was overwritten, and the repo head was not adopted.
    const saved = savedSession(store);
    expect(saved.files[TEXTS]).toBe("export const texts = ['my edit'];");
    expect(saved.baselineFiles[TEXTS]).toBe(REPO_AT_IMPORT[TEXTS]);
    expect(saved.repoHead).toBe("c0");
    expect(orchMessages(store)).toContain("Which one should win?");
    // The waiting task holds the backlog.
    await orch(session, "/add", { prompt: "Another", aiConfig: cfg });
    expect(pendingOf(store)).toBeUndefined();
  });

  it("giving up a held task drops its hold, so nothing of it is left behind", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { state, store, env } = await openApp(repo);
    store.set(`file:${TEXTS}`, "export const texts = ['my edit'];");
    const session = new AgentSession(state, env);
    repo.commit({ [TEXTS]: "export const texts = ['624 sourced texts'];" });
    await orch(session, "/add", { prompt: "Add a footer", title: "Footer", aiConfig: cfg });
    const [held] = tasksOf(store);
    expect(store.has(`repoHold:${held.id}`)).toBe(true);

    plannerMock.mockResolvedValue({
      text: "",
      calls: [{ id: "c", name: "cancel_task", input: { task_id: held.id } }],
      usage: { input: 0, output: 0 },
    });
    await orch(session, "/message", { message: "forget the footer", aiConfig: cfg });

    expect(taskOf(store, held.id).status).toBe("interrupted");
    expect(store.has(`repoHold:${held.id}`)).toBe(false);
  });

  it("'keep the repo's version' takes the repo's file and then runs the task", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { state, store, env } = await openApp(repo);
    store.set(`file:${TEXTS}`, "export const texts = ['my edit'];");
    const session = new AgentSession(state, env);
    repo.commit({ [TEXTS]: "export const texts = ['624 sourced texts'];" });
    await orch(session, "/add", { prompt: "Add a footer", aiConfig: cfg });
    const [held] = tasksOf(store);

    stepMock.mockImplementation(async () => ({ kind: "final", appended: [assistant("Done.")] }) as StepOutcome);
    const res = await call(session, "/chat", { message: held.options[0], aiConfig: cfg, taskId: held.id });
    await res.body?.cancel();

    const saved = savedSession(store);
    expect(saved.files[TEXTS]).toBe("export const texts = ['624 sourced texts'];");
    expect(saved.baselineFiles[TEXTS]).toBe(saved.files[TEXTS]);
    expect(saved.repoHead).toBe("c1");
    // The task starts from its own prompt, not the answer.
    expect(pendingOf(store)?.message).toBe("Add a footer");
    expect(store.has(`repoHold:${held.id}`)).toBe(false);
  });

  it("'overwrite the repo' keeps the draft's file and makes it the only difference from the repo", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { state, store, env } = await openApp(repo);
    store.set(`file:${TEXTS}`, "export const texts = ['my edit'];");
    const session = new AgentSession(state, env);
    repo.commit({ [TEXTS]: "export const texts = ['624 sourced texts'];", "web/src/SourceCredits.tsx": "credits" });
    await orch(session, "/add", { prompt: "Add a footer", aiConfig: cfg });
    const [held] = tasksOf(store);

    stepMock.mockImplementation(async () => ({ kind: "final", appended: [assistant("Done.")] }) as StepOutcome);
    await (await call(session, "/chat", { message: held.options[1], aiConfig: cfg, taskId: held.id })).body?.cancel();

    const saved = savedSession(store);
    expect(saved.files[TEXTS]).toBe("export const texts = ['my edit'];");
    expect(saved.baselineFiles[TEXTS]).toBe("export const texts = ['624 sourced texts'];");
    // The clean change was taken either way.
    expect(saved.files["web/src/SourceCredits.tsx"]).toBe("credits");
    expect(saved.repoHead).toBe("c1");
  });

  it("an answer that picks neither side changes nothing and asks again", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { state, store, env } = await openApp(repo);
    store.set(`file:${TEXTS}`, "export const texts = ['my edit'];");
    const session = new AgentSession(state, env);
    repo.commit({ [TEXTS]: "other" });
    await orch(session, "/add", { prompt: "Add a footer", aiConfig: cfg });
    const [held] = tasksOf(store);
    const res = await call(session, "/chat", { message: "hmm, not sure", aiConfig: cfg, taskId: held.id });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toContain("Choose one of the options");
    expect(pendingOf(store)).toBeUndefined();
    expect(taskOf(store, held.id).status).toBe("needs_input");
  });
});

describe("publishing never pushes a stale baseline (#1048)", () => {
  /** An app with a published draft: one edited file, ready to publish. */
  async function draftWithEdit(repo: FakeRepo) {
    const opened = await openApp(repo);
    opened.store.set(`file:${"web/src/App.tsx"}`, "export default () => 'edited';");
    return { ...opened, session: new AgentSession(opened.state, opened.env) };
  }

  it("syncs the draft from the repo first, so the push carries only the draft's own edits", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { store, session } = await draftWithEdit(repo);
    repo.commit({ [TEXTS]: "export const texts = ['624 sourced texts'];", "web/src/SourceCredits.tsx": "credits" });
    infraMock.mockResolvedValue("Pushed update. LIVE.");

    expect((await orch(session, "/publish", { aiConfig: cfg })).status).toBe(200);
    await drain(session, store);

    const ctx = infraMock.mock.calls[0]![1] as any;
    expect(ctx.repoHead).toBe("c1");
    // Working and baseline both hold the repo's texts.ts, so computeFileDelta leaves it out.
    expect(ctx.files.get(TEXTS)).toBe("export const texts = ['624 sourced texts'];");
    expect(ctx.baselineFiles.get(TEXTS)).toBe(ctx.files.get(TEXTS));
    expect(ctx.files.get("web/src/App.tsx")).toBe("export default () => 'edited';");
    expect(ctx.baselineFiles.get("web/src/App.tsx")).toBe(REPO_AT_IMPORT["web/src/App.tsx"]);
  });

  it("asks instead of publishing when the draft and the repo changed the same file", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { store, session } = await draftWithEdit(repo);
    repo.commit({ "web/src/App.tsx": "export default () => 'owner';" });

    const res = await orch(session, "/publish", { aiConfig: cfg });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toContain("web/src/App.tsx");
    expect(infraMock).not.toHaveBeenCalled();
    expect(pendingOf(store)).toBeUndefined();
    expect(tasksOf(store).at(-1)).toMatchObject({ origin: "publish", status: "needs_input", options: expect.any(Array) });
  });

  it("refuses to publish when the repo cannot be read", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { store, session } = await draftWithEdit(repo);
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 500 })) as typeof fetch;
    const res = await orch(session, "/publish", { aiConfig: cfg });
    expect(res.status).toBe(409);
    expect(infraMock).not.toHaveBeenCalled();
    expect(pendingOf(store)).toBeUndefined();
  });

  it("answering a held publish brings the repo's file in and publishes", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { store, session } = await draftWithEdit(repo);
    repo.commit({ "web/src/App.tsx": "export default () => 'owner';" });
    await orch(session, "/publish", { aiConfig: cfg });
    const held = tasksOf(store).at(-1);
    infraMock.mockResolvedValue("Pushed update. LIVE.");

    await (await call(session, "/chat", { message: held.options[0], aiConfig: cfg, taskId: held.id })).body?.cancel();
    expect(pendingOf(store)?.publish).toBe(true);
    await drain(session, store);
    const ctx = infraMock.mock.calls[0]![1] as any;
    expect(ctx.files.get("web/src/App.tsx")).toBe("export default () => 'owner';");
    expect(ctx.repoHead).toBe("c1");
    expect(taskOf(store, held.id).status).toBe("completed");
  });

  it("answers a held publish through the orchestrator too: that is where the console sends every publish answer", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { store, session } = await draftWithEdit(repo);
    repo.commit({ "web/src/App.tsx": "export default () => 'owner';" });
    await orch(session, "/publish", { aiConfig: cfg });
    const held = tasksOf(store).at(-1);
    infraMock.mockResolvedValue("Pushed update. LIVE.");

    const res = await orch(session, "/answer", { taskId: held.id, answer: held.options[0], aiConfig: cfg });
    expect(res.status).toBe(200);
    expect(pendingOf(store)?.publish).toBe(true);
    await drain(session, store);
    expect(taskOf(store, held.id).status).toBe("completed");
    expect(store.has(`repoHold:${held.id}`)).toBe(false);
  });

  it("records the commit a push landed, and a refused push (repo moved mid-publish) is retried against the new head, not fixed by the model", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { store, session } = await draftWithEdit(repo);
    let attempt = 0;
    infraMock.mockImplementation(async (_tc, ctx: any) => {
      attempt++;
      if (attempt === 1) {
        repo.commit({ "web/public/narration.json": '{"voices":2}' }); // the bot commits while the publish runs
        return `${REPO_MOVED_PREFIX} (or its state could not be read), so the draft was not pushed over it.`;
      }
      ctx.onRepoHead("pushed-sha");
      return "Pushed update. LIVE.";
    });

    await orch(session, "/publish", { aiConfig: cfg });
    await drain(session, store); // the first publish is refused; the second starts by itself
    await drain(session, store);

    expect(infraMock).toHaveBeenCalledTimes(2);
    expect(tasksOf(store).filter((task) => task.origin === "fix")).toHaveLength(0);
    const second = infraMock.mock.calls[1]![1] as any;
    expect(second.repoHead).toBe("c1");
    expect(second.files.get("web/public/narration.json")).toBe('{"voices":2}');
    expect(savedSession(store).repoHead).toBe("pushed-sha");
  });
});

describe("a first publish that waits for its listing", () => {
  it("does not take over a task that started while the listing was being chosen", async () => {
    const { state, store } = fakeState();
    const session = new AgentSession(state, fakeEnv());
    const running = { turnId: "running-task", phase: "main", heartbeat: Date.now() };
    plannerMock.mockImplementation(async () => {
      // The user sends a prompt while the planner picks the listing.
      store.set("pendingTurn", running);
      return { text: "", calls: [], usage: { input: 0, output: 0 } };
    });

    const res = await orch(session, "/publish", { aiConfig: cfg });

    expect(res.status).toBe(409);
    expect(store.get("pendingTurn")).toEqual(running);
    expect(tasksOf(store)).toEqual([]);
  });
});

describe("a publish that keeps failing (#1049)", () => {
  it("stops after 2 failed fixes whatever the log says, asks Try again / Stop, and resets on a good publish", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { state, store, env } = await openApp(repo);
    store.set(`file:${"web/src/App.tsx"}`, "export default () => 'edited';");
    const session = new AgentSession(state, env);
    const backlog = store.get("backlog") as Record<string, unknown> | undefined;
    store.set("backlog", {
      items: [],
      awaitingApproval: false,
      approved: true,
      attempts: {},
      proceed: [],
      paused: false,
      ...backlog,
      dirty: true,
    });
    let round = 0;
    // Every deploy fails with a different log, as a real one does.
    infraMock.mockImplementation(async () => `FAILED: build error ${"x".repeat(++round)} in web/src/File${round}.tsx`);
    stepMock.mockImplementation(async () => ({ kind: "final", appended: [assistant("Fixed.")] }) as StepOutcome);

    expect((await orch(session, "/publish", { aiConfig: cfg })).status).toBe(200);
    for (let n = 0; n < 30 && !tasksOf(store).some((task) => task.status === "needs_input"); n++) await drain(session, store);

    const all = tasksOf(store);
    expect(all.filter((task) => task.origin === "fix").map((task) => task.attempt)).toEqual([1, 2]);
    expect(all.filter((task) => task.origin === "publish")).toHaveLength(3);
    const asking = all.at(-1);
    expect(asking).toMatchObject({ origin: "publish", status: "needs_input", options: ["Try again", "Stop"] });
    expect(orchMessages(store)).toContain("still fails after 2 automatic fixes");
    expect(pendingOf(store)).toBeUndefined();

    // Stop leaves it: nothing starts.
    const stopped = await orch(session, "/answer", { taskId: asking.id, answer: "Stop", aiConfig: cfg });
    expect(stopped.status).toBe(200);
    expect(taskOf(store, asking.id).status).toBe("interrupted");
    expect(pendingOf(store)).toBeUndefined();

    // Try again after the next failure starts a publish and counts from zero; a good publish clears the root.
    infraMock.mockReset();
    infraMock.mockResolvedValue("Pushed update. LIVE.");
    expect((await orch(session, "/publish", { aiConfig: cfg })).status).toBe(200);
    await drain(session, store);
    expect(tasksOf(store).at(-1)).toMatchObject({ origin: "publish", status: "completed" });
    expect((store.get("backlog") as { attempts: object }).attempts).toEqual({});
  });

  it("asks on the publish, not on a fix task that failed itself (#1058)", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { state, store, env } = await openApp(repo);
    store.set(`file:${"web/src/App.tsx"}`, "export default () => 'edited';");
    const session = new AgentSession(state, env);
    store.set("backlog", { items: [], awaitingApproval: false, approved: true, attempts: {}, proceed: [], paused: false, dirty: true });
    infraMock.mockImplementation(async () => "FAILED: build error");
    // The fixes themselves fail: the model errors out.
    stepMock.mockImplementation(async () => ({ kind: "threw", message: "fix broke" }) as StepOutcome);

    await orch(session, "/publish", { aiConfig: cfg });
    for (let n = 0; n < 30 && !tasksOf(store).some((task) => task.status === "needs_input"); n++) await drain(session, store);

    const waiting = tasksOf(store).filter((task) => task.status === "needs_input");
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ origin: "publish", options: ["Try again", "Stop"] });
    expect(tasksOf(store).at(-1)?.origin).toBe("fix");
  });

  it("/chat passes an answer to a waiting publish on to the orchestrator (#1058)", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { state, store, env } = await openApp(repo);
    const session = new AgentSession(state, env);
    store.set("promptTaskIds", ["w1"]);
    store.set("promptTask:w1", {
      id: "w1",
      prompt: "Publish the draft",
      title: "Publish the draft",
      status: "needs_input",
      origin: "publish",
      fixOf: "publish",
      startedAt: 1,
      activities: [],
      changedFiles: [],
      question: "q",
      options: ["Try again", "Stop"],
    });
    const res = await call(session, "/chat", { message: "Stop", aiConfig: cfg, taskId: "w1" });
    expect(res.status).toBe(200);
    expect(taskOf(store, "w1").status).toBe("interrupted");
    expect(pendingOf(store)).toBeUndefined();
  });

  it("answers a waiting publish with Try again by publishing once more", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { state, store, env } = await openApp(repo);
    store.set(`file:${"web/src/App.tsx"}`, "export default () => 'edited';");
    const session = new AgentSession(state, env);
    store.set("promptTaskIds", ["w1"]);
    store.set("promptTask:w1", {
      id: "w1",
      prompt: "Publish the draft",
      title: "Publish the draft",
      status: "needs_input",
      origin: "publish",
      fixOf: "publish",
      startedAt: 1,
      activities: [],
      changedFiles: [],
      question: "q",
      options: ["Try again", "Stop"],
    });
    infraMock.mockResolvedValue("Pushed update. LIVE.");
    expect((await orch(session, "/answer", { taskId: "w1", answer: "Try again", aiConfig: cfg })).status).toBe(200);
    expect(taskOf(store, "w1").status).toBe("interrupted");
    await drain(session, store);
    expect(tasksOf(store).at(-1)).toMatchObject({ origin: "publish", status: "completed" });
    // A task that is not a waiting publish is refused.
    expect((await orch(session, "/answer", { taskId: "nope", answer: "Stop", aiConfig: cfg })).status).toBe(400);
  });

  it("pauses: a task added while paused waits, a running one finishes, and resume starts it", async () => {
    const repo = new FakeRepo(REPO_AT_IMPORT);
    mockGitHub(repo);
    const { store, session } = await openApp(repo);
    stepMock.mockImplementation(async () => ({ kind: "final", appended: [assistant("Done.")] }) as StepOutcome);
    expect(await (await orch(session, "/pause", {})).json()).toMatchObject({ paused: true });
    expect(await (await orch(session, "/add", { prompt: "Add a footer", aiConfig: cfg })).json()).toMatchObject({
      paused: true,
      items: [{}],
    });
    expect(pendingOf(store)).toBeUndefined();
    expect(await (await orch(session, "/resume", { aiConfig: cfg })).json()).toMatchObject({ paused: false, active: true });
    expect(pendingOf(store)?.message).toBe("Add a footer");
  });
});

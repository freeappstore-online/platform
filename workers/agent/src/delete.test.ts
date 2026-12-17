// #1055: POST /delete removes a draft project; never a running or published one.

import { describe, expect, it } from "vitest";
import { fakeKv } from "./fake-storage";
import { AgentSession } from "./session";

type User = { id: string; login: string; githubLogin: string; roles: string[]; aud: string };
const ALICE: User = { id: "gh:1", login: "alice", githubLogin: "alice", roles: ["user"], aud: "console" };
const MALLORY: User = { id: "gh:2", login: "mallory", githubLogin: "mallory", roles: ["user"], aud: "console" };

function setup(
  user: User,
  store: Map<string, unknown>,
  row: { app_id: string | null; deployed: number } | null = null,
  onRowRead: () => void = () => {},
) {
  const alarms = { deleted: 0 };
  const sql: string[] = [];
  const storage = {
    ...fakeKv(store),
    setAlarm: async () => {},
    getAlarm: async () => null,
    deleteAlarm: async () => {
      alarms.deleted++;
    },
  };
  const DB = {
    prepare: (q: string) => ({
      bind: () => ({
        first: async () => {
          onRowRead();
          return row;
        },
        run: async () => {
          sql.push(q);
          return { meta: { changes: 1 } };
        },
      }),
    }),
  };
  const state = { storage, waitUntil: () => {} } as unknown as DurableObjectState;
  const PLATFORM = { fetch: async () => Response.json(user) };
  const s = new AgentSession(state, { STORE: "apps", PLATFORM, DB } as never);
  const call = (path: string, method = "POST") =>
    s.fetch(new Request(`https://do${path}`, { method, headers: { "X-Session-Id": "sess-1", Authorization: `Bearer ${user.id}` } }));
  return { s, call, alarms, sql };
}

/** An owned session with some stored state, as left by a draft project. */
async function draft(row?: { app_id: string | null; deployed: number }) {
  const store = new Map<string, unknown>();
  const t = setup(ALICE, store, row ?? null);
  expect((await t.call("/status", "GET")).status).toBe(200);
  store.set("backlog", { items: [] });
  store.set("turnEvents", []);
  return { store, ...t };
}

describe("POST /delete (#1055)", () => {
  it("clears the storage, cancels the alarm and deletes the session row", async () => {
    const { store, call, alarms, sql } = await draft();
    const res = await call("/delete");
    expect(res.status).toBe(200);
    expect(store.size).toBe(0);
    expect(alarms.deleted).toBe(1);
    expect(sql.some((q) => q.startsWith("DELETE FROM agent_sessions"))).toBe(true);
  });

  it("refuses while a task is running and keeps everything", async () => {
    const { store, call, sql } = await draft();
    store.set("pendingTurn", { turnId: "t1", heartbeat: Date.now() });
    const res = await call("/delete");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/task is running/);
    expect(store.has("session")).toBe(true);
    expect(sql).toHaveLength(0);
  });

  it("refuses a project bound to a published app and keeps everything", async () => {
    const { store, call, sql } = await draft({ app_id: "timer", deployed: 1 });
    const res = await call("/delete");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/published app/);
    expect(store.has("session")).toBe(true);
    expect(sql).toHaveLength(0);
  });

  it("refuses a session whose state says it is live, even if the row does not", async () => {
    const { store } = await draft();
    const stored = store.get("session") as { deployStatus: unknown };
    stored.deployStatus = { phase: "live", appUrl: "https://x" };
    store.set("session", stored);
    expect((await setup(ALICE, store).call("/delete")).status).toBe(409);
  });

  it("is owner only, and 404s for an id that has no session", async () => {
    const { store } = await draft();
    expect((await setup(MALLORY, store).call("/delete")).status).toBe(403);
    expect(store.has("session")).toBe(true);
    expect((await setup(ALICE, new Map()).call("/delete")).status).toBe(404);
  });

  it("refuses when a task starts while the project row is being read (#1059)", async () => {
    const { store } = await draft();
    const t = setup(ALICE, store, null, () => store.set("pendingTurn", { turnId: "t1", heartbeat: Date.now() }));
    const res = await t.call("/delete");
    expect(res.status).toBe(409);
    expect(store.has("session")).toBe(true);
    expect(t.alarms.deleted).toBe(0);
  });
});

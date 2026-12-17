import { afterEach, describe, expect, it, vi } from "vitest";
import { editAgentBacklog, formatBacklog } from "./agent-backlog.js";

const sid = "12345678-1234-4123-8123-123456789abc";
const id = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
const history = {
  tasks: [
    { id: id(1), status: "completed", title: "Timer", origin: "orchestrator" },
    { id: id(2), status: "needs_input", title: "Alarm", question: "Which sound?" },
    { id: id(3), status: "failed", title: "Fix: Timer", origin: "fix", attempt: 2 },
  ],
  orchestrator: {
    items: [
      { id: id(4), title: "Footer", origin: "orchestrator" },
      { id: id(5), title: "Colours", origin: "user" },
    ],
    awaitingApproval: true,
    messages: [{ role: "assistant", content: "Here is the plan. sk-live-abcdefghijkl" }],
  },
};
const context = {
  apiBase: "https://api.test",
  agentBase: "https://agent.test",
  userId: "gh:owner",
  token: "private-token",
  safety: { env: {}, scopes: ["read", "runtime"] },
};
const binding = (fetcher: ReturnType<typeof vi.fn>) => ({ fetch: fetcher }) as unknown as Fetcher;
afterEach(() => vi.unstubAllGlobals());

describe("agent backlog (#1044)", () => {
  it("lists started tasks in time order, then the upcoming ones in run order, without secrets", () => {
    const text = formatBacklog(sid, history);
    expect(text.indexOf("Timer")).toBeLessThan(text.indexOf("1. [00000004]"));
    expect(text).toContain("[00000002] needs you: Alarm - asks: Which sound?");
    expect(text).toContain("(fix, attempt 2)");
    expect(text).toContain("1. [00000004] Footer");
    expect(text).toContain("2. [00000005] Colours");
    expect(text).toContain("Awaiting your approval");
    expect(text).not.toContain("sk-live-abcdefghijkl");
  });

  it("reorders upcoming tasks by short id after checking ownership, and refuses started ones", async () => {
    const calls: string[] = [];
    const api = vi.fn(async () => Response.json({ session: { id: sid } }));
    const agent = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url.replace(`https://agent.test/session/${sid}`, "")}`);
      if (url.endsWith("/history")) return Response.json(history);
      return Response.json({ ...history.orchestrator, items: [...history.orchestrator.items].reverse(), awaitingApproval: false });
    });
    const ok = await editAgentBacklog({ ...context, apiService: binding(api), agentService: binding(agent) }, sid, {
      action: "reorder",
      order: ["00000005", "00000004"],
    });
    expect(ok.isError).not.toBe(true);
    expect(calls).toEqual(["GET /history", "POST /orchestrator/reorder"]);
    const post = agent.mock.calls.find(([url]) => (url as string).endsWith("/reorder"))!;
    expect(JSON.parse(post[1]?.body as string)).toEqual({ order: [id(5), id(4)] });
    expect(ok.content[0].text).toContain("1. [00000005] Colours");

    const started = await editAgentBacklog({ ...context, apiService: binding(api), agentService: binding(agent) }, sid, {
      action: "reorder",
      order: ["00000001", "00000004"],
    });
    expect(started.isError).toBe(true);
    expect(agent).toHaveBeenCalledTimes(3); // no second POST
  });

  it("will not touch another account's session", async () => {
    const api = vi.fn(async () => Response.json({ session: null }));
    const agent = vi.fn();
    const result = await editAgentBacklog({ ...context, apiService: binding(api), agentService: binding(agent) }, sid, {
      action: "approve",
    });
    expect(result.isError).toBe(true);
    expect(agent).not.toHaveBeenCalled();
  });

  it("approves with the chosen provider's model", async () => {
    const api = vi.fn(async () => Response.json({ session: { id: sid } }));
    const agent = vi.fn(async (url: string, _init?: RequestInit) =>
      Response.json(url.endsWith("/history") ? history : { ...history.orchestrator, awaitingApproval: false }),
    );
    await editAgentBacklog({ ...context, apiService: binding(api), agentService: binding(agent) }, sid, {
      action: "approve",
      provider: "openai",
    });
    const post = agent.mock.calls.find(([url]) => (url as string).endsWith("/approve"))!;
    expect(JSON.parse(post[1]?.body as string)).toEqual({ aiConfig: { provider: "openai", model: "gpt-4o" } });
  });

  it("shows the budget, a task stopped at its budget, and the orchestrator's publish (#1045)", () => {
    const text = formatBacklog(sid, {
      tasks: [
        {
          id: id(1),
          status: "needs_input",
          title: "Timer",
          question: "I stopped this task because it used its step budget.",
          budgetStop: true,
        },
        { id: id(2), status: "completed", title: "Publish the draft", origin: "publish" },
      ],
      orchestrator: {
        items: [],
        budget: {
          settings: { taskSteps: 25, taskTokens: 1_500_000, projectSteps: 400, projectTokens: 10_000_000 },
          project: { steps: 400, tokens: 2_000_000 },
          task: { id: id(1), steps: 25, tokens: 900_000, stepCap: 25, tokenCap: 1_500_000 },
          paused: true,
        },
      },
    });
    expect(text).toContain("needs you: Timer - stopped at its budget: I stopped this task");
    expect(text).toContain("done: Publish the draft (publish by the orchestrator)");
    expect(text).toContain("Budget: project 400/400 steps, 2,000,000/10,000,000 tokens - REACHED, the backlog is paused");
    expect(text).toContain("Latest task: 25/25 steps, 900,000/1,500,000 tokens.");
    expect(formatBacklog(sid, { orchestrator: { items: [] } })).not.toContain("Budget:");
  });

  it("shows a paused backlog and pauses and resumes it through the orchestrator's routes (#1049)", async () => {
    expect(formatBacklog(sid, { orchestrator: { items: [], paused: true } })).toContain("PAUSED: nothing starts or publishes");
    expect(formatBacklog(sid, { orchestrator: { items: [] } })).not.toContain("PAUSED");
    const api = vi.fn(async () => Response.json({ session: { id: sid } }));
    const agent = vi.fn(async (url: string, _init?: RequestInit) =>
      Response.json(url.endsWith("/history") ? history : { ...history.orchestrator, paused: true }),
    );
    const withBinding = { ...context, apiService: binding(api), agentService: binding(agent) };
    const paused = await editAgentBacklog(withBinding, sid, { action: "pause" });
    const pause = agent.mock.calls.find(([url]) => (url as string).endsWith("/orchestrator/pause"))!;
    expect(JSON.parse(pause[1]?.body as string)).toEqual({});
    expect(paused.content[0]?.text).toContain("PAUSED");
    await editAgentBacklog(withBinding, sid, { action: "resume", provider: "openai" });
    const resume = agent.mock.calls.find(([url]) => (url as string).endsWith("/orchestrator/resume"))!;
    expect(JSON.parse(resume[1]?.body as string)).toEqual({ aiConfig: { provider: "openai", model: "gpt-4o" } });
  });

  it("publishes and changes the budget through the orchestrator's own routes", async () => {
    const api = vi.fn(async () => Response.json({ session: { id: sid } }));
    const agent = vi.fn(async (url: string, _init?: RequestInit) =>
      Response.json(url.endsWith("/history") ? history : history.orchestrator),
    );
    const withBinding = { ...context, apiService: binding(api), agentService: binding(agent) };
    await editAgentBacklog(withBinding, sid, { action: "publish" });
    const publish = agent.mock.calls.find(([url]) => (url as string).endsWith("/orchestrator/publish"))!;
    expect(JSON.parse(publish[1]?.body as string)).toEqual({ aiConfig: { provider: "anthropic", model: "claude-sonnet-4-6" } });
    await editAgentBacklog(withBinding, sid, { action: "budget", budget: { projectSteps: 800 }, provider: "openai" });
    const budget = agent.mock.calls.find(([url]) => (url as string).endsWith("/orchestrator/settings"))!;
    expect(JSON.parse(budget[1]?.body as string)).toEqual({
      budget: { projectSteps: 800 },
      aiConfig: { provider: "openai", model: "gpt-4o" },
    });
  });
});

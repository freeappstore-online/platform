import { describe, expect, it, vi } from "vitest";
import { validateRuntimeTools } from "../../../../../../packages/sdk/src/runtime-protocol";
import { builderTools, type BuilderControl, type BuilderSnapshot } from "./remoteTools";

function snapshot(over: Partial<BuilderSnapshot> = {}): BuilderSnapshot {
  return {
    projects: [
      { id: "p1", name: "Old", createdAt: "", updatedAt: 1, deployed: true, appId: "old" },
      { id: "p2", name: "Tea", createdAt: "", updatedAt: 2, deployed: false },
    ],
    projectsLoading: false,
    currentProjectId: "p2",
    chatOpen: true,
    messages: [{ role: "user", content: "Build a tea timer" }, { role: "assistant", content: "Done" }],
    isStreaming: false,
    isLoadingHistory: false,
    backlog: { awaitingApproval: false, paused: false, upcoming: [], recent: [] },
    waitingTasks: [],
    finishedTasks: [],
    deployState: null,
    previewUrl: null,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    keyReady: true,
    keyStatus: "Key in vault",
    workspaceActive: false,
    ...over,
  };
}

function setup(over: Partial<BuilderSnapshot> = {}) {
  const control: BuilderControl = {
    snapshot: () => snapshot(over),
    newProject: vi.fn(),
    openProject: vi.fn(),
    send: vi.fn(),
    answerTask: vi.fn(),
    reorderBacklog: vi.fn(),
    approveBacklog: vi.fn(),
    publishDraft: vi.fn(),
    pauseBacklog: vi.fn(),
    resumeBacklog: vi.fn(),
  };
  const tools = Object.fromEntries(builderTools(() => control).map((t) => [t.name, t]));
  const call = (name: string, args: Record<string, unknown> = {}) =>
    tools[name]!.handler(args, { signal: new AbortController().signal, deadline: Date.now() + 10_000 }) as any;
  return { control, call };
}

describe("builder remote AI tools (#1015)", () => {
  it("publishes metadata the runtime relay accepts", () => {
    const meta = builderTools(() => null).map(({ handler: _h, ...rest }) => rest);
    expect(validateRuntimeTools(meta)).toBe(true);
  });

  it("asks for the builder when no page is open", () => {
    const tools = builderTools(() => null);
    for (const t of tools) expect((t.handler({}, { signal: new AbortController().signal, deadline: 0 }) as any).error).toMatch(/builder is not open/);
  });

  it("lists projects newest first and marks the open one", () => {
    const r = setup().call("list_projects");
    expect(r.open_project_id).toBe("p2");
    expect(r.projects.map((p: any) => p.id)).toEqual(["p2", "p1"]);
  });

  it("reads the open conversation with key status, and keeps results under the runtime limit", () => {
    const big = Array.from({ length: 30 }, (_, i) => ({ role: "assistant" as const, content: `${i} ${"x".repeat(3000)}` }));
    const r = setup({ messages: big }).call("get_conversation", { limit: 30 });
    expect(r.ai).toEqual({ provider: "anthropic", model: "claude-sonnet-4-6", key_ready: true, key_status: "Key in vault" });
    expect(r.messages.at(-1).content.startsWith("29 ")).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(r)).length).toBeLessThanOrEqual(12 * 1024);
    expect(setup({ chatOpen: false }).call("get_conversation").hint).toMatch(/No project is open/);
  });

  it("sends through the page's Send action, which goes to the orchestrator even while a task runs", () => {
    const idle = setup();
    expect(idle.call("send_message", { message: " Add a chime " })).toMatchObject({ sent: true, goes_to: "orchestrator" });
    expect(idle.control.send).toHaveBeenCalledWith("Add a chime");
    expect(setup({ isStreaming: true }).call("send_message", { message: "more" })).toMatchObject({ sent: true });
    expect(setup({ chatOpen: false }).call("send_message", { message: "x" }).error).toMatch(/No project is open/);
    expect(idle.call("send_message", {}).error).toMatch(/required/);
  });

  it("shows the backlog in run order and reorders only upcoming tasks (#1044)", () => {
    const upcoming = [
      { id: "u1", title: "Footer", origin: "orchestrator", attempt: 1 },
      { id: "u2", title: "Fix: Timer", origin: "fix", attempt: 2 },
    ];
    const { control, call } = setup({ backlog: { awaitingApproval: true, paused: false, upcoming, recent: [{ role: "assistant", content: "Here is the plan." }] } });
    const read = call("get_conversation");
    expect(read.backlog.awaiting_approval).toBe(true);
    expect(read.backlog.upcoming).toEqual([
      { position: 1, task_id: "u1", title: "Footer", kind: "task", attempt: 1 },
      { position: 2, task_id: "u2", title: "Fix: Timer", kind: "fix", attempt: 2 },
    ]);
    expect(call("reorder_backlog", { order: ["started-task"] }).error).toMatch(/upcoming tasks/);
    expect(control.reorderBacklog).not.toHaveBeenCalled();
    expect(call("reorder_backlog", { order: ["u2", "u1"] })).toMatchObject({ reordered: 2 });
    expect(control.reorderBacklog).toHaveBeenCalledWith(["u2", "u1"]);
  });

  it("approves a proposed plan only when one is waiting and a key is ready (#1044)", () => {
    expect(setup().call("approve_backlog").error).toMatch(/No plan is waiting/);
    const waiting = { awaitingApproval: true, paused: false, upcoming: [{ id: "u1", title: "A", origin: "orchestrator", attempt: 1 }], recent: [] };
    expect(setup({ backlog: waiting, keyReady: false }).call("approve_backlog").error).toMatch(/AI Providers/);
    const s = setup({ backlog: waiting });
    expect(s.call("approve_backlog")).toMatchObject({ approved: true });
    expect(s.control.approveBacklog).toHaveBeenCalled();
  });

  it("opens only known projects and starts new ones", () => {
    const s = setup();
    expect(s.call("open_project", { project_id: "nope" }).error).toMatch(/list_projects/);
    s.call("open_project", { project_id: "p1" });
    expect(s.control.openProject).toHaveBeenCalledWith("p1");
    s.call("new_project", { name: "Dice" });
    expect(s.control.newProject).toHaveBeenCalledWith("Dice");
  });

  it("publishes only when the page's Publish draft button would be enabled", () => {
    expect(setup({ isStreaming: true }).call("publish_draft").error).toMatch(/build is running/);
    expect(setup({ workspaceActive: true }).call("publish_draft").error).toMatch(/preview is still building/);
    expect(setup({ keyReady: false }).call("publish_draft").error).toMatch(/AI Providers/);
    const s = setup();
    expect(s.call("publish_draft")).toMatchObject({ started: true });
    expect(s.control.publishDraft).toHaveBeenCalled();
  });

  it("pauses and resumes the backlog, and reports it (#1049)", () => {
    const running = setup();
    expect(running.call("get_conversation").backlog.paused).toBe(false);
    expect(running.call("resume_backlog").error).toMatch(/not paused/);
    expect(running.call("pause_backlog")).toMatchObject({ paused: true });
    expect(running.control.pauseBacklog).toHaveBeenCalled();
    const held = setup({ backlog: { awaitingApproval: false, paused: true, upcoming: [], recent: [] } });
    expect(held.call("get_conversation").backlog.paused).toBe(true);
    expect(held.call("pause_backlog").error).toMatch(/already paused/);
    expect(setup({ backlog: { awaitingApproval: false, paused: true, upcoming: [], recent: [] }, keyReady: false }).call("resume_backlog").error).toMatch(/AI Providers/);
    expect(held.call("resume_backlog")).toMatchObject({ resumed: true });
    expect(held.control.resumeBacklog).toHaveBeenCalled();
  });

  it("reports the budget and the publish path in the conversation (#1045)", () => {
    const budget = {
      settings: { taskSteps: 25, taskTokens: 1_500_000, projectSteps: 400, projectTokens: 10_000_000 },
      project: { steps: 400, tokens: 12_000 },
      task: { id: "t9", steps: 25, tokens: 900, stepCap: 25, tokenCap: 1_500_000 },
      paused: true,
    };
    const r = setup({ backlog: { awaitingApproval: false, paused: false, upcoming: [], recent: [], budget } }).call("get_conversation");
    expect(r.backlog.budget).toEqual({ project: { steps: 400, tokens: 12_000 }, caps: budget.settings, paused: true, current_task: budget.task });
    expect(setup().call("get_conversation").backlog.budget).toBeNull();
    const tools = Object.fromEntries(builderTools(() => null).map((t) => [t.name, t]));
    expect(tools.publish_draft!.description).toMatch(/orchestrator publishes/);
    expect(tools.get_conversation!.description).toMatch(/budget/);
  });

  it("shows a waiting task's question and lets the assistant answer it (#1043)", () => {
    const waiting = [{ id: "t1", prompt: "restyle it", question: "Which colour?", options: ["Blue", "Green"] }];
    const { control, call } = setup({ waitingTasks: waiting });
    expect(call("get_conversation").needs_you).toEqual([{ task_id: "t1", task: "restyle it", question: "Which colour?", options: ["Blue", "Green"] }]);
    expect(call("answer_task", { task_id: "nope", answer: "Blue" }).error).toMatch(/No waiting or finished task has that id/);
    expect(control.answerTask).not.toHaveBeenCalled();
    expect(call("answer_task", { task_id: "t1", answer: "Blue" })).toMatchObject({ answered: "t1" });
    expect(control.answerTask).toHaveBeenCalledWith("t1", "Blue");
    expect(setup({ waitingTasks: waiting, isStreaming: true }).call("answer_task", { task_id: "t1", answer: "Blue" }).error).toMatch(/build is running/);
  });

  it("lists finished tasks and sends a follow-up into one (#1053)", () => {
    const { control, call } = setup({ finishedTasks: [{ id: "t2", title: "Add dark mode", status: "completed" }] });
    expect(call("get_conversation").recent_tasks).toEqual([{ task_id: "t2", title: "Add dark mode", status: "completed" }]);
    expect(call("answer_task", { task_id: "t2", answer: "Make the toggle bigger" })).toMatchObject({ answered: "t2" });
    expect(control.answerTask).toHaveBeenCalledWith("t2", "Make the toggle bigger");
  });
});

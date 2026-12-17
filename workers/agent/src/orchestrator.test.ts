// The orchestrator's rules (#1044): reordering, the fix-attempt limit, when the next task may start,
// and how the model's tool calls are applied. All pure; the session runs the loop.

import { describe, expect, it } from "vitest";
import type { PromptTask } from "../../../packages/cli/src/lib/prompt-tasks";
import {
  addItems,
  applyOrchestratorCalls,
  type BacklogState,
  emptyBacklog,
  failureKey,
  listingFrom,
  MAX_FIX_ATTEMPTS,
  MAX_FIXES_PER_TASK,
  makeItem,
  needsApproval,
  orchestratorContext,
  PUBLISH_ROOT,
  planFailure,
  publishMessage,
  reorderBacklog,
  resetFailures,
  resolveId,
  shouldPublish,
  startBlock,
  stopsPublish,
} from "./orchestrator";

const now = 1_800_000_000_000;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function task(n: number, over: Partial<PromptTask> = {}): PromptTask {
  return { id: uuid(n), prompt: `Task ${n}`, status: "completed", startedAt: now + n, activities: [], changedFiles: [], ...over };
}

function backlogOf(...entries: Array<[string, "user" | "orchestrator" | "fix"]>): BacklogState {
  let backlog = emptyBacklog(true);
  for (const [title, origin] of entries) backlog = addItems(backlog, [{ title, prompt: `Do ${title}` }], origin, now).backlog;
  return backlog;
}

const titles = (backlog: BacklogState) => backlog.items.map((item) => item.title);

describe("reordering", () => {
  const items = backlogOf(["a", "orchestrator"], ["b", "orchestrator"], ["c", "orchestrator"], ["d", "orchestrator"]).items;
  const id = (title: string) => items.find((item) => item.title === title)!.id;

  it("puts the listed tasks first and keeps the rest in their order", () => {
    const result = reorderBacklog(items, [id("c"), id("b")], new Set(), false);
    expect(result.items.map((item) => item.title)).toEqual(["c", "b", "a", "d"]);
    expect(result.rejected).toEqual([]);
  });

  it("refuses tasks that have started, and unknown ids, without moving anything for them", () => {
    const started = new Set([uuid(1)]);
    const result = reorderBacklog(items, [uuid(1), "nope", id("d")], started, false);
    expect(result.items.map((item) => item.title)).toEqual(["d", "a", "b", "c"]);
    expect(result.rejected).toEqual([
      { id: uuid(1), reason: "started" },
      { id: "nope", reason: "unknown" },
    ]);
  });

  it("ignores a repeated id", () => {
    const result = reorderBacklog(items, [id("b"), id("b")], new Set(), false);
    expect(result.items.map((item) => item.title)).toEqual(["b", "a", "c", "d"]);
  });

  it("keeps fixes ahead of everything when the orchestrator reorders, but not when the user does", () => {
    const withFix = backlogOf(["a", "orchestrator"], ["Fix: x", "fix"], ["b", "user"]).items;
    const fixId = withFix[1]!.id;
    const bId = withFix[2]!.id;
    expect(reorderBacklog(withFix, [bId], new Set(), true).items.map((item) => item.title)).toEqual(["Fix: x", "b", "a"]);
    expect(reorderBacklog(withFix, [bId, withFix[0]!.id, fixId], new Set(), true).items[0]!.title).toBe("Fix: x");
    expect(reorderBacklog(withFix, [bId], new Set(), false).items.map((item) => item.title)).toEqual(["b", "a", "Fix: x"]);
  });
});

describe("ids written by the model", () => {
  const ids = [uuid(1), uuid(2), "ab12cd34-0000-4000-8000-000000000003"];
  it("resolves the whole id or a unique prefix", () => {
    expect(resolveId(uuid(1), ids)).toBe(uuid(1));
    expect(resolveId("ab12cd34", ids)).toBe(ids[2]);
    expect(resolveId("00000000", ids)).toBeNull(); // ambiguous
    expect(resolveId("ab", ids)).toBeNull(); // too short
    expect(resolveId(5, ids)).toBeNull();
  });
});

describe("failure handling", () => {
  const failed = task(1, { status: "failed", prompt: "Build the timer", title: "Build the timer", reason: "step-limit: reached 25 steps" });
  const report = { task: failed, kind: "task" as const, text: failed.reason! };

  it("queues a fix at the front, ahead of the other upcoming tasks", () => {
    const start = backlogOf(["next", "orchestrator"]);
    const { backlog, decision } = planFailure(start, report, [failed], now);
    expect(decision.action).toBe("fix");
    expect(titles(backlog)).toEqual(["Fix: Build the timer", "next"]);
    expect(backlog.items[0]).toMatchObject({ origin: "fix", attempt: 1, fixOf: failed.id });
    expect(backlog.items[0]!.prompt).toContain("Build the timer");
    expect(backlog.items[0]!.prompt).toContain("step-limit");
  });

  it("carries the deploy's own error into the fix of a failed deploy", () => {
    const { backlog } = planFailure(
      emptyBacklog(true),
      { task: task(1), kind: "deploy", text: "Build failed: Cannot find module 'x'" },
      [task(1)],
      now,
    );
    expect(backlog.items[0]!.prompt).toMatch(/^Fix the failed build\. The deploy reported:\n\nBuild failed: Cannot find module 'x'/);
  });

  it("allows two fixes for the same failure, then asks the user", () => {
    let backlog = emptyBacklog(true);
    const tasks = [failed];
    const first = planFailure(backlog, report, tasks, now);
    expect(first.decision).toMatchObject({ action: "fix", item: { attempt: 1 } });
    backlog = first.backlog;

    // The first fix fails with the same failure: it counts against the original task.
    const fix1 = task(2, { status: "failed", fixOf: failed.id, origin: "fix", attempt: 1, reason: "step-limit: reached 30 steps" });
    const second = planFailure({ ...backlog, items: [] }, { task: fix1, kind: "task", text: fix1.reason! }, [failed, fix1], now);
    expect(second.decision).toMatchObject({ action: "fix", item: { attempt: 2, fixOf: failed.id } });

    const fix2 = task(3, { status: "failed", fixOf: failed.id, origin: "fix", attempt: 2, reason: "step-limit: reached 41 steps" });
    const third = planFailure(
      { ...second.backlog, items: [] },
      { task: fix2, kind: "task", text: fix2.reason! },
      [failed, fix1, fix2],
      now,
    );
    expect(MAX_FIX_ATTEMPTS).toBe(2);
    expect(third.decision.action).toBe("ask");
    if (third.decision.action !== "ask") return;
    expect(third.decision.rootId).toBe(failed.id);
    expect(third.decision.question).toContain("Build the timer");
    expect(third.decision.options.length).toBeGreaterThan(0);
    expect(third.backlog.items).toEqual([]); // no third fix
  });

  it("counts a different failure on its own, but caps the fixes a task can get in all", () => {
    expect(failureKey("r", "task", "Timeout after 31 s")).toBe(failureKey("r", "task", "timeout after 7 s"));
    expect(failureKey("r", "task", "boom")).not.toBe(failureKey("r", "deploy", "boom"));
    let backlog = emptyBacklog(true);
    const decisions: string[] = [];
    for (let i = 0; i < MAX_FIXES_PER_TASK + 1; i++) {
      const r = planFailure(
        { ...backlog, items: [] },
        { task: failed, kind: "task", text: `distinct failure ${"x".repeat(i + 1)}` },
        [failed],
        now,
      );
      backlog = r.backlog;
      decisions.push(r.decision.action);
    }
    expect(decisions).toEqual(["fix", "fix", "fix", "fix", "ask"]);
  });

  it("starts counting again after the user answers", () => {
    const { backlog } = planFailure(emptyBacklog(true), report, [failed], now);
    expect(Object.keys(backlog.attempts)).toHaveLength(1);
    expect(Object.keys(resetFailures(backlog, failed.id).attempts)).toHaveLength(0);
  });
});

describe("a publish that keeps failing (#1049)", () => {
  const publish = (n: number, over: Partial<PromptTask> = {}) =>
    task(n, { status: "failed", origin: "publish", fixOf: PUBLISH_ROOT, title: "Publish the draft", ...over });

  it("counts one root across publish, fix, publish cycles whatever the messages say, then asks", () => {
    let backlog = emptyBacklog(true);
    const decisions: string[] = [];
    const attempts: number[] = [];
    // Each round: the publish fails with a different log (and once as a task, not a deploy), the fix is queued and taken off again.
    const reports = [
      { kind: "deploy" as const, text: "Build failed: error in src/App.tsx line 12" },
      { kind: "deploy" as const, text: "tsc: Cannot find name 'foo' in src/Other.tsx" },
      { kind: "task" as const, text: "The task stopped without a result." },
    ];
    reports.forEach((r, i) => {
      const result = planFailure({ ...backlog, items: [] }, { task: publish(10 + i), ...r }, [publish(10 + i)], now);
      backlog = result.backlog;
      decisions.push(result.decision.action);
      if (result.decision.action === "fix") attempts.push(result.decision.item.attempt);
      if (result.decision.action === "ask") {
        expect(result.decision.rootId).toBe(PUBLISH_ROOT);
        expect(result.decision.options).toEqual(["Try again", "Stop"]);
      }
    });
    expect(decisions).toEqual(["fix", "fix", "ask"]);
    expect(attempts).toEqual([1, 2]);
  });

  it("starts from zero after a publish went through or the user answered", () => {
    const first = planFailure(emptyBacklog(true), { task: publish(1), kind: "deploy", text: "boom" }, [publish(1)], now);
    expect(Object.keys(first.backlog.attempts)).toEqual([failureKey(PUBLISH_ROOT, "deploy", "boom")]);
    expect(resetFailures(first.backlog, PUBLISH_ROOT).attempts).toEqual({});
  });

  it("reads Stop (and only Stop-like words) as the end of the publish", () => {
    expect(stopsPublish("Stop")).toBe(true);
    expect(stopsPublish("no thanks")).toBe(true);
    expect(stopsPublish("Try again")).toBe(false);
  });
});

describe("pausing the backlog (#1049)", () => {
  it("holds every start and every automatic publish while paused", () => {
    const upcoming = { ...backlogOf(["next", "user"]), paused: true };
    expect(startBlock(upcoming, [task(1)])).toBe("paused");
    expect(startBlock({ ...upcoming, paused: false }, [task(1)])).toBeNull();
    const done = task(1, { changedFiles: ["a.ts"] });
    expect(shouldPublish({ ...emptyBacklog(true), dirty: true, paused: true }, done, [done])).toBe(false);
  });
});

describe("when the next task may start", () => {
  const upcoming = backlogOf(["next", "orchestrator"]);
  it("waits while empty or awaiting approval", () => {
    expect(startBlock(emptyBacklog(true), [])).toBe("empty");
    expect(startBlock({ ...upcoming, awaitingApproval: true }, [])).toBe("approval");
    expect(startBlock(upcoming, [task(1)])).toBeNull();
  });

  it("holds while a task that changed files waits for the user", () => {
    const waiting = task(1, { status: "needs_input", changedFiles: ["web/src/App.tsx"] });
    expect(startBlock(upcoming, [waiting])).toBe("waiting");
  });

  it("goes on past a waiting task that changed no files, or when the user said so", () => {
    expect(startBlock(upcoming, [task(1, { status: "needs_input", changedFiles: [] })])).toBeNull();
    const waiting = task(1, { status: "needs_input", changedFiles: ["a.ts"] });
    expect(startBlock({ ...upcoming, proceed: [waiting.id] }, [waiting])).toBeNull();
    expect(startBlock({ ...upcoming, proceed: [uuid(9)] }, [waiting])).toBe("waiting");
  });

  it("asks for approval only for a new app's first backlog", () => {
    const fresh = emptyBacklog(false);
    expect(needsApproval(fresh, { appId: null, taskCount: 0 })).toBe(true);
    expect(needsApproval(fresh, { appId: "timer", taskCount: 0 })).toBe(false);
    expect(needsApproval(fresh, { appId: null, taskCount: 2 })).toBe(false);
    expect(needsApproval(emptyBacklog(true), { appId: null, taskCount: 0 })).toBe(false);
  });
});

describe("applying the model's calls", () => {
  const call = (name: string, input: Record<string, unknown>) => ({ id: `c-${name}`, name, input });
  const start = (backlog: BacklogState, tasks: PromptTask[] = [], needs = false) => ({ backlog, tasks, needsApproval: needs, now });

  it("create_tasks adds planned tasks and proposes them when the app is new", () => {
    const result = applyOrchestratorCalls(start(emptyBacklog(false), [], true), [
      call("create_tasks", {
        tasks: [
          { title: "Timer", prompt: "Build a timer" },
          { title: "Alarm", prompt: "Add an alarm" },
        ],
      }),
    ]);
    expect(titles(result.backlog)).toEqual(["Timer", "Alarm"]);
    expect(result.backlog.awaitingApproval).toBe(true);
    expect(result.backlog.items.every((item) => item.origin === "orchestrator")).toBe(true);
  });

  it("create_tasks for an existing app starts nothing waiting for approval; front puts a prerequisite first", () => {
    const base = backlogOf(["later", "orchestrator"]);
    const result = applyOrchestratorCalls(start(base), [
      call("create_tasks", { position: "front", tasks: [{ title: "Setup", prompt: "Set up storage" }] }),
    ]);
    expect(titles(result.backlog)).toEqual(["Setup", "later"]);
    expect(result.backlog.awaitingApproval).toBe(false);
  });

  it("only approve_backlog approves, and only a waiting proposal", () => {
    const proposal = { ...backlogOf(["a", "orchestrator"]), awaitingApproval: true, approved: false };
    const approved = applyOrchestratorCalls(start(proposal), [call("approve_backlog", {})]);
    expect(approved.backlog).toMatchObject({ awaitingApproval: false, approved: true });
    const nothing = applyOrchestratorCalls(start(backlogOf(["a", "orchestrator"])), [call("approve_backlog", {})]);
    expect(nothing.refused.length).toBe(1);
  });

  it("reorder_tasks follows ids by prefix, keeps fixes first, and refuses started tasks", () => {
    const base = backlogOf(["a", "orchestrator"], ["Fix: z", "fix"], ["b", "orchestrator"]);
    const finished = task(1);
    const result = applyOrchestratorCalls(start(base, [finished]), [
      call("reorder_tasks", { order: [base.items[2]!.id.slice(0, 8), finished.id] }),
    ]);
    expect(titles(result.backlog)).toEqual(["Fix: z", "b", "a"]);
    expect(result.refused.join(" ")).toContain("already started");
  });

  it("cancel_task removes an upcoming task but not a running one", () => {
    const base = backlogOf(["a", "orchestrator"], ["b", "orchestrator"]);
    const running = task(1, { status: "running" });
    const removed = applyOrchestratorCalls(start(base, [running]), [call("cancel_task", { task_id: base.items[0]!.id })]);
    expect(titles(removed.backlog)).toEqual(["b"]);
    const refused = applyOrchestratorCalls(start(base, [running]), [call("cancel_task", { task_id: running.id })]);
    expect(titles(refused.backlog)).toEqual(["a", "b"]);
    expect(refused.refused.length).toBe(1);
  });

  it("answer_task and proceed_while_waiting only act on a waiting task", () => {
    const waiting = task(1, { status: "needs_input", question: "Which colour?", changedFiles: ["a.ts"] });
    const done = task(2);
    const result = applyOrchestratorCalls(start(backlogOf(["a", "orchestrator"]), [waiting, done]), [
      call("answer_task", { task_id: waiting.id, answer: "Teal" }),
      call("answer_task", { task_id: done.id, answer: "x" }),
      call("proceed_while_waiting", {}),
    ]);
    expect(result.effects.answers).toEqual([{ taskId: waiting.id, text: "Teal" }]);
    expect(result.backlog.proceed).toEqual([waiting.id]);
    expect(result.refused.length).toBe(1);
  });

  it("does not trust the model: unknown tools, empty prompts and a full backlog are refused", () => {
    const result = applyOrchestratorCalls(start(emptyBacklog(true)), [
      call("write_file", {}),
      call("create_tasks", { tasks: [{ title: "x", prompt: "  " }] }),
    ]);
    expect(result.backlog.items).toEqual([]);
    expect(result.refused).toHaveLength(2);
    const full = Array.from({ length: 32 }, (_, i) => ({ title: `t${i}`, prompt: `p${i}` }));
    const many = applyOrchestratorCalls(start(emptyBacklog(true)), [call("create_tasks", { tasks: full })]);
    expect(many.backlog.items.length).toBeLessThanOrEqual(30);
  });
});

describe("the orchestrator's view of the project", () => {
  it("lists tasks and the backlog by short id, from summaries only", () => {
    const text = orchestratorContext({
      appId: null,
      deploy: null,
      tasks: [
        task(1, { result: "Timer works.", changedFiles: ["web/src/App.tsx"] }),
        task(2, { status: "needs_input", question: "Which colour?" }),
      ],
      backlog: { ...backlogOf(["Alarm", "orchestrator"]), awaitingApproval: true },
      firstBacklog: true,
    });
    expect(text).toContain("[00000000]");
    expect(text).toContain("waiting for the user: Which colour?");
    expect(text).toContain("AWAITING THE USER'S APPROVAL");
    expect(text).toContain("1. [");
    expect(text).toContain("Timer works.");
  });

  it("makeItem keeps the title short and the prompt", () => {
    const item = makeItem({ prompt: `${"long ".repeat(60)}` }, "user", now);
    expect(item.title.length).toBeLessThanOrEqual(80);
    expect(item.id).toMatch(/^[a-f0-9-]{36}$/);
  });
});

describe("publishing (#1045)", () => {
  const dirty = { ...emptyBacklog(true), dirty: true };
  const done = (over: Partial<PromptTask> = {}) => task(1, { changedFiles: ["a.ts"], ...over });

  it("publishes when the backlog has no more work and the draft changed", () => {
    expect(shouldPublish(dirty, done(), [done()])).toBe(true);
  });

  it("waits while work is queued, unless the finished task was a milestone", () => {
    const queued = addItems(dirty, [{ prompt: "next" }], "orchestrator", now).backlog;
    expect(shouldPublish(queued, done(), [done()])).toBe(false);
    expect(shouldPublish(queued, done({ milestone: true }), [done({ milestone: true })])).toBe(true);
  });

  it("does not publish an unchanged draft, a failed task, its own publish, a proposal or while a task waits", () => {
    expect(shouldPublish(emptyBacklog(true), done(), [done()])).toBe(false);
    expect(shouldPublish(dirty, done({ status: "failed" }), [])).toBe(false);
    expect(shouldPublish(dirty, done({ origin: "publish" }), [])).toBe(false);
    expect(shouldPublish({ ...dirty, awaitingApproval: true }, done(), [done()])).toBe(false);
    expect(shouldPublish(dirty, done(), [done(), task(2, { status: "needs_input" })])).toBe(false);
  });

  it("builds a valid store listing from the planner's proposal, with the project's words as fallback", () => {
    const fallback = { name: "Pomodoro timer", description: "A timer.", categories: ["utilities", "productivity"], connected: false };
    expect(listingFrom({}, fallback)).toMatchObject({
      id: "pomodoro-timer",
      name: "Pomodoro timer",
      category: "utilities",
      type: "standalone",
      description: "A timer.",
    });
    const proposed = listingFrom(
      { id: "Free Focus!", name: "Focus", category: "Productivity", icon: "<script>", iconBg: "red", description: "Stay focused." },
      { ...fallback, connected: true },
    );
    expect(proposed).toMatchObject({ id: "focus", category: "productivity", type: "connected", icon: "&#128241;", iconBg: "#f0f9ff" });
    expect(listingFrom({ id: "1" }, { ...fallback, name: "" }).id).toMatch(/^[a-z][a-z0-9-]{1,30}$/);
  });

  it("describes an update by the tasks finished since", () => {
    expect(publishMessage([task(1, { title: "Timer" }), task(2, { title: "Alarm" })])).toBe("Update: Timer; Alarm");
    expect(publishMessage([], "Custom")).toBe("Custom");
  });

  it("the planner's publish tool is applied as a request, and tasks can be marked milestones", () => {
    const applied = applyOrchestratorCalls({ backlog: emptyBacklog(true), tasks: [], needsApproval: false, now }, [
      { id: "1", name: "publish", input: { message: "Ship it", name: "App" } },
      {
        id: "2",
        name: "create_tasks",
        input: {
          tasks: [
            { title: "A", prompt: "a", milestone: true },
            { title: "B", prompt: "b" },
          ],
        },
      },
    ]);
    expect(applied.effects.publish).toMatchObject({ message: "Ship it", listing: { name: "App" } });
    expect(applied.backlog.items.map((item) => item.milestone)).toEqual([true, undefined]);
  });

  it("a failed publish counts together across publishes, so the fix limit holds", () => {
    const publish = (n: number) => task(n, { origin: "publish", fixOf: "publish", status: "failed", title: "Publish the draft" });
    let backlog = emptyBacklog(true);
    const kinds: string[] = [];
    for (let n = 1; n <= 3; n++) {
      const planned = planFailure(backlog, { task: publish(n), kind: "deploy", text: "Build failed: Cannot find module 'x'" }, [], now);
      backlog = planned.backlog;
      kinds.push(planned.decision.action);
    }
    expect(kinds).toEqual(["fix", "fix", "ask"]);
  });
});

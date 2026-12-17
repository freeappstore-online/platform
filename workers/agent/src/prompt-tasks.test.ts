import { expect, it } from "vitest";
import { boundPromptTask, MAX_TASK_BYTES, readPromptTask, upsertPromptTask } from "../../../packages/cli/src/lib/prompt-tasks";
import { type PromptTask, taskChanges, taskEvents, taskSummary, taskText, taskThread, taskUsage } from "./prompt-tasks";

const task: PromptTask = {
  id: "00000000-0000-0000-0000-000000000001",
  prompt: "Fix wrapping",
  status: "running",
  startedAt: 1,
  activities: [],
  changedFiles: [],
};
it("retains only bounded public activity and actual changed paths", () => {
  const updated = taskEvents(task, [
    {
      type: "tool_call",
      data: JSON.stringify({
        id: "w1",
        name: "write_file",
        input: { path: "web/src/App.tsx", content: "PRIVATE BODY", apiKey: "PRIVATE KEY" },
      }),
    },
    { type: "tool_result", data: JSON.stringify({ id: "w1", tool: "write_file", phase: "completed", result: "PRIVATE RESULT" }) },
    { type: "deploy_status", data: JSON.stringify({ phase: "live", apiKey: "PRIVATE KEY" }) },
  ]);
  const result = taskChanges(
    updated,
    { "web/src/App.tsx": "before", "web/src/same.ts": "same" },
    new Map([
      ["web/src/App.tsx", "after"],
      ["web/src/same.ts", "same"],
    ]),
  );
  expect(result.changedFiles).toEqual(["web/src/App.tsx"]);
  expect(result.activities).toHaveLength(1);
  expect(result.activities[0]).toMatchObject({ path: "web/src/App.tsx", phase: "completed", turnId: task.id });
  expect(result.deployment).toBe("live");
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE/);
  expect(
    taskEvents(result, [{ type: "tool_call", data: JSON.stringify({ id: "w1", name: "write_file", phase: "queued" }) }]).activities[0]
      ?.phase,
  ).toBe("completed");
});
it("validates restored tasks and bounds both records and activity", () => {
  const rows = Array.from({ length: 55 }, (_, i) => ({
    ...task,
    id: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
    startedAt: i,
  }));
  const retained = rows.reduce(upsertPromptTask, [] as PromptTask[]);
  expect(retained).toHaveLength(50);
  expect(retained[0]?.startedAt).toBe(5);
  expect(readPromptTask({ ...task, status: "verified" })).toBeNull();
  expect(readPromptTask({ ...task, startedAt: Number.NaN })).toBeNull();
  expect(taskText("Use sk-secret-key-123456789 and ghp_secret1234567890")).not.toMatch(/secret/);
  const events = Array.from({ length: 60 }, (_, i) => ({
    type: "tool_call",
    data: JSON.stringify({ id: `r${i}`, name: "read_file", path: "web/src/App.tsx" }),
  }));
  expect(taskEvents(task, events).activities).toHaveLength(40);
});

it("bounds worst-case UTF-8 records below the durable storage value limit", () => {
  const path = `web/${"界".repeat(280)}.tsx`;
  const huge: PromptTask = {
    ...task,
    prompt: "界".repeat(4000),
    result: "界".repeat(4000),
    changedFiles: Array.from({ length: 50 }, (_, i) => `${i}/${path}`),
    activities: Array.from({ length: 40 }, (_, i) => ({
      id: `s${i}`,
      name: "search_files",
      phase: "completed",
      turnId: task.id,
      query: "界".repeat(160),
      searchResult: {
        matchCount: 10,
        fileCount: 10,
        referencesLimited: false,
        references: Array.from({ length: 10 }, (_, j) => ({ path: `${j}/${path}`, line: 1 })),
      },
    })),
  };
  const bounded = boundPromptTask(huge);
  expect(new TextEncoder().encode(JSON.stringify(bounded)).byteLength).toBeLessThanOrEqual(MAX_TASK_BYTES);
  expect(bounded.truncated).toBe(true);
  expect(bounded.status).toBe("running");
  expect(bounded.prompt).toBe(huge.prompt);
  expect(huge.activities).toHaveLength(40);
});

it("sums model-call usage per prompt and keeps it through restore", () => {
  const first = taskUsage(task, { input: 1000, output: 100 });
  const second = taskUsage(first, { input: 500, output: 50, cacheRead: 300 });
  expect(second.usage).toEqual({ input: 1500, output: 150, cacheRead: 300 });
  expect(readPromptTask(second)?.usage).toEqual({ input: 1500, output: 150, cacheRead: 300 });
  expect(readPromptTask({ ...task, usage: "lots" })?.usage).toBeUndefined();
});

it("keeps a waiting task's question and options bounded and readable (#1043)", () => {
  const waiting = readPromptTask({
    ...task,
    status: "needs_input",
    question: "q".repeat(2000),
    options: ["Blue", "", 7, "g".repeat(300), "c", "d", "e", "f", "g"],
  });
  expect(waiting?.status).toBe("needs_input");
  expect(waiting?.question).toHaveLength(1000);
  expect(waiting?.options).toHaveLength(6);
  expect(waiting?.options?.[1]).toHaveLength(100);
});

it("gives a task its own thread plus unrecorded history, and a short summary of the others (#1043)", () => {
  const other: PromptTask = {
    ...task,
    id: "00000000-0000-0000-0000-000000000002",
    prompt: "Add a timer",
    status: "completed",
    result: "Timer added.",
    changedFiles: ["web/src/Timer.tsx"],
  };
  const current: PromptTask = { ...task, id: "00000000-0000-0000-0000-000000000003", status: "needs_input", question: "Which colour?" };
  const tasks = [other, current];
  const messages = [
    { turnId: undefined, content: "legacy" },
    { turnId: other.id, content: "other thread" },
    { turnId: "evicted-task", content: "unrecorded" },
    { turnId: current.id, content: "own thread" },
  ];
  expect(taskThread(messages, current.id, tasks).map((m) => m.content)).toEqual(["legacy", "unrecorded", "own thread"]);
  const summary = taskSummary(tasks, current.id);
  expect(summary).toContain('"Add a timer" (done). Outcome: Timer added. Changed: web/src/Timer.tsx.');
  expect(summary).not.toContain("Fix wrapping");
  expect(taskSummary([task], task.id)).toBe("");
});

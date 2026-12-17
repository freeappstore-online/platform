/**
 * Unit tests for the agent step (runAgentStep) and the turn helpers the
 * alarm-driven session loop calls between steps.
 */

import { describe, expect, it } from "vitest";
import {
  addUsage,
  appendStallNudge,
  collectUsage,
  emptyNoOutputError,
  FILE_BODY_STUB,
  modelFacingResult,
  prepareTurn,
  readOnlyStallAction,
  runAgentStep,
  STALL_NUDGE,
  UNFINISHED_NUDGE,
  unfinishedTask,
} from "./agent";
import { getConfig } from "./config";
import type { AIConfig, Message, StreamEvent } from "./providers/types";
import { getSystemPrompt } from "./template";

const storeConfig = getConfig("apps");

describe("prepareTurn type errors (#1019)", () => {
  const context = { appId: null, appName: null, fileCount: 1, projectMap: "" };
  it("puts the draft's TypeScript errors with the user's message, as data, not in the system prompt", () => {
    const error = "web/src/App.tsx(5,8) TS2305: no exported member 'SettingSpec'.";
    const prepared = prepareTurn(aiConfig, [], "Fix it", storeConfig, { ...context, typeErrors: [error] });
    const prompt = prepared.messages.at(-1)!.content;
    expect(prompt).toContain("Fix it");
    expect(prompt).toContain(error);
    expect(prompt).toContain("publishing is refused until they are fixed");
    expect(prepared.systemPrompt).not.toContain(error);
    expect(prepareTurn(aiConfig, [], "Fix it", storeConfig, { ...context, typeErrors: [] }).messages.at(-1)!.content).toBe("Fix it");
  });
});

describe("prepareTurn tool history recovery", () => {
  it("drops an empty assistant message stored by an earlier build (#599)", () => {
    const prepared = prepareTurn(
      aiConfig,
      [
        { role: "user", content: "Build it" },
        { role: "assistant", content: "" },
      ],
      "Continue",
      storeConfig,
    );
    expect(prepared.messages).toEqual([
      { role: "user", content: "Build it" },
      { role: "user", content: "Continue" },
    ]);
  });

  it("fills a missing result for each tool call id before continuing", () => {
    const prepared = prepareTurn(
      aiConfig,
      [
        { role: "user", content: "Build it" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "toolu_012n2ra7bvJ4Xfk54r4Q8duX", name: "install_capabilities", input: {} },
            { id: "tu_present", name: "fetch_url", input: {} },
          ],
        },
        { role: "tool_result", content: "", toolResults: [{ id: "tu_present", content: "Fetched" }] },
        { role: "user", content: "The action completed. Summarize the result briefly for the user." },
      ],
      "Continue building",
      storeConfig,
    );

    const toolResult = prepared.messages.find((message) => message.role === "tool_result");
    expect(toolResult?.toolResults?.map((result) => result.id)).toEqual(["toolu_012n2ra7bvJ4Xfk54r4Q8duX", "tu_present"]);
    expect(toolResult?.toolResults?.[0]).toMatchObject({ isError: true });
    expect(prepared.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool_result", "user", "user"]);
  });

  it("keeps the infra result when file and infra results were stored as two rows (#598)", () => {
    const prepared = prepareTurn(
      aiConfig,
      [
        { role: "user", content: "Build it" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "tu_write", name: "write_file", input: {} },
            { id: "tu_deploy", name: "deploy", input: {} },
          ],
        },
        { role: "tool_result", content: "", toolResults: [{ id: "tu_write", content: "Wrote web/src/App.tsx" }] },
        { role: "tool_result", content: "", toolResults: [{ id: "tu_deploy", content: "Deploy FAILED: TS2322" }] },
      ],
      "Fix it",
      storeConfig,
    );

    const rows = prepared.messages.filter((message) => message.role === "tool_result");
    expect(rows).toHaveLength(1);
    expect(rows[0].toolResults).toEqual([
      { id: "tu_write", content: "Wrote web/src/App.tsx" },
      { id: "tu_deploy", content: "Deploy FAILED: TS2322" },
    ]);
  });

  it("preserves tool calls when the persisted result group is entirely missing", () => {
    const prepared = prepareTurn(
      aiConfig,
      [
        { role: "user", content: "Build it" },
        { role: "assistant", content: "", toolCalls: [{ id: "lost-result", name: "write_file", input: {} }] },
        { role: "user", content: "Continue" },
      ],
      "Resume",
      storeConfig,
    );

    expect(prepared.messages[1]).toMatchObject({ role: "assistant", toolCalls: [{ id: "lost-result" }] });
    expect(prepared.messages[2]).toMatchObject({
      role: "tool_result",
      toolResults: [{ id: "lost-result", isError: true }],
    });
    expect(prepared.messages[3]).toMatchObject({ role: "user", content: "Continue" });
  });
});

const aiConfig: AIConfig = {
  provider: "anthropic",
  model: "claude-sonnet-4-6",
  apiKey: "sk-test",
};

/** An Emit that records every event it is given. */
function makeEmit(): { emit: (e: StreamEvent) => Promise<void>; events: StreamEvent[] } {
  const events: StreamEvent[] = [];
  return { emit: async (e) => void events.push(e), events };
}

/** Patch globalThis.fetch to return a mock Anthropic response. */
function mockFetch(responseBody: string, status = 200) {
  (globalThis as any).fetch = async () =>
    new Response(responseBody, {
      status,
      headers: { "content-type": "text/event-stream" },
    });
}

/** Make a minimal SSE body that yields a single Anthropic error event (non-2xx path). */
function makeAnthropicErrorBody(_status: number, errorText: string) {
  // Non-2xx: body is plain text error, not SSE
  return errorText;
}

/** Make an SSE body that simulates a read_file tool call then stop. */
function makeReadFileSSE(name = "read_file", input: Record<string, unknown> = { path: "web/src/App.tsx" }): string {
  const toolUseBlock = { type: "tool_use", id: "tu_1", name, input: {} };
  const lines: string[] = [
    `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 20 } } })}`,
    `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: toolUseBlock })}`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } })}`,
    `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
    `data: ${JSON.stringify({ type: "message_delta", delta: {}, usage: { output_tokens: 10 } })}`,
    `data: ${JSON.stringify({ type: "message_stop" })}`,
  ];
  return `${lines.join("\n")}\n`;
}

describe("token usage (#16)", () => {
  const usageEvent = (input: number, output: number) => ({ type: "usage" as const, data: JSON.stringify({ input, output }) });

  it("collectUsage takes the largest value per field, which is right for every provider", async () => {
    const seen: string[] = [];
    // Anthropic: input and output arrive in separate events.
    const anthropic = collectUsage(async (e) => void seen.push(e.type));
    await anthropic.emit(usageEvent(120, 0));
    await anthropic.emit(usageEvent(0, 45));
    expect(anthropic.usage).toEqual({ input: 120, output: 45 });
    expect(seen).toEqual(["usage", "usage"]); // events still reach the stream

    // Google: cumulative totals repeated on every chunk. Summing would triple-count.
    const google = collectUsage(async () => {});
    await google.emit(usageEvent(300, 10));
    await google.emit(usageEvent(300, 25));
    await google.emit(usageEvent(300, 40));
    expect(google.usage).toEqual({ input: 300, output: 40 });
  });

  it("collectUsage and addUsage carry cache read/write tokens only when reported (#1027)", async () => {
    const c = collectUsage(async () => {});
    await c.emit({ type: "usage", data: JSON.stringify({ input: 5, output: 0, cacheRead: 900, cacheWrite: 40 }) });
    expect(c.usage).toEqual({ input: 5, output: 0, cacheRead: 900, cacheWrite: 40 });
    const total = { input: 0, output: 0 };
    addUsage(total, c.usage);
    addUsage(total, { input: 1, output: 1, cacheRead: 100 });
    expect(total).toEqual({ input: 6, output: 1, cacheRead: 1000, cacheWrite: 40 });
  });

  it("a provider that reports no usage, or garbage, counts zero without throwing", async () => {
    const none = collectUsage(async () => {});
    await none.emit({ type: "text", data: "hi" });
    expect(none.usage).toEqual({ input: 0, output: 0 });

    const bad = collectUsage(async () => {});
    await bad.emit({ type: "usage", data: "not json" });
    await bad.emit({ type: "usage", data: JSON.stringify({ input: "lots" }) });
    expect(bad.usage).toEqual({ input: 0, output: 0 });
  });
});

const step = (prepared = prepareTurn(aiConfig, [], "Update the app", storeConfig), files = new Map<string, string>()) => {
  const { emit, events } = makeEmit();
  return { run: () => runAgentStep(aiConfig, prepared, files, storeConfig, emit), events };
};

describe("runAgentStep — provider errors (#40)", () => {
  it("does not execute even a closed tool block if the overall generation hits its response limit", async () => {
    const body = makeReadFileSSE("write_file", { path: "web/src/App.tsx", content: "must-not-write" });
    mockFetch(
      body.replace(
        'data: {"type":"message_stop"}',
        'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\ndata: {"type":"message_stop"}',
      ),
    );
    const files = new Map([["web/src/App.tsx", "original"]]);
    const { run, events } = step(undefined, files);
    expect(await run()).toMatchObject({ kind: "stream_error", message: expect.stringContaining("response-limit") });
    expect(files.get("web/src/App.tsx")).toBe("original");
    expect(events.some((event) => event.type === "tool_result")).toBe(false);
  });
  it("returns stream_error, and emits it, when Anthropic answers non-2xx", async () => {
    mockFetch(makeAnthropicErrorBody(529, "Overloaded"), 529);
    const { run, events } = step();
    const outcome = await run();
    expect(outcome.kind).toBe("stream_error");
    if (outcome.kind === "stream_error") expect(outcome.message).toContain("529");
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  it("flags a turn that only read files as empty-no-output, but not a write or a plain reply", () => {
    const read = [{ role: "assistant" as const, content: "", toolCalls: [{ id: "r", name: "read_file", input: {} }] }];
    const write = [{ role: "assistant" as const, content: "", toolCalls: [{ id: "w", name: "write_file", input: {} }] }];
    expect(emptyNoOutputError(read, [], true)).toContain("empty-no-output");
    expect(emptyNoOutputError(write, [], true)).toBeUndefined();
    expect(emptyNoOutputError([{ role: "assistant", content: "Hello!" }], [], false)).toBeUndefined();
  });
});

describe("runAgentStep — tool_result SSE redaction (#36)", () => {
  // Safe path/outcome metadata may be public; file bodies and raw results may not.
  it("tool_result events carry no result payload and no file content", async () => {
    mockFetch(makeReadFileSSE());
    const secret = "export default function App() { return <div className='leak-marker'/>; }";
    const { run, events } = step(undefined, new Map([["web/src/App.tsx", secret]]));

    const outcome = await run();

    expect(outcome.kind).toBe("continue");
    const toolResults = events.filter((e) => e.type === "tool_result");
    expect(toolResults).toHaveLength(1);
    const payload = JSON.parse(toolResults[0].data as string);
    expect(payload).toEqual({ id: "tu_1", tool: "read_file", input: { path: "web/src/App.tsx" }, isError: false, phase: "completed" });
    expect(toolResults[0].data).not.toContain("leak-marker");
  });

  it("streams safe write progress before execution without exposing its arguments", async () => {
    const body = "export default function App() { return <div>private-source-marker</div>; }";
    mockFetch(makeReadFileSSE("write_file", { path: "web/src/App.tsx", content: body, credential: "credential-marker" }));
    const files = new Map<string, string>();
    const { run, events } = step(undefined, files);
    const outcome = await run();
    expect(outcome.kind).toBe("continue");
    expect(files.get("web/src/App.tsx")).toBe(body);
    expect(JSON.stringify(events)).not.toMatch(/private-source-marker|credential-marker/);
    const activity = events.filter((event) => event.type.startsWith("tool_")).map((event) => JSON.parse(event.data));
    expect(activity.map((event) => event.phase)).toEqual(["preparing", "preparing", "queued", "running", "completed"]);
    expect(activity[1].input.path).toBe("web/src/App.tsx");
    expect(outcome.kind === "continue" && outcome.appended[0]?.toolCalls?.[0]?.input.content).toBe(body);
  });
});

describe("read-only stall helpers (#37)", () => {
  const readOnly = [
    { role: "assistant" as const, content: "", toolCalls: [{ id: "r", name: "read_file", input: {} }] },
    { role: "assistant" as const, content: "On it!" },
  ];

  it("nudges a new app once, then gives up; leaves a deployed app alone", () => {
    expect(readOnlyStallAction(readOnly, true, null, false)).toBe("nudge");
    expect(readOnlyStallAction(readOnly, true, null, true)).toBe("give_up");
    expect(readOnlyStallAction(readOnly, true, "dict", false)).toBeUndefined();
  });

  it("recovers a next-action announcement after writes once without treating summaries or questions as unfinished", () => {
    const writes = [{ role: "assistant" as const, content: "", toolCalls: [{ id: "w", name: "write_file", input: {} }] }];
    const pending = [...writes, { role: "assistant" as const, content: "Now let me build the core dictionary data and screens:" }];
    expect(readOnlyStallAction(pending, true, null, false)).toBe("nudge");
    expect(readOnlyStallAction(pending, true, "existing-app", true)).toBe("give_up");
    for (const content of [
      "Done — built it.",
      "I added the requested screens.",
      "Should I add search?",
      "Here is an example: let me build a house.",
    ]) {
      expect(unfinishedTask([...writes, { role: "assistant", content }], true)).toBe(false);
    }
    expect(unfinishedTask([{ role: "assistant", content: "Now let me explain the design:" }], false)).toBe(false);
    expect(
      unfinishedTask(
        [...pending, { role: "user", content: UNFINISHED_NUDGE, internal: true }, { role: "assistant", content: "On it!" }],
        true,
      ),
    ).toBe(true);
    expect(
      unfinishedTask(
        [
          ...pending,
          { role: "user", content: UNFINISHED_NUDGE, internal: true },
          { role: "assistant", content: "I cannot continue without your API credentials." },
        ],
        true,
      ),
    ).toBe(false);
  });

  it("drops an empty stalled answer so the nudge request stays valid", () => {
    const model = [
      { role: "user" as const, content: "build" },
      { role: "assistant" as const, content: "" },
    ];
    const turn = [
      { role: "user" as const, content: "build" },
      { role: "assistant" as const, content: "" },
    ];
    appendStallNudge(model, turn);
    for (const list of [model, turn]) {
      expect(list.at(-1)).toEqual({ role: "user", content: STALL_NUDGE, internal: true });
      expect(list.at(-2)?.role).toBe("user");
    }
  });
});

describe("modelFacingResult (#1026)", () => {
  it("gives the model whole pages and file lists", () => {
    const body = "x".repeat(8000);
    expect(modelFacingResult("read_file", { id: "1", content: body }).content).toBe(body);
    expect(modelFacingResult("list_files", { id: "1", content: body }).content).toBe(body);
  });
  it("says when a very large file is cut", () => {
    const out = modelFacingResult("read_file", { id: "1", content: "y".repeat(120_010) }).content;
    expect(out).toContain("[truncated: 10 more characters not shown]");
  });
  it("keeps other tool results short", () => {
    expect(modelFacingResult("write_file", { id: "1", content: "z".repeat(5000) }).content.length).toBeLessThan(1600);
  });
});

describe("project map in the session state (#1028)", () => {
  const ctx = (projectMap: string) => ({ appId: null, appName: null, fileCount: 1, projectMap });

  it("puts the project map in the system prompt after the static part", () => {
    const map = "web/src/App.tsx (1.2KB): App, useThing";
    const { systemPrompt } = prepareTurn(aiConfig, [], "Hi", storeConfig, ctx(map));
    expect(systemPrompt.startsWith(getSystemPrompt())).toBe(true);
    expect(systemPrompt.slice(getSystemPrompt().length)).toContain(map);
  });
});

describe("history trimming stubs old file bodies first (#1029)", () => {
  const body = "x".repeat(40_000);
  const history = (): Message[] => [
    { role: "user", content: "Build it" },
    { role: "assistant", content: "", toolCalls: [{ id: "r1", name: "read_file", input: { path: "a.ts" } }] },
    { role: "tool_result", content: "", toolResults: [{ id: "r1", content: body }] },
    { role: "assistant", content: "", toolCalls: [{ id: "r2", name: "read_file", input: { path: "b.ts" } }] },
    { role: "tool_result", content: "", toolResults: [{ id: "r2", content: body }] },
    { role: "assistant", content: "Done reading." },
  ];

  it("stubs the oldest read_file bodies and keeps every message and pairing", () => {
    const { messages } = prepareTurn(aiConfig, history(), "Next", storeConfig);
    const results = messages.filter((m) => m.role === "tool_result").flatMap((m) => m.toolResults ?? []);
    expect(results.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(results[0].content).toBe(FILE_BODY_STUB);
    expect(results[1].content).toBe(body); // under the limit once the first is stubbed
    expect(messages.some((m) => m.content === "Build it")).toBe(true);
  });

  it("does not touch history that fits, or other tools' results", () => {
    const small = history().slice(0, 3);
    small[2] = { role: "tool_result", content: "", toolResults: [{ id: "r1", content: "short" }] };
    expect(prepareTurn(aiConfig, small, "Next", storeConfig).messages[2].toolResults?.[0].content).toBe("short");

    const other = history();
    other[1] = { role: "assistant", content: "", toolCalls: [{ id: "r1", name: "search_files", input: {} }] };
    const results = prepareTurn(aiConfig, other, "Next", storeConfig)
      .messages.filter((m) => m.role === "tool_result")
      .flatMap((m) => m.toolResults ?? []);
    expect(results.find((r) => r.id === "r1")?.content.length).toBeGreaterThan(1000);
  });

  it("does not mutate the stored history", () => {
    const stored = history();
    prepareTurn(aiConfig, stored, "Next", storeConfig);
    expect(stored[2].toolResults?.[0].content).toBe(body);
  });
});

describe("unchanged re-read within a turn (#1029)", () => {
  const read = async (
    files: Map<string, string>,
    reads: Map<string, string>,
    name = "read_file",
    input: Record<string, unknown> = { path: "a.ts" },
  ) => {
    mockFetch(makeReadFileSSE(name, input));
    const { emit } = makeEmit();
    const outcome = await runAgentStep(aiConfig, prepareTurn(aiConfig, [], "go", storeConfig), files, storeConfig, emit, {}, false, reads);
    if (outcome.kind !== "continue") throw new Error(outcome.kind);
    return outcome.appended[1].toolResults?.[0].content ?? "";
  };

  it("returns the body once, then a short note while the file is unchanged", async () => {
    const files = new Map([["a.ts", "export const a = 1;"]]);
    const reads = new Map<string, string>();
    expect(await read(files, reads)).toBe("     1\texport const a = 1;");
    const again = await read(files, reads);
    expect(again).toContain("unchanged since your last read");
    expect(again).not.toContain("export const a");
  });

  it("returns the body again after the file is written or changed", async () => {
    const files = new Map([["a.ts", "one"]]);
    const reads = new Map<string, string>();
    await read(files, reads);
    await read(files, reads, "write_file", { path: "a.ts", content: "two" });
    expect(reads.has("a.ts")).toBe(false);
    expect(await read(files, reads)).toBe("     1\ttwo");
  });

  it("returns the body again after edit_file, and for a different range of the same file", async () => {
    const files = new Map([["a.ts", "one\ntwo\nthree"]]);
    const reads = new Map<string, string>();
    await read(files, reads);
    await read(files, reads, "edit_file", { path: "a.ts", edits: [{ old_text: "two", new_text: "2" }] });
    expect(reads.has("a.ts")).toBe(false);
    expect(await read(files, reads)).toContain("     2\t2");
    expect(await read(files, reads, "read_file", { path: "a.ts", offset: 3 })).toBe("     3\tthree");
  });

  it("without a reads map, always returns the body", async () => {
    mockFetch(makeReadFileSSE());
    const { emit } = makeEmit();
    const files = new Map([["web/src/App.tsx", "body"]]);
    for (let i = 0; i < 2; i++) {
      const outcome = await runAgentStep(aiConfig, prepareTurn(aiConfig, [], "go", storeConfig), files, storeConfig, emit);
      expect(outcome.kind === "continue" && outcome.appended[1].toolResults?.[0].content).toBe("     1\tbody");
    }
  });
});

describe("ask_user (#1043)", () => {
  it("ends the step with the question, without a tool activity", async () => {
    mockFetch(makeReadFileSSE("ask_user", { question: " Which colour? ", options: ["Blue", "Green", 3, ""] }));
    const files = new Map<string, string>();
    const { run, events } = step(undefined, files);
    const outcome = await run();
    expect(outcome).toMatchObject({ kind: "ask", question: "Which colour?", options: ["Blue", "Green"] });
    if (outcome.kind !== "ask") return;
    expect(outcome.appended[1]?.toolResults).toHaveLength(1);
    expect(events.some((event) => event.type === "tool_result")).toBe(false);
  });

  it("summarises other tasks into the system prompt without sending their threads", () => {
    const prepared = prepareTurn(aiConfig, [], "Go on", storeConfig, {
      appId: null,
      appName: null,
      fileCount: 0,
      projectMap: "",
      taskSummary: '- "Add a timer" (done). Changed: web/src/App.tsx.',
    });
    expect(prepared.systemPrompt).toContain("Earlier tasks in this project");
    expect(prepared.systemPrompt).toContain('"Add a timer" (done)');
  });
});

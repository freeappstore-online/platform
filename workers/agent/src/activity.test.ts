import { describe, expect, it } from "vitest";
import { failedToolResult, publicHistory, safeToolEvent, toolResultEvent } from "./activity";
import { getConfig } from "./config";
import { ToolCallBuffer } from "./providers/tool-progress";
import { executeTool } from "./tools";

describe("public activity boundary", () => {
  it("records exact search counts and bounded references without public source snippets", async () => {
    const call = { id: "search-1", name: "search_files", input: { pattern: "PageHeader" } };
    const files = new Map([
      ["web/src/App.tsx", Array.from({ length: 70 }, () => "PageHeader PRIVATE-SOURCE-MARKER").join("\n")],
      [".env", "PageHeader PRIVATE-SECRET-MARKER"],
      ["web/src/other.tsx", "nothing"],
    ]);
    const result = await executeTool(call, files, getConfig("apps"));
    expect(result.content.split("\n")).toHaveLength(50);
    expect(result.searchResult).toMatchObject({ matchCount: 71, fileCount: 2, referencesLimited: true });
    expect(result.searchResult?.references).toHaveLength(10);
    const emitted = toolResultEvent(call, result);
    const event = safeToolEvent("tool_result", JSON.stringify(emitted), "turn-search")!;
    const history = publicHistory([
      { role: "assistant", content: "", turnId: "turn-search", toolCalls: [call] },
      { role: "tool_result", content: "", turnId: "turn-search", toolResults: [result] },
    ]);
    expect(JSON.parse(event)).toMatchObject({ searchResult: result.searchResult });
    expect(history[1]?.toolResults?.[0]?.searchResult).toEqual(result.searchResult);
    expect(history[1]?.toolResults?.[0]?.content).toContain("71 matches in 2 files");
    expect(JSON.stringify({ event, history })).not.toMatch(/PRIVATE-SOURCE|PRIVATE-SECRET|\.env/);
    const zero = await executeTool({ ...call, input: { pattern: "absent" } }, files, getConfig("apps"));
    expect(toolResultEvent({ ...call, input: { pattern: "absent" } }, zero)).toMatchObject({
      searchResult: { matchCount: 0, fileCount: 0, references: [] },
    });
    expect((await executeTool({ ...call, input: { pattern: 5 } }, files, getConfig("apps"))).isError).toBe(true);
  });
  it("strips full arguments from new and legacy replay events", () => {
    const raw = {
      id: "w1",
      name: "write_file",
      input: { path: "web/src/App.tsx", content: "private-source-marker", apiKey: "secret-marker" },
    };
    const safe = safeToolEvent("tool_call", JSON.stringify(raw), "turn-1")!;
    expect(JSON.parse(safe)).toEqual({
      id: "w1",
      name: "write_file",
      input: { path: "web/src/App.tsx" },
      phase: "queued",
      turnId: "turn-1",
    });
    expect(safe).not.toMatch(/private-source-marker|secret-marker/);
    expect(safeToolEvent("tool_call", '{"bad')).toBeNull();
    expect(safeToolEvent("tool_call", JSON.stringify({ id: "x", name: "unknown-secret-tool", input: raw.input }))).toBeNull();
    expect(JSON.parse(safeToolEvent("tool_result", JSON.stringify({ id: "w1", tool: "write_file" }))!)).toMatchObject({
      phase: "unconfirmed",
    });
  });

  it("keeps results private while recording authoritative failure metadata", () => {
    const messages = publicHistory([
      { role: "user", content: "Build" },
      {
        role: "assistant",
        content: "",
        turnId: "turn-1",
        toolCalls: [{ id: "r1", name: "read_file", input: { path: "web/src/App.tsx", content: "raw-body" } }],
      },
      { role: "tool_result", content: "", turnId: "turn-1", toolResults: [{ id: "r1", content: "secret-file-body", isError: false }] },
      { role: "user", content: "Internal", internal: true },
    ]);
    expect(JSON.stringify(messages)).not.toMatch(/raw-body|secret-file-body/);
    expect(messages[2]?.toolResults).toEqual([{ id: "r1", isError: false, phase: "completed", content: "Read web/src/App.tsx" }]);
    expect(messages[3]?.internal).toBe(true);
    expect(failedToolResult("get_build_logs", { content: "Run 1 — status: failure" })).toBe(false);
    expect(failedToolResult("push_update", { content: "Build failed" })).toBe(true);
    expect(failedToolResult("run_compliance_check", { content: "Compliance: 1 pass, 1 fail\nFAIL: License" })).toBe(true);
  });

  it("reports the path while write arguments are still streaming, retaining content only for execution", () => {
    const buffer = new ToolCallBuffer("w1", "write_file");
    expect(buffer.update()).toHaveLength(1);
    const events = buffer.update(undefined, '{"path":"web/src/App.tsx",');
    expect(JSON.parse(events[0]!.data)).toMatchObject({ name: "write_file", input: { path: "web/src/App.tsx" }, phase: "preparing" });
    expect(buffer.update(undefined, '"content":"private source body"}')).toEqual([]);
    expect(buffer.finish().input.content).toBe("private source body");
    expect(JSON.stringify(events)).not.toContain("private source body");
    const contentFirst = new ToolCallBuffer("w2", "write_file");
    const decoy = contentFirst.update(undefined, JSON.stringify({ content: '"path":"fake/secret"', path: "web/src/Real.tsx" }));
    expect(decoy[0]!.data).not.toContain("fake/secret");
  });
});

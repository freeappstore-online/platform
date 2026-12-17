import { describe, expect, it } from "vitest";
import { formatAgentActivity, formatAgentStatus } from "./agent-observability.js";

describe("MCP agent status formatting", () => {
  it("shows live worker state and bounded sanitized detail", () => {
    const rendered = formatAgentStatus("mcp-user-session", {
      appId: null,
      messageCount: 66,
      devStatus: { state: "working", detail: `Building with Bearer secret-token and ${"x".repeat(36)}` },
    });

    expect(rendered).toContain("Status: working");
    expect(rendered).toContain("Messages: 66");
    expect(rendered).not.toContain("secret-token");
    expect(rendered).not.toContain("x".repeat(36));
  });

  it("reports unknown if an older backend omits devStatus", () => {
    expect(formatAgentStatus("session", {})).toContain("Status: unknown");
  });
});

describe("MCP agent activity formatting", () => {
  it("shows counted search observations and safe locations without raw output", () => {
    const rendered = formatAgentActivity("session", [
      { role: "assistant", toolCalls: [{ id: "s1", name: "search_files", input: { pattern: "PageHeader" } }] },
      {
        role: "tool_result",
        toolResults: [
          {
            id: "s1",
            isError: false,
            content: "PRIVATE SOURCE",
            searchResult: {
              matchCount: 19,
              fileCount: 2,
              references: [
                { path: ".env", line: 1 },
                { path: "web/src/App.tsx", line: 8 },
              ],
              referencesLimited: true,
            },
          },
        ],
      },
      { role: "assistant", toolCalls: [{ id: "s2", name: "search_files", input: { pattern: "password:private-value" } }] },
      { role: "tool_result", toolResults: [{ id: "s2", isError: true, phase: "completed", content: "PRIVATE ERROR" }] },
      { role: "assistant", toolCalls: [{ id: "old", name: "search_files" }] },
      { role: "tool_result", toolResults: [{ id: "old", isError: false }] },
    ]);
    expect(rendered).toContain("Searching project files for “PageHeader”…");
    expect(rendered).toContain("19 matches in 2 files");
    expect(rendered).toContain("web/src/App.tsx:8");
    expect(rendered).toContain("Could not search project files (query hidden)");
    expect(rendered).toContain("result details unavailable");
    for (const hidden of ["PRIVATE SOURCE", "PRIVATE ERROR", ".env", "password:private-value"]) expect(rendered).not.toContain(hidden);
  });

  it("summarizes actual tool_result rows without exposing result payloads", () => {
    const rendered = formatAgentActivity("session", [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "write-1", name: "write_file", input: { path: "src/App.tsx" } },
          { id: "deploy-1", name: "deploy", input: { id: "pitstop-log" } },
        ],
      },
      {
        role: "tool_result",
        content: "",
        toolResults: [
          { id: "write-1", content: "Wrote file: src/App.tsx\nconst secret = 'sk-12345678901234567890';", isError: false },
          { id: "deploy-1", content: "Deploy FAILED: private deployment detail", isError: true },
        ],
      },
    ]);

    expect(rendered).toContain("write_file: completed");
    expect(rendered).toContain("deploy: reported an error");
    expect(rendered).not.toContain("const secret");
    expect(rendered).not.toContain("private deployment detail");
    expect(rendered).not.toContain("sk-12345678901234567890");
  });

  it("omits internal automatic prompts without attributing them to the creator or losing tool actions", () => {
    const rendered = formatAgentActivity("session", [
      { role: "user", content: "Creator asked for a dictionary" },
      { role: "user", internal: true, content: "The tool action above returned an error. Fix and retry automatically." },
      { role: "assistant", toolCalls: [{ id: "check", name: "run_compliance_check" }] },
      { role: "tool_result", toolResults: [{ id: "check", isError: true }] },
    ]);
    expect(rendered).toContain("**user:** Creator asked for a dictionary");
    expect(rendered).not.toContain("The tool action above");
    expect(rendered).toContain("run_compliance_check: reported an error");
    expect(rendered).toContain("3 messages");
  });

  it("bounds the requested history and describes missing outcomes honestly", () => {
    const rendered = formatAgentActivity(
      "session",
      [
        { role: "assistant", toolCalls: [{ id: "missing", name: "create_app" }] },
        { role: "tool_result", content: "", toolResults: [] },
        { role: "user", content: "next" },
      ],
      2,
    );

    expect(rendered).toContain("3 messages, showing 2");
    expect(rendered).toContain("No result details recorded.");
    expect(rendered).not.toContain("[agent → tools]");
  });
});

describe("MCP needs-you state (#1043)", () => {
  it("shows the waiting task's question and how to answer it, without usage", () => {
    const status = formatAgentStatus("s", {
      diagnostics: { turns: [{ id: "t1", status: "needs_input", question: "Which colour?", options: ["Blue", "Green"] }] },
    });
    expect(status).toContain('Needs you: task t1 asks "Which colour?"');
    expect(status).toContain("Suggested answers: Blue | Green");
    expect(status).toContain("agent_build");
    expect(status).not.toContain("Tokens");
    const activity = formatAgentActivity("s", [{ role: "user", content: "restyle" }], 30, null, [
      { id: "t1", status: "needs_input", question: "Which colour?" },
      { id: "t2", status: "completed" },
    ]);
    expect(activity).toContain("Needs you: task t1");
    expect(activity).not.toContain("task t2");
  });
});

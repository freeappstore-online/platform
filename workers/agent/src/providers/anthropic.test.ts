import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicAdapter } from "./anthropic";

afterEach(() => vi.unstubAllGlobals());

describe("AnthropicAdapter", () => {
  it("asks for tool input to stream as it is generated (#1017)", async () => {
    const fetchMock = vi.fn(async () => new Response("bad", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new AnthropicAdapter("key", "claude-sonnet-4-6");
    const tool = { name: "write_file", description: "Write a file", parameters: { type: "object", properties: {} } };
    for await (const _ of adapter.run("system", [{ role: "user", content: "hi" }], [tool])) void _;
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.tools).toEqual([
      {
        name: "write_file",
        description: "Write a file",
        input_schema: tool.parameters,
        eager_input_streaming: true,
        cache_control: { type: "ephemeral" },
      },
    ]);
  });

  async function requestBody(system: string, messages: any[], tools: any[]) {
    const fetchMock = vi.fn(async () => new Response("bad", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new AnthropicAdapter("key", "claude-sonnet-4-6");
    for await (const _ of adapter.run(system, messages, tools)) void _;
    return JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
  }
  const mkTool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });

  it("caches the static system prompt and not the session-state tail (#1027)", async () => {
    const body = await requestBody("static rules\n\n## Current Session State\nfiles: a", [{ role: "user", content: "hi" }], []);
    expect(body.system).toEqual([
      { type: "text", text: "static rules", cache_control: { type: "ephemeral" } },
      { type: "text", text: "\n\n## Current Session State\nfiles: a" },
    ]);
  });

  it("puts one breakpoint on the last tool only, and one on the last message (#1027)", async () => {
    const body = await requestBody(
      "sys",
      [
        { role: "user", content: "first" },
        { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "a", input: {} }] },
        { role: "tool_result", content: "", toolResults: [{ id: "t1", content: "ok" }] },
      ],
      [mkTool("a"), mkTool("b")],
    );
    expect(body.tools[0].cache_control).toBeUndefined();
    expect(body.tools[1].cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages[0].content).toBe("first");
    expect(body.messages[2].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(JSON.stringify(body).match(/cache_control/g)).toHaveLength(3);
  });

  it("reports cache read and write tokens in the usage event (#1027)", async () => {
    const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const stream =
      sse({
        type: "message_start",
        message: { usage: { input_tokens: 5, cache_read_input_tokens: 900, cache_creation_input_tokens: 40 } },
      }) + sse({ type: "message_stop" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200 })),
    );
    const adapter = new AnthropicAdapter("key", "claude-sonnet-4-6");
    const usage: unknown[] = [];
    for await (const e of adapter.run("sys", [{ role: "user", content: "hi" }], [])) {
      if (e.type === "usage") usage.push(JSON.parse(e.data));
    }
    expect(usage).toEqual([{ input: 5, output: 0, cacheRead: 900, cacheWrite: 40 }]);
  });
});

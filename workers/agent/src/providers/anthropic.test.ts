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
      { name: "write_file", description: "Write a file", input_schema: tool.parameters, eager_input_streaming: true },
    ]);
  });
});

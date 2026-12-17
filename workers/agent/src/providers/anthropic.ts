import { BaseAdapter } from "./base";
import { completionError } from "./completion";
import { readSSELines } from "./sse";
import { ToolCallBuffer } from "./tool-progress";
import type { Message, StreamEvent, ToolDef } from "./types";

export class AnthropicAdapter extends BaseAdapter {
  async *run(systemPrompt: string, messages: Message[], tools: ToolDef[]): AsyncGenerator<StreamEvent> {
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: this.maxTokens,
      temperature: this.temperature,
      system: toSystemBlocks(systemPrompt),
      messages: withCacheBreakpoint(toAnthropicMessages(messages)),
      tools: tools.map((t, i) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        // Stream tool input as it is generated: buffered, a large write_file
        // sends nothing for minutes and the idle watchdog stops the turn (#1017).
        eager_input_streaming: true,
        // A breakpoint on the last tool caches every tool definition (#1027).
        ...(i === tools.length - 1 ? { cache_control: EPHEMERAL } : {}),
      })),
      stream: true,
    };

    const base = this.gateway?.baseUrl ?? "https://api.anthropic.com";
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 120_000); // 2-minute ceiling
    let res: Response;
    try {
      res = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          ...this.gateway?.headers,
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeoutId);
      const msg =
        err instanceof Error && err.name === "AbortError"
          ? "Anthropic API timeout: no response after 120s"
          : `Anthropic fetch error: ${String(err)}`;
      yield { type: "error", data: msg };
      return;
    }
    clearTimeout(timeoutId);

    if (!res.ok) {
      const err = await res.text();
      yield { type: "error", data: `Anthropic API error ${res.status}: ${err.slice(0, 500)}` };
      return;
    }

    yield* parseAnthropicSSE(res.body!);
  }
}

const EPHEMERAL = { type: "ephemeral" };

/** The system prompt ends with a per-turn "Current Session State" section. Cache
 *  the static part as its own block so the dynamic tail cannot invalidate it. */
function toSystemBlocks(systemPrompt: string): unknown[] {
  const at = systemPrompt.indexOf("\n\n## Current Session State");
  const staticPart = at === -1 ? systemPrompt : systemPrompt.slice(0, at);
  const blocks: unknown[] = [{ type: "text", text: staticPart, cache_control: EPHEMERAL }];
  if (at !== -1) blocks.push({ type: "text", text: systemPrompt.slice(at) });
  return blocks;
}

/** Breakpoint on the last message: each agent step re-sends the whole prefix
 *  plus new messages, so the next step reads everything up to here from cache. */
function withCacheBreakpoint(messages: unknown[]): unknown[] {
  const last = messages.at(-1) as { role: string; content: unknown } | undefined;
  if (!last) return messages;
  const blocks: any[] = typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...(last.content as any[])];
  if (blocks.length === 0) return messages;
  blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: EPHEMERAL };
  return [...messages.slice(0, -1), { ...last, content: blocks }];
}

function toAnthropicMessages(messages: Message[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const content: unknown[] = [];
      if (m.content) content.push({ type: "text", text: m.content });
      if (m.toolCalls) {
        for (const tc of m.toolCalls) {
          content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.input });
        }
      }
      out.push({ role: "assistant", content });
    } else if (m.role === "tool_result") {
      const content = (m.toolResults || []).map((tr) => ({
        type: "tool_result" as const,
        tool_use_id: tr.id,
        content: tr.content,
        is_error: tr.isError || false,
      }));
      out.push({ role: "user", content });
    }
  }
  return out;
}

async function* parseAnthropicSSE(body: ReadableStream): AsyncGenerator<StreamEvent> {
  const toolCalls = new Map<number, ToolCallBuffer>();
  let stopped = false;
  let reason: unknown;

  for await (const raw of readSSELines(body)) {
    let evt: any;
    try {
      evt = JSON.parse(raw);
    } catch {
      continue;
    }

    if (evt.type === "error") {
      yield { type: "error", data: "Model response interrupted (anthropic/provider-error). Send a message to continue." };
      return;
    }
    if (evt.type === "message_stop") stopped = true;
    if (evt.type === "message_delta" && evt.delta?.stop_reason) reason = evt.delta.stop_reason;
    if (evt.type === "content_block_start") {
      const block = evt.content_block;
      if (block.type === "tool_use") {
        const call = new ToolCallBuffer(block.id, block.name);
        toolCalls.set(evt.index, call);
        yield* call.update();
      }
    } else if (evt.type === "content_block_delta") {
      const delta = evt.delta;
      if (delta.type === "text_delta") {
        yield { type: "text", data: delta.text };
      } else if (delta.type === "input_json_delta") {
        const tc = toolCalls.get(evt.index);
        yield* tc?.update(undefined, delta.partial_json) ?? [];
      }
    } else if (evt.type === "content_block_stop") {
      const tc = toolCalls.get(evt.index);
      if (tc) {
        yield { type: "tool_call", data: JSON.stringify(tc.finish()) };
        toolCalls.delete(evt.index);
      }
    } else if (evt.type === "message_start" && evt.message?.usage) {
      const u = evt.message.usage;
      const usage: Record<string, number> = { input: u.input_tokens || 0, output: 0 };
      if (u.cache_read_input_tokens) usage.cacheRead = u.cache_read_input_tokens;
      if (u.cache_creation_input_tokens) usage.cacheWrite = u.cache_creation_input_tokens;
      yield { type: "usage", data: JSON.stringify(usage) };
    } else if (evt.type === "message_delta" && evt.usage) {
      yield { type: "usage", data: JSON.stringify({ input: 0, output: evt.usage.output_tokens || 0 }) };
    }
  }

  const error = completionError("anthropic", reason, stopped && toolCalls.size === 0);
  if (error) yield error;
  else yield { type: "done", data: "" };
}

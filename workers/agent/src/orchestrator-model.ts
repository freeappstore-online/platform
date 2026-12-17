/** One model round-trip for the orchestrator: its system prompt, the chat, its tools; no file tools. */

import { createAdapter } from "./agent";
import type { GatewayEnv } from "./providers/ai-gateway";
import type { AIConfig, Message, TokenUsage, ToolCall, ToolDef } from "./providers/types";

export interface OrchestratorReply {
  text: string;
  calls: ToolCall[];
  usage: TokenUsage;
  /** Set when the provider failed; text and calls are then empty. */
  error?: string;
}

export async function runOrchestratorModel(
  config: AIConfig,
  system: string,
  messages: Message[],
  tools: ToolDef[],
  gateway: GatewayEnv,
): Promise<OrchestratorReply> {
  const reply: OrchestratorReply = { text: "", calls: [], usage: { input: 0, output: 0 } };
  try {
    for await (const event of createAdapter({ ...config, temperature: 0.2, maxTokens: 2048 }, gateway).run(system, messages, tools)) {
      if (event.type === "text") reply.text += event.data;
      else if (event.type === "tool_call") reply.calls.push(JSON.parse(event.data));
      else if (event.type === "usage") {
        const reported = JSON.parse(event.data) as Partial<TokenUsage>;
        reply.usage.input = Math.max(reply.usage.input, Number(reported.input) || 0);
        reply.usage.output = Math.max(reply.usage.output, Number(reported.output) || 0);
      } else if (event.type === "error") return { text: "", calls: [], usage: reply.usage, error: event.data };
    }
  } catch (err) {
    return { text: "", calls: [], usage: reply.usage, error: String(err) };
  }
  return reply;
}

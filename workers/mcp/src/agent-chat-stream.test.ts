import { describe, expect, it } from "vitest";
import { type ChatProgress, noteChatEvent } from "./agent-chat-stream.js";

const fresh = (): ChatProgress => ({ phases: [], appId: null, engineError: null });

describe("agent_build chat events", () => {
  it("reads the deploy phases the agent emits as deploy_status (#1058)", () => {
    const progress = fresh();
    noteChatEvent(progress, { type: "deploy_status", data: JSON.stringify({ phase: "building", appId: "dice" }) });
    noteChatEvent(progress, { type: "deploy_status", data: JSON.stringify({ phase: "live" }) });
    expect(progress).toEqual({ phases: ["building", "live"], appId: "dice", engineError: null });
  });

  it("keeps an error and ignores a status that is not JSON", () => {
    const progress = fresh();
    noteChatEvent(progress, { type: "deploy_status", data: "nope" });
    noteChatEvent(progress, { type: "error", data: "boom" });
    expect(progress).toEqual({ phases: [], appId: null, engineError: "boom" });
  });
});

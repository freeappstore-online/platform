import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeployDetails, DeployDot, deployStatus } from "./DeployStatusBar";

const retry = { onRetry: () => {}, onSwitchToChat: () => {}, retryConfig: { provider: "openai", model: "test", apiKey: "", temperature: 0.7, maxTokens: 100 } };

describe("deployStatus", () => {
  it("has nothing to report when idle", () => {
    expect(deployStatus(false, null)).toBeNull();
  });
  it("pulses while generating code", () => {
    const html = renderToStaticMarkup(<DeployDot status={deployStatus(true, null)!} />);
    expect(html).toContain("Building");
    expect(html).toContain("bg-warning");
    expect(html).toContain("animate-pulse");
  });
  it.each([
    ["provisioning", "Setting up"], ["pushing", "Pushing code"], ["building", "Building"],
    ["live", "Preview ready"], ["error", "Deploy failed"],
  ])("labels the %s state with token colours", (phase, label) => {
    const html = renderToStaticMarkup(<DeployDot status={deployStatus(false, { phase })!} />);
    expect(html).toContain(label);
    if (phase === "live" || phase === "error") {
      expect(html).toContain(phase === "live" ? "bg-success" : "bg-danger");
      expect(html).not.toContain("animate-pulse");
    } else expect(html).toContain("bg-accent");
    expect(html).not.toContain("style=");
  });
  it("names an active provisioning step", () => {
    expect(deployStatus(false, { phase: "provisioning", steps: [{ name: "Provision repo", status: "active" }] })?.detail).toBe("Provision repo");
  });
  it("puts the full error, the fix and the build logs in the details", () => {
    const deployState = { phase: "error", error: "Typecheck failed: x".repeat(10) };
    const html = renderToStaticMarkup(<DeployDetails status={deployStatus(false, deployState)!} deployState={deployState} appId="demo" {...retry} />);
    expect(html).toContain("Typecheck failed: x".repeat(10));
    expect(html).toContain("Ask agent to fix this");
    expect(html).toContain("github.com/freeappstore-online/demo/actions");
  });
});

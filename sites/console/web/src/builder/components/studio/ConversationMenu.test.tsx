// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetView } from "../../../../../../../packages/cli/src/lib/backlog";
import type { Agent } from "../../hooks/useAgent";
import { ConversationMenu } from "./ConversationMenu";
import type { StudioSettings } from "./types";

vi.mock("./SettingsPanel", () => ({ SettingsPanel: () => null }));
vi.mock("./CopyLogButton", () => ({ CopyLogButton: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const budget: BudgetView = {
  settings: { taskSteps: 25, taskTokens: 1_500_000, projectSteps: 400, projectTokens: 10_000_000 },
  project: { steps: 120, tokens: 2_400_000 },
  task: { id: "t1", steps: 12, tokens: 300_000, stepCap: 50, tokenCap: 3_000_000 },
  paused: false,
};

const settings = { provider: "anthropic", model: "claude-sonnet-4-6", temperature: 0.7, voice: {} } as unknown as StudioSettings;

describe("ConversationMenu budget (#1045)", () => {
  let host: HTMLDivElement;
  const setBudget = vi.fn();
  const mount = async (value: BudgetView | null) => {
    const agent = {
      projects: [], currentProjectId: null, tokensIn: 0, tokensOut: 0, messages: [],
      orchestrator: { provider: null, model: null, budget: value },
      setBudget, setOrchestratorModel: vi.fn(),
    } as unknown as Agent;
    await act(async () => {
      createRoot(host).render(<ConversationMenu agent={agent} settings={settings} onAllProjects={() => {}} />);
    });
    await act(async () => { host.querySelector<HTMLButtonElement>("button[aria-label='Conversation menu']")!.click(); });
  };
  beforeEach(() => { host = document.createElement("div"); document.body.append(host); setBudget.mockReset(); });
  afterEach(() => host.remove());

  it("shows the use against each cap, the running task with its extra allowance, and says when the project is paused", async () => {
    await mount({ ...budget, paused: true });
    const text = host.querySelector("[aria-label='Budget']")!.textContent!;
    expect(text).toContain("project cap reached, backlog paused");
    expect(text).toContain("Steps per task (12 / 50 used)");
    expect(text).toContain("Tokens per task (300,000 / 3,000,000 used)");
    expect(text).toContain("Steps per project (120 / 400 used)");
    expect(text).toContain("Tokens per project (2,400,000 / 10,000,000 used)");
  });

  it("changes a cap on blur and leaves the others out of the request", async () => {
    await mount(budget);
    const input = host.querySelector<HTMLInputElement>("input[aria-label='Steps per project']")!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(input, "800");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(setBudget).toHaveBeenCalledWith({ projectSteps: 800 }, expect.objectContaining({ provider: "anthropic", model: "claude-sonnet-4-6" }));
  });

  it("shows no budget from an older agent worker", async () => {
    await mount(null);
    expect(host.querySelector("[aria-label='Budget']")).toBeNull();
  });
});

describe("ConversationMenu pause (#1049)", () => {
  let host: HTMLDivElement;
  const pauseBacklog = vi.fn();
  const resumeBacklog = vi.fn();
  const mount = async (paused: boolean) => {
    const agent = {
      projects: [], currentProjectId: null, tokensIn: 0, tokensOut: 0, messages: [],
      orchestrator: { provider: null, model: null, budget: null, paused },
      pauseBacklog, resumeBacklog, setOrchestratorModel: vi.fn(),
    } as unknown as Agent;
    await act(async () => {
      createRoot(host).render(<ConversationMenu agent={agent} settings={settings} onAllProjects={() => {}} />);
    });
    await act(async () => { host.querySelector<HTMLButtonElement>("button[aria-label='Conversation menu']")!.click(); });
  };
  const button = (label: RegExp) => [...host.querySelectorAll("button")].find((b) => label.test(b.textContent ?? ""))!;
  beforeEach(() => { host = document.createElement("div"); document.body.append(host); pauseBacklog.mockReset(); resumeBacklog.mockReset(); });
  afterEach(() => host.remove());

  it("pauses a running backlog", async () => {
    await mount(false);
    await act(async () => { button(/Pause backlog/).click(); });
    expect(pauseBacklog).toHaveBeenCalled();
  });

  it("resumes a paused one with the selected model's config", async () => {
    await mount(true);
    await act(async () => { button(/Resume backlog/).click(); });
    expect(resumeBacklog).toHaveBeenCalledWith(expect.objectContaining({ provider: "anthropic", model: "claude-sonnet-4-6" }));
  });
});

import { useState } from "react";
import type { Agent, AIConfig } from "../../hooks/useAgent";
import type { StudioSettings } from "./types";
import { SettingsPanel } from "./SettingsPanel";
import { CopyLogButton } from "./CopyLogButton";
import { getKey, MODEL_OPTIONS } from "../../lib/ai-keys";
import {
  BUDGET_LIMITS,
  type BudgetSettings,
  orchestratorDefaultModel,
} from "../../../../../../../packages/cli/src/lib/backlog";

/**
 * "⋯": everything about this project's conversation in one place — tokens,
 * copying the log, the model and voice for it, and the way back to all projects.
 * Account-wide preferences stay on the one Settings page.
 */
export function ConversationMenu({ agent, settings, onAllProjects }: {
  agent: Agent;
  settings: StudioSettings;
  onAllProjects: () => void;
}) {
  const [open, setOpen] = useState(false);
  const name = agent.projects.find((p) => p.id === agent.currentProjectId)?.name;
  return (
    <div className="shrink-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label="Conversation menu"
        title="Conversation: tokens, copy, model"
        className={`inline-flex min-h-10 min-w-10 cursor-pointer items-center justify-center rounded-control-sm border text-base text-ink ${open ? "bg-(--accent-soft) border-accent" : "bg-transparent border-line"}`}
      >
        ⋯
      </button>
      {open && (
        <div role="dialog" aria-label="Conversation" className="fixed right-2 top-14 z-50 flex w-[min(360px,calc(100vw-1rem))] flex-col gap-2 rounded-control-sm border border-line bg-popover p-3 text-sm shadow-lg">
          <div className="flex items-center gap-2">
            <p className="m-0 min-w-0 flex-1 truncate font-semibold text-ink">{name ?? "Conversation"}</p>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="min-h-8 min-w-8 cursor-pointer border-0 bg-transparent text-muted">✕</button>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted">
            <span className="flex-1 tabular-nums">
              Tokens since this page opened · in <strong className="text-ink">{agent.tokensIn.toLocaleString()}</strong> · out <strong className="text-ink">{agent.tokensOut.toLocaleString()}</strong>
            </span>
            <CopyLogButton agent={agent} provider={settings.provider} model={settings.model} />
          </div>
          <PauseBacklog agent={agent} settings={settings} />
          <SettingsPanel {...settings} />
          <PlannerModel agent={agent} provider={settings.provider} model={settings.model} />
          <Budget agent={agent} settings={settings} />
          <button
            type="button"
            onClick={() => { setOpen(false); onAllProjects(); }}
            className="min-h-10 w-full cursor-pointer rounded-control-sm border border-line bg-paper px-3 text-left font-semibold text-ink"
          >
            ← All projects
          </button>
        </div>
      )}
    </div>
  );
}

/** Hold the backlog: the running task finishes, nothing starts or publishes until Resume (#1049). */
function PauseBacklog({ agent, settings }: { agent: Agent; settings: StudioSettings }) {
  const paused = agent.orchestrator.paused;
  const aiConfig = () => ({ provider: settings.provider, model: settings.model, apiKey: getKey(settings.provider), temperature: settings.temperature, maxTokens: 16384 }) as AIConfig;
  return (
    <button
      type="button"
      onClick={() => void (paused ? agent.resumeBacklog(aiConfig()) : agent.pauseBacklog())}
      title={paused ? "Start the tasks again" : "The running task finishes; nothing else starts or publishes"}
      className="min-h-10 w-full cursor-pointer rounded-control-sm border border-line bg-paper px-3 text-left font-semibold text-ink"
    >
      {paused ? "▶ Resume backlog (paused)" : "⏸ Pause backlog"}
    </button>
  );
}

/** The orchestrator's own model: by default a cheaper one of the selected provider; the user can pick another. */
function PlannerModel({ agent, provider, model }: { agent: Agent; provider: string; model: string }) {
  const options = MODEL_OPTIONS[provider] ?? [];
  const fallback = orchestratorDefaultModel(provider, model);
  const label = options.find((option) => option.value === fallback)?.label ?? fallback;
  const chosen = agent.orchestrator.provider === provider ? agent.orchestrator.model ?? "" : "";
  return (
    <label className="flex items-center gap-2 text-xs text-muted">
      <span className="shrink-0">Planner model</span>
      <select
        value={chosen}
        onChange={(e) => void agent.setOrchestratorModel(provider, e.target.value || null)}
        aria-label="Planner model"
        title="The orchestrator plans tasks and keeps the backlog; it writes no code"
        className="min-h-[38px] min-w-0 flex-1 rounded-control-sm border border-line bg-paper px-2 py-[0.35rem] font-[inherit] text-[0.85rem] text-ink"
      >
        <option value="">Auto · {label}</option>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  );
}

const BUDGET_FIELDS: Array<{ key: keyof BudgetSettings; label: string; scope: "task" | "project"; unit: "steps" | "tokens" }> = [
  { key: "taskSteps", label: "Steps per task", scope: "task", unit: "steps" },
  { key: "taskTokens", label: "Tokens per task", scope: "task", unit: "tokens" },
  { key: "projectSteps", label: "Steps per project", scope: "project", unit: "steps" },
  { key: "projectTokens", label: "Tokens per project", scope: "project", unit: "tokens" },
];

/** Step and token caps for a task and for the whole project, with what has been used (#1045). */
function Budget({ agent, settings }: { agent: Agent; settings: StudioSettings }) {
  const budget = agent.orchestrator.budget;
  if (!budget) return null;
  const aiConfig = () => ({ provider: settings.provider, model: settings.model, apiKey: getKey(settings.provider), temperature: settings.temperature, maxTokens: 16384 }) as AIConfig;
  const used = (scope: "task" | "project", unit: "steps" | "tokens") => (scope === "project" ? budget.project[unit] : budget.task?.[unit] ?? 0);
  const cap = (field: (typeof BUDGET_FIELDS)[number]) =>
    field.scope === "task" && budget.task ? (field.unit === "steps" ? budget.task.stepCap : budget.task.tokenCap) : budget.settings[field.key];
  return (
    <div className="flex flex-col gap-1 text-xs text-muted" aria-label="Budget">
      <p className="m-0 font-semibold text-ink">
        Budget{budget.paused ? " · project cap reached, backlog paused" : ""}
      </p>
      {BUDGET_FIELDS.map((field) => (
        <label key={field.key} className="flex items-center gap-2">
          <span className="min-w-0 flex-1">
            {field.label} <span className="tabular-nums text-ink">({used(field.scope, field.unit).toLocaleString()} / {cap(field).toLocaleString()} used)</span>
          </span>
          <input
            type="number"
            aria-label={field.label}
            min={BUDGET_LIMITS[field.key].min}
            max={BUDGET_LIMITS[field.key].max}
            step={field.unit === "steps" ? 1 : 10_000}
            defaultValue={budget.settings[field.key]}
            key={`${field.key}:${budget.settings[field.key]}`}
            onBlur={(e) => {
              const value = Number(e.target.value);
              if (Number.isFinite(value) && value !== budget.settings[field.key]) void agent.setBudget({ [field.key]: value }, aiConfig());
            }}
            className="min-h-[34px] w-28 rounded-control-sm border border-line bg-paper px-2 py-1 text-right font-[inherit] text-[0.85rem] text-ink"
          />
        </label>
      ))}
    </div>
  );
}

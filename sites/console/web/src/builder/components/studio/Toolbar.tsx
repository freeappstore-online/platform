import { useState } from "react";
import { ProjectPicker } from "../ProjectPicker";
import type { Agent } from "../../hooks/useAgent";
import type { StudioSettings } from "./types";
import { BacklogToggle, ConversationMenu } from "./ConversationMenu";
import { RemoteAiButton } from "../RemoteAiButton";

/** Desktop chat toolbar: project picker · ▶/⏸ backlog · remote AI · ⋯ conversation menu. */
export function Toolbar({ agent, settings, onBackToConsole, onPickProject, onCreateProject, onOpenApp }: {
  agent: Agent;
  settings: StudioSettings;
  onBackToConsole: () => void;
  onPickProject: (id: string) => void;
  onCreateProject: (name: string) => void;
  onOpenApp: (appId: string) => void;
}) {
  const iconBtn = "inline-flex min-h-10 items-center gap-1 rounded-control-sm border py-1 cursor-pointer text-ink";
  const [pickerOpen, setPickerOpen] = useState(false);

  const currentName = agent.projects.find((p) => p.id === agent.currentProjectId)?.name || "Select project";

  return (
    <>
      <div className="flex items-center gap-1 shrink-0 py-[0.4rem] px-2 border-b border-line bg-panel text-[0.78rem] overflow-hidden">
        <button onClick={() => setPickerOpen(true)} className={`${iconBtn} justify-start max-w-[200px] min-w-0 overflow-hidden px-[0.6rem] text-[0.82rem] border-line bg-transparent}`}>
          <span className="truncate min-w-0">{currentName}</span>
          <span className="text-[0.6rem] shrink-0">▼</span>
        </button>
        <span className="ml-auto" />
        <BacklogToggle agent={agent} settings={settings} />
        <RemoteAiButton compact />
        <ConversationMenu agent={agent} settings={settings} onAllProjects={onBackToConsole} />
      </div>
      {pickerOpen && (
        <ProjectPicker
          projects={agent.projects}
          currentId={agent.currentProjectId}
          onSelect={(id) => onPickProject(id)}
          onCreate={onCreateProject}
          onOpenApp={onOpenApp}
          onDelete={async (id) => {
            const wasCurrent = id === agent.currentProjectId;
            await agent.deleteProject(id);
            if (wasCurrent) onBackToConsole();
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </>
  );
}

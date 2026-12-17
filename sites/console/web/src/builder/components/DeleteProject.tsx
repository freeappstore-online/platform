import { useState } from "react";
import type { Project } from "../hooks/useProjects";

/** Whether a project is bound to a published app. Deleting it would not remove the app, so it is kept (#1055). */
export const isPublished = (p: Pick<Project, "appId" | "deployed">) => !!p.appId || p.deployed;

const PUBLISHED_NOTE = "This project is bound to a published app. Deleting it would not remove the app, so it is kept.";

/** Delete one project with an in-page confirm (no browser dialogs). `onDelete` throws the server's reason when refused. */
export function DeleteProject({ project, onDelete }: { project: Project; onDelete: (id: string) => Promise<void> }) {
  const [step, setStep] = useState<"idle" | "confirm" | "busy">("idle");
  const [note, setNote] = useState<string | null>(null);
  const link = "bg-transparent border-0 p-0 cursor-pointer text-xs underline";

  async function confirm() {
    setStep("busy");
    try {
      await onDelete(project.id);
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Could not delete the project.");
      setStep("idle");
    }
  }

  if (step !== "idle") {
    return (
      <div role="alertdialog" aria-label={`Delete ${project.name}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span className="text-ink">Delete "{project.name}" and its chat? This cannot be undone.</span>
        <button onClick={confirm} disabled={step === "busy"} className={`${link} text-danger font-semibold disabled:opacity-50`}>
          {step === "busy" ? "Deleting…" : "Delete"}
        </button>
        <button onClick={() => setStep("idle")} disabled={step === "busy"} className={`${link} text-muted`}>Cancel</button>
      </div>
    );
  }
  return (
    <div className="text-xs">
      <button
        onClick={() => (isPublished(project) ? setNote(PUBLISHED_NOTE) : (setNote(null), setStep("confirm")))}
        aria-label={`Delete ${project.name}`}
        className={`${link} ${isPublished(project) ? "text-muted" : "text-danger"}`}
      >
        Delete
      </button>
      {note && <p role="alert" className="mt-1 mb-0 text-muted">{note}</p>}
    </div>
  );
}

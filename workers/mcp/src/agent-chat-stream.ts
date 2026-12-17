// What agent_build reads from the agent's /chat event stream.

export interface ChatProgress {
  phases: string[];
  appId: string | null;
  engineError: string | null;
}

/** Fold one parsed SSE event into the progress. The agent emits deploy phases as `deploy_status`. */
export function noteChatEvent(progress: ChatProgress, ev: { type?: string; data?: unknown; appId?: unknown }): void {
  if (ev.type === "deploy_status" && typeof ev.data === "string") {
    try {
      const status = JSON.parse(ev.data) as { phase?: string; appId?: string };
      if (status.phase) progress.phases.push(status.phase);
      if (status.appId) progress.appId = status.appId;
    } catch {
      /* not a status */
    }
  }
  if (ev.type === "error" && typeof ev.data === "string") progress.engineError = ev.data.slice(0, 1000);
  if (typeof ev.appId === "string") progress.appId = ev.appId;
}

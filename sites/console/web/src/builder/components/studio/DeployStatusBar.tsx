/** Deployment state: a dot in the preview bar, the full story in its ⓘ popup. */
import type { DeployState, AIConfig } from "../../hooks/useAgent";

export interface DeployStatus { label: string; dot: string; detail: string; error: boolean }

function phaseLabel(deployState: DeployState): string {
  switch (deployState.phase) {
    case "provisioning": {
      const active = (deployState.steps ?? []).find((s) => s.status === "active" || s.status === "running");
      return active ? active.name : "Setting up…";
    }
    case "pushing":
      return "Pushing code…";
    case "building":
      return "Building…";
    default:
      return "";
  }
}

/** The current build/deploy state, or null when there is nothing to report. */
export function deployStatus(isStreaming: boolean, deployState: DeployState | null): DeployStatus | null {
  if (deployState?.phase === "error")
    return { label: "Deploy failed", dot: "bg-danger", detail: deployState.error?.slice(0, 80) ?? "See the details.", error: true };
  if (deployState?.phase === "live") return { label: "Live", dot: "bg-success", detail: "Preview ready", error: false };
  if (deployState?.phase) return { label: "Deploying", dot: "bg-accent animate-pulse", detail: phaseLabel(deployState), error: false };
  if (isStreaming) return { label: "Building", dot: "bg-warning animate-pulse", detail: "Generating app code…", error: false };
  return null;
}

export function DeployDot({ status }: { status: DeployStatus }) {
  const text = `${status.label}${status.detail ? ` · ${status.detail}` : ""}`;
  return <span role="img" aria-label={text} title={text} className={`h-2.5 w-2.5 shrink-0 rounded-full ${status.dot}`} />;
}

export interface DeployDetailsProps {
  status: DeployStatus;
  deployState: DeployState | null;
  appId?: string;
  onRetry: (message: string, config: AIConfig) => void;
  retryConfig: AIConfig;
  onSwitchToChat: () => void;
}

/** The popup part: state, the full error and what to do about it. */
export function DeployDetails({ status, deployState, appId, onRetry, retryConfig, onSwitchToChat }: DeployDetailsProps) {
  const retry = () => {
    const error = deployState?.error ?? "unknown error";
    onSwitchToChat();
    onRetry(`The last deploy failed with the following error. Please fix the issue in the draft; the orchestrator publishes it again when the work is done:\n\n\`\`\`\n${error}\n\`\`\``, retryConfig);
  };
  return (
    <div className="flex flex-col gap-2">
      <p className="m-0 flex items-center gap-2">
        <span className={`h-2 w-2 shrink-0 rounded-full ${status.dot}`} />
        <strong className={status.error ? "text-danger" : "text-ink"}>{status.label}</strong>
        {!status.error && status.detail && <span className="text-muted">{status.detail}</span>}
      </p>
      {status.error && (
        <>
          <pre className="m-0 max-h-[200px] overflow-auto whitespace-pre-wrap rounded-control-sm border border-line bg-paper p-2 font-[monospace] text-xs leading-[1.5] text-ink">
            {(deployState?.error ?? "No error details available.").slice(0, 2000)}
          </pre>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={retry} className="cursor-pointer rounded-control-sm border-0 bg-accent px-2.5 py-1 text-xs font-semibold text-white">↺ Ask agent to fix this</button>
            {appId && (
              <a href={`https://github.com/freeappstore-online/${appId}/actions`} target="_blank" rel="noopener noreferrer" className="rounded-control-sm border border-line px-2.5 py-1 text-xs font-semibold text-muted no-underline">
                Open build logs ↗
              </a>
            )}
          </div>
        </>
      )}
    </div>
  );
}

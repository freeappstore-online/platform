import { useState } from "react";
import { useRemoteAi } from "../hooks/useRemoteAi";

const MCP_URL = "https://mcp.freeappstore.online/mcp";
const GUIDE_URL = "https://freeappstore.online/connect-ai";

const ENDED: Record<string, string> = {
  idle_expired: "Ended after 2 minutes without a request",
  session_expired: "Ended after 15 minutes",
  page_hidden: "Ended when the page was hidden",
  signed_out: "Sign in again to connect",
  daily_activation_limit: "Daily remote AI allowance reached",
  global_daily_activation_limit: "Shared remote AI allowance reached for today",
  session_limit_stop_another_session: "Too many open sessions; stop one elsewhere",
  feature_unavailable: "Remote AI is not available right now",
  runtime_budget_unavailable: "Remote AI is not available right now",
  availability_retry_exhausted: "Lost the connection; press Connect to try again",
  account_changed: "Signed in as someone else; connect again",
};

/**
 * "Connect remote AI": lets an assistant connected to mcp.freeappstore.online
 * drive this builder page through the same buttons a person uses (#1015).
 */
export function RemoteAiButton({ compact = false }: { compact?: boolean }) {
  const { status, error, keep, connect, stop, setKeep } = useRemoteAi();
  const [open, setOpen] = useState(false);
  const live = status === "connecting" || status === "open";
  const dot = status === "open" ? "text-success" : status === "connecting" ? "text-warning" : error ? "text-danger" : "text-muted";
  const label = status === "open" ? "AI connected" : status === "connecting" ? "Connecting…" : "Connect AI";
  const note = !live && error ? (ENDED[error] ?? `Disconnected (${error})`) : null;

  return (
    <div className="shrink-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label={`Remote AI: ${label}`}
        title="Let your AI assistant use this builder"
        className={`inline-flex min-h-10 items-center gap-1 rounded-control-sm border px-2 text-[0.82rem] cursor-pointer text-ink ${open ? "bg-(--accent-soft) border-accent" : "bg-transparent border-line"}`}
      >
        <span aria-hidden className={dot}>●</span>
        {!compact && <span>{label}</span>}
      </button>
      {open && (
        <div role="dialog" aria-label="Remote AI" className="fixed right-2 top-14 z-50 w-[min(300px,calc(100vw-1rem))] rounded-control-sm border border-line bg-popover p-3 text-sm shadow-lg">
          <p className="m-0 mb-2 font-semibold text-ink">Remote AI</p>
          <p className="m-0 mb-2 text-xs text-muted">
            Lets an assistant connected to FreeAppStore (Claude, ChatGPT and others) list your projects, read the chat, send messages and press Publish draft on this page while it stays open. What it reads goes to that assistant's provider.
          </p>
          <p className="m-0 mb-2 text-xs text-muted">
            Connect the assistant to <code className="break-all">{MCP_URL}</code> once (<a href={GUIDE_URL} target="_blank" rel="noopener" className="text-accent">how</a>).
          </p>
          <label className="mb-2 flex min-h-10 cursor-pointer items-start gap-2 text-xs text-ink">
            <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} className="mt-0.5" />
            <span>
              Keep connected while this page is open, on this device, until you stop it.
              <span className="block text-muted">Off: a session ends after 2 idle minutes or 15 minutes in total.</span>
            </span>
          </label>
          <p role="status" className={`m-0 mb-2 text-xs ${note ? "text-danger" : "text-muted"}`}>
            {live ? (status === "open" ? "Available to your assistant now." : "Connecting…") : (note ?? "Off")}
          </p>
          {live ? (
            <button type="button" onClick={() => (keep ? setKeep(false) : stop())} className="min-h-10 w-full rounded-control-sm border border-line bg-paper px-3 font-semibold text-ink cursor-pointer">
              Stop
            </button>
          ) : (
            <button type="button" onClick={connect} className="min-h-10 w-full rounded-control-sm border-0 bg-accent px-3 font-semibold text-white cursor-pointer">
              Connect remote AI
            </button>
          )}
        </div>
      )}
    </div>
  );
}

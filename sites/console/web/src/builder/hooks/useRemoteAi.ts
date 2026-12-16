import { createContext, useCallback, useContext, useEffect, useRef, useState, type MutableRefObject } from "react";
import { RuntimeError, type RuntimeAvailability, type RuntimeSession, type RuntimeStatus } from "@freeappstore/sdk";
import { fas } from "../../fas";
import { builderTools, type BuilderControl } from "../lib/remoteTools";

export type RemoteAiStatus = RuntimeStatus | "off";

export interface RemoteAi {
  status: RemoteAiStatus;
  /** Why the last session ended or failed, as a runtime error code. */
  error: string | null;
  /** Remembered for this account: stay available while the builder is open. */
  keep: boolean;
  connect(): void;
  stop(): void;
  setKeep(on: boolean): void;
  /** The open builder page registers its live actions here; null when no page is mounted. */
  control: MutableRefObject<BuilderControl | null>;
}

// BuilderApp always provides a live session; the inert default lets components render on their own.
const RemoteAiContext = createContext<RemoteAi>({
  status: "off", error: null, keep: false, connect() {}, stop() {}, setKeep() {}, control: { current: null },
});
export const RemoteAiProvider = RemoteAiContext.Provider;

export function useRemoteAi(): RemoteAi {
  return useContext(RemoteAiContext);
}

const keepKey = (accountId: string) => `fas:console:remote-ai-keep:${accountId}`;
function readKeep(accountId: string | null): boolean {
  try { return !!accountId && localStorage.getItem(keepKey(accountId)) === "1"; } catch { return false; }
}

/**
 * One "Connect remote AI" session for the whole builder, so it survives moving
 * between projects. A manual session ends after 2 idle minutes or 15 minutes (#1015);
 * "Keep connected" uses the SDK's remembered availability instead (#1023).
 * Either ends on Stop, sign-out, or leaving the builder.
 */
export function useRemoteAiSession(accountId: string | null): RemoteAi {
  const control = useRef<BuilderControl | null>(null);
  const session = useRef<RuntimeSession | RuntimeAvailability | null>(null);
  const [status, setStatus] = useState<RemoteAiStatus>("off");
  const [error, setError] = useState<string | null>(null);
  const [keep, setKeepState] = useState(() => readKeep(accountId));

  const ended = useCallback((s: RuntimeSession | RuntimeAvailability) => {
    if (session.current !== s) return;
    session.current = null;
    setStatus(s.status);
    setError(s.error?.code ?? null);
  }, []);

  const stop = useCallback(() => {
    const s = session.current;
    session.current = null;
    s?.stop();
    setStatus("off");
    setError(null);
  }, []);

  const start = useCallback((remembered: boolean) => {
    session.current?.stop();
    session.current = null;
    setError(null);
    let s: RuntimeSession | RuntimeAvailability;
    const options = {
      label: /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) ? "VibeCode on my phone" : "VibeCode in my browser",
      tools: builderTools(() => control.current),
      onStatus: (next: RuntimeStatus) => {
        if (next === "closed" || next === "error") ended(s);
        else if (session.current === s) setStatus(next);
      },
    };
    try {
      s = remembered && accountId
        ? fas.runtime.keepAvailable({ ...options, accountId })
        : fas.runtime.expose(options);
    } catch (err) {
      setStatus("error");
      setError(err instanceof RuntimeError ? err.code : "connection_failed");
      return;
    }
    session.current = s;
    if (s.status === "closed" || s.status === "error") ended(s);
    else setStatus(s.status);
  }, [accountId, ended]);

  const connect = useCallback(() => start(keep), [start, keep]);

  const setKeep = useCallback((on: boolean) => {
    if (!accountId) return;
    try {
      if (on) localStorage.setItem(keepKey(accountId), "1");
      else localStorage.removeItem(keepKey(accountId));
    } catch { /* the choice still applies to this page */ }
    setKeepState(on);
    // Turning it on connects; turning it off stops a remembered session.
    if (on) start(true);
    else stop();
  }, [accountId, start, stop]);

  // A remembered choice reconnects when the builder opens for this account.
  // Revoke on sign-out or account change, and when the builder unmounts.
  useEffect(() => {
    const remembered = readKeep(accountId);
    setKeepState(remembered);
    if (remembered) start(true);
    return stop;
  }, [accountId]); // eslint-disable-line react-hooks/exhaustive-deps

  return { status, error, keep, connect, stop, setKeep, control };
}

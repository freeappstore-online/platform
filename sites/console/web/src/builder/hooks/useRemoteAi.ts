import { createContext, useCallback, useContext, useEffect, useRef, useState, type MutableRefObject } from "react";
import { RuntimeError, type RuntimeSession, type RuntimeStatus } from "@freeappstore/sdk";
import { fas } from "../../fas";
import { builderTools, type BuilderControl } from "../lib/remoteTools";

export type RemoteAiStatus = RuntimeStatus | "off";

export interface RemoteAi {
  status: RemoteAiStatus;
  /** Why the last session ended or failed, as a runtime error code. */
  error: string | null;
  connect(): void;
  stop(): void;
  /** The open builder page registers its live actions here; null when no page is mounted. */
  control: MutableRefObject<BuilderControl | null>;
}

// BuilderApp always provides a live session; the inert default lets components render on their own.
const RemoteAiContext = createContext<RemoteAi>({ status: "off", error: null, connect() {}, stop() {}, control: { current: null } });
export const RemoteAiProvider = RemoteAiContext.Provider;

export function useRemoteAi(): RemoteAi {
  return useContext(RemoteAiContext);
}

/**
 * One manual "Connect remote AI" session for the whole builder, so it survives
 * moving between projects. It ends on Stop, sign-out, or leaving the builder (#1015).
 */
export function useRemoteAiSession(accountId: string | null): RemoteAi {
  const control = useRef<BuilderControl | null>(null);
  const session = useRef<RuntimeSession | null>(null);
  const [status, setStatus] = useState<RemoteAiStatus>("off");
  const [error, setError] = useState<string | null>(null);

  const ended = useCallback((s: RuntimeSession) => {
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

  const connect = useCallback(() => {
    session.current?.stop();
    session.current = null;
    setError(null);
    let s: RuntimeSession;
    try {
      s = fas.runtime.expose({
        label: /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) ? "VibeCode on my phone" : "VibeCode in my browser",
        tools: builderTools(() => control.current),
        onStatus: (next) => {
          if (next === "closed" || next === "error") ended(s);
          else if (session.current === s) setStatus(next);
        },
      });
    } catch (err) {
      setStatus("error");
      setError(err instanceof RuntimeError ? err.code : "connection_failed");
      return;
    }
    session.current = s;
    if (s.status === "closed" || s.status === "error") ended(s);
    else setStatus(s.status);
  }, [ended]);

  // Revoke on sign-out or account change, and when the builder unmounts.
  useEffect(() => stop, [accountId, stop]);

  return { status, error, connect, stop, control };
}

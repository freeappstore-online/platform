import { useState, useCallback, useRef, useEffect } from "react";
import { AGENT_URL, API_URL, authHeaders, getSession } from "../lib/api";
import { VAPID_PUBLIC_KEY, urlBase64ToUint8Array } from "../lib/push";
import { useProjects, type Project } from "./useProjects";
import { activityFromEvent, activitySummary, applyActivity, finishActivities, restoreMessages, type ActivityMessage } from "../lib/agent-progress";

import { readPromptTask, upsertPromptTask, type PromptTask } from "../../../../../../packages/cli/src/lib/prompt-tasks";
import { type BudgetSettings, readOrchestratorView, type OrchestratorView } from "../../../../../../packages/cli/src/lib/backlog";
import { useAuth } from "./useAuth";

export type { Project };

/** The full shape returned by useAgent — for typing components that receive it. */
export type Agent = ReturnType<typeof useAgent>;

export type ChatMessage = ActivityMessage;

export interface DeployState {
  phase: string;
  steps?: { name: string; status: string }[];
  appUrl?: string;
  error?: string;
}

export interface AIConfig {
  provider: string;
  model: string;
  apiKey: string;
  temperature: number;
  maxTokens: number;
}

interface AgentStreamEvent {
  type: string;
  data: string;
}

const DEFAULT_MSG: ChatMessage[] = [{ role: "system", content: "Describe the app you want to build." }];

/** A project with no backlog yet (and every project from before the orchestrator). */
export const EMPTY_ORCHESTRATOR: OrchestratorView = {
  items: [], awaitingApproval: false, messages: [], model: null, provider: null, active: false, waiting: [], paused: false, budget: null,
};

export function useAgent() {
  const { user } = useAuth();
  const accountIdRef = useRef(user?.id);
  accountIdRef.current = user?.id;
  const projectsMgr = useProjects();
  const sessionId = projectsMgr.currentId;
  const [tasks, setTasks] = useState<PromptTask[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>(DEFAULT_MSG);
  const [isStreaming, setIsStreaming] = useState(false);
  // The orchestrator (#1044): the project's backlog and the chat with it. The backlog lives on the server
  // and runs one task at a time without this page; this is only its view.
  const [orchestrator, setOrchestrator] = useState<OrchestratorView>(EMPTY_ORCHESTRATOR);
  const [planning, setPlanning] = useState(false);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [tokensIn, setTokensIn] = useState(0);
  const [tokensOut, setTokensOut] = useState(0);
  const [deployState, setDeployState] = useState<DeployState | null>(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  // Set just before loadHistory's setMessages so the D1-sync effect skips that
  // change — loading from the server shouldn't echo straight back to the server.
  const skipNextSyncRef = useRef(false);
  // The request of the turn this view is following. Cleared on a project
  // switch: the agent keeps building server-side, but this view stops following
  // it, so its events can't land in the project now on screen (#589).
  const streamAbortRef = useRef<AbortController | null>(null);
  // Throttle reloads so visibilitychange + focus (which often both fire on
  // return) don't double-hit the server.
  const lastLoadRef = useRef(0);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  // Starts following a task the server runs; set once streamMessage exists.
  const followRef = useRef<() => void>(() => {});

  // Durable persistence: the agent's Durable Object is the authoritative
  // server-side record (it keeps running and saving even if this device
  // disconnects mid-build). D1 is the cross-device + post-eviction backup,
  // written here 500ms after streaming stops — short enough to feel
  // synchronous, long enough to batch the end-of-turn state burst.
  const d1TimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (skipNextSyncRef.current) { skipNextSyncRef.current = false; return; }
    if (isStreaming || messages.length <= 1 || !sessionId) return;
    if (d1TimerRef.current) clearTimeout(d1TimerRef.current);
    d1TimerRef.current = setTimeout(() => {
      const s = getSession();
      if (!s?.token) return;
      fetch(`${API_URL}/v1/agent/sessions/${sessionId}/messages`, {
        method: "PUT",
        headers: authHeaders(s.token),
        body: JSON.stringify({ messages: messages.slice(-300) }),
      }).catch(() => { /* error UI is future work */ });
    }, 500);
    return () => { if (d1TimerRef.current) clearTimeout(d1TimerRef.current); };
  }, [sessionId, messages, isStreaming]);

  // Flush pending messages on tab close / app background so the 500ms debounce
  // window can't drop the last turn. keepalive lets the PUT outlive the page;
  // a plain PUT is idempotent so an occasional redundant flush is harmless.
  useEffect(() => {
    const flush = () => {
      const sid = sessionIdRef.current;
      const msgs = messagesRef.current;
      if (!sid || msgs.length <= 1 || isStreamingRef.current) return;
      const s = getSession();
      if (!s?.token) return;
      fetch(`${API_URL}/v1/agent/sessions/${sid}/messages`, {
        method: "PUT",
        headers: authHeaders(s.token),
        body: JSON.stringify({ messages: msgs.slice(-300) }),
        keepalive: true,
      }).catch(() => {});
    };
    const onHide = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, []);

  // Load authoritative history. Reads the DO first (freshest — includes a turn
  // that finished while this device was backgrounded), falls back to D1 if the
  // DO has evicted (24h idle). Stable across renders; keyed off sessionId only.
  const loadHistory = useCallback(async () => {
    if (!sessionId) { setMessages(DEFAULT_MSG); setTasks([]); setOrchestrator(EMPTY_ORCHESTRATOR); setDeployState(null); return; }
    if (isStreamingRef.current) return; // never clobber a live stream
    lastLoadRef.current = Date.now();
    const s = getSession();
    if (!s?.token) return;
    setIsLoadingHistory(true);
    setHistoryError(false);
    // The user may switch project while this load is in flight: its result
    // then belongs to a project no longer on screen and must not land (#755).
    const accountId = accountIdRef.current;
    const stale = () => sessionIdRef.current !== sessionId || accountIdRef.current !== accountId;
    let d1Ok = false;
    try {
      // 1. Durable Object — authoritative + freshest.
      const doRes = await fetch(`${AGENT_URL}/session/${sessionId}/history`, { headers: authHeaders() });
      if (stale()) return;
      if (doRes.ok) {
        const data = await doRes.json();
        if (stale() || isStreamingRef.current) return;
        setTasks((Array.isArray(data.tasks) ? data.tasks : []).flatMap((row: unknown) => { const task = readPromptTask(row); return task ? [task] : []; }).slice(-50));
        const view = readOrchestratorView(data.orchestrator) ?? EMPTY_ORCHESTRATOR;
        setOrchestrator(view);
        // A task the server started while this page was away: follow it.
        if (view.active) followRef.current();
        const restored = restoreMessages(data.messages || []);
        if (restored.length > 0) {
          if (messagesRef.current.some((m) => m.role === "user") && isStreamingRef.current) return;
          skipNextSyncRef.current = true;
          setMessages(restored);
          setDeployState(data.deployStatus ?? null);
          // Reconcile a deploy that completed while this device was away:
          // the live SSE event that normally flips the project to "deployed"
          // was missed, so sync it from the DO's authoritative state.
          if (data.deployStatus?.phase === "live" && data.appId) {
            projectsMgr.markDeployed(sessionId, data.appId, data.deployStatus.appUrl || "");
          } else if (data.appName) {
            projectsMgr.rename(sessionId, data.appName);
          }
          return;
        }
      }
      setTasks([]); // Task outcomes are authoritative only in the owned DO ledger.
      // A new app may have a proposed backlog and no messages yet: keep what the DO told us.
      if (!doRes.ok) setOrchestrator(EMPTY_ORCHESTRATOR);
      // 2. D1 fallback — survives DO eviction.
      const d1Res = await fetch(`${API_URL}/v1/agent/sessions/${sessionId}`, { headers: authHeaders(s.token) });
      if (stale()) return;
      if (d1Res.ok) {
        d1Ok = true;
        const data = (await d1Res.json()) as { session?: { messages?: ChatMessage[]; deployState?: DeployState | null } };
        if (stale()) return;
        const msgs = data.session?.messages;
        if (messagesRef.current.some((m) => m.role === "user")) return;
        skipNextSyncRef.current = true;
        setMessages(msgs?.length ? restoreMessages(msgs) : DEFAULT_MSG);
        setDeployState(data.session?.deployState ?? null);
      }
      // The DO had no history (it answers an empty list once evicted) and D1
      // failed: no authoritative answer. Showing an empty chat here would let
      // the next turn's save replace the whole saved history (#755).
      if (!d1Ok) setHistoryError(true);
    } catch (err) {
      if (stale()) return;
      if ((err as Error).name !== "AbortError") { console.error("Failed to load history:", err); setHistoryError(true); }
    } finally {
      if (!stale()) setIsLoadingHistory(false);
    }
    // markDeployed/rename are useCallback-stable; depending on the whole
    // projectsMgr object would change identity every render and loop.
  }, [sessionId, user?.id, projectsMgr.markDeployed, projectsMgr.rename]);

  // streamMessage is defined below loadHistory and calls it when a stream could not show a task's outcome.
  const loadHistoryRef = useRef(loadHistory);
  loadHistoryRef.current = loadHistory;

  // Reload on project switch.
  useEffect(() => { loadHistory(); }, [loadHistory]);

  // Reload when the PWA/tab regains focus — this is the "I left mid-build and
  // came back" case. The DO kept working; this surfaces where it got to.
  // visibilitychange + focus often both fire on return, so throttle here
  // (not in loadHistory, which must always run on a project switch).
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastLoadRef.current < 2000) return;
      loadHistory();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [loadHistory]);

  const resetUI = useCallback(() => {
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    isStreamingRef.current = false;
    setIsStreaming(false);
    setMessages(DEFAULT_MSG);
    setOrchestrator(EMPTY_ORCHESTRATOR);
    setPlanning(false);
    setTasks([]);
    setDeployState(null);
    setTokensIn(0);
    setTokensOut(0);
  }, []);

  useEffect(() => { resetUI(); }, [user?.id, resetUI]);

  const createProject = useCallback((name: string) => {
    const id = projectsMgr.create(name);
    resetUI();
    return id;
  }, [projectsMgr, resetUI]);

  const switchProject = useCallback((id: string) => {
    projectsMgr.switchTo(id);
    resetUI();
  }, [projectsMgr, resetUI]);

  /** Open an existing app in VibeCode (#12): switch to a project already bound
   *  to it, else import the app's repo into a new session. The agent only allows
   *  the app's owner or a platform admin. Resolves to the project id; rejects
   *  with the agent's reason. */
  const openApp = useCallback(async (appId: string): Promise<string> => {
    const existing = projectsMgr.projects.find((p) => p.appId === appId);
    if (existing) {
      switchProject(existing.id);
      return existing.id;
    }
    const id = crypto.randomUUID();
    const res = await fetch(`${AGENT_URL}/session/${id}/import`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ appId }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; appUrl?: string; appName?: string };
    if (!res.ok) throw new Error(data.error || `Could not open ${appId} (HTTP ${res.status})`);
    projectsMgr.addImported(id, appId, data.appUrl || `https://${appId}.freeappstore.online`, data.appName || appId);
    resetUI();
    return id;
  }, [projectsMgr, switchProject, resetUI]);

  // Subscribe to push notifications on first interaction
  const pushAsked = useRef(false);
  const subscribePush = useCallback(async () => {
    if (pushAsked.current || !sessionId) return;
    if (typeof Notification === "undefined" || !("serviceWorker" in navigator)) return;
    pushAsked.current = true;
    try {
      const reg = await navigator.serviceWorker.ready;
      // Permission granted but no subscription means the user turned push off
      // in Settings; subscribing again here would undo that (#590).
      if (Notification.permission === "granted" && !(await reg.pushManager.getSubscription())) return;
      if ((await Notification.requestPermission()) !== "granted") return;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });
      await fetch(`${AGENT_URL}/session/${sessionId}/push-subscribe`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(sub.toJSON()),
      });
    } catch { /* push subscription failed — continue without */ }
  }, [sessionId]);

  /** Show the orchestrator's view. Tasks come from the history, so when the view's waiting tasks differ from the ones shown
   *  as waiting (given up, answered elsewhere, a publish held on a repo conflict), the tasks are stale: load them again. */
  const showView = useCallback((view: OrchestratorView) => {
    setOrchestrator(view);
    const shown = tasksRef.current.filter((task) => task.status === "needs_input").map((task) => task.id).sort().join();
    if (shown !== [...view.waiting].sort().join() && !isStreamingRef.current) void loadHistoryRef.current();
  }, []);

  /** Read the orchestrator's state: its chat, the upcoming tasks and whether a task runs. */
  const fetchOrchestrator = useCallback(async (): Promise<OrchestratorView | null> => {
    if (!sessionId) return null;
    const accountId = accountIdRef.current;
    const res = await fetch(`${AGENT_URL}/session/${sessionId}/orchestrator`, { headers: authHeaders() });
    if (!res.ok) return null;
    const view = readOrchestratorView(await res.json());
    if (!view || sessionIdRef.current !== sessionId || accountIdRef.current !== accountId) return null;
    showView(view);
    return view;
  }, [sessionId, showView]);

  /**
   * Follow the server's work: `answer` answers a waiting task (its turn streams back); with no
   * message this attaches to the task that is running. The server starts the next tasks by itself,
   * one at a time; this keeps following them for as long as the page is open (#1044).
   */
  const streamMessage = useCallback(async (message: string | null, aiConfig: AIConfig | null, taskId?: string) => {
    if (!sessionId || isStreamingRef.current) return;
    if (message !== null) subscribePush();
    // The ref changes synchronously so two runs can never start in React's state-update window.
    isStreamingRef.current = true;
    setIsStreaming(true);
    const ctrl = new AbortController();
    streamAbortRef.current = ctrl;
    const accountId = accountIdRef.current;
    const following = () => streamAbortRef.current === ctrl && accountIdRef.current === accountId;
    const localTurnId = taskId ?? crypto.randomUUID();
    let activeTurnId: string = localTurnId;
    const optimistic: ChatMessage[] = message === null ? [] : [{ role: "user", content: message, turnId: localTurnId }, { role: "assistant", content: "", turnId: localTurnId }];
    if (optimistic.length) setMessages((prev) => [...prev, ...optimistic]);
    let waiting = false;
    let assistantText = "";
    let lastEventId: string | null = null;
    // What the turn did, for when it ends without any reply text (#965).
    let deployPhase: string | null = null;
    const turnIds = new Set<string>([localTurnId]);
    let turnActivity: ActivityMessage[] = [];
    const noTextSummary = () =>
      deployPhase === "error"
        ? "The build failed. The details are in the build status. A fix is queued, or the task asks you what to do."
        : activitySummary(turnActivity, turnIds);

    // Update the LAST assistant message in the array
    const updateAssistant = (content: string) => {
      if (!following()) return;
      setMessages((prev) => {
        const updated = [...prev];
        for (let i = updated.length - 1; i >= 0; i--) {
          if (updated[i].role === "assistant" && (updated[i].turnId === activeTurnId || updated[i].turnId === localTurnId)) {
            updated[i] = { ...updated[i], content, turnId: activeTurnId };
            return updated;
          }
        }
        updated.push({ role: "assistant", content, turnId: activeTurnId });
        return updated;
      });
    };

    const handleStreamEvent = (evt: AgentStreamEvent) => {
      if (!following()) return;
      switch (evt.type) {
        case "task": {
          let value: unknown;
          try { value = JSON.parse(evt.data); } catch { break; }
          const task = readPromptTask(value);
          if (!task) break;
          activeTurnId = task.id;
          turnIds.add(task.id);
          if (task.status === "needs_input") waiting = true;
          setTasks((previous) => upsertPromptTask(previous, task));
          setMessages((previous) => {
            const mapped = previous.map((row) => row.turnId === localTurnId ? { ...row, turnId: task.id } : row);
            // A task the server started by itself has no prompt on this page yet.
            return mapped.some((row) => row.turnId === task.id)
              ? mapped
              : [...mapped, { role: "user", content: task.prompt, turnId: task.id }, { role: "assistant", content: "", turnId: task.id }];
          });
          break;
        }
        case "text":
          assistantText += evt.data;
          updateAssistant(assistantText);
          break;
        case "tool_progress":
        case "tool_call":
        case "tool_result": {
          let value: unknown;
          try { value = JSON.parse(evt.data); } catch { break; }
          const activity = activityFromEvent(evt.type, value, activeTurnId, turnActivity);
          if (!activity) break;
          if (activity.turnId) turnIds.add(activity.turnId);
          turnActivity = applyActivity(turnActivity, activity);
          setMessages((previous) => applyActivity(previous, activity));
          break;
        }
        case "usage": {
          const u = JSON.parse(evt.data);
          if (u.input) setTokensIn((p) => p + u.input);
          if (u.output) setTokensOut((p) => p + u.output);
          break;
        }
        case "deploy_status": {
          const ds = JSON.parse(evt.data);
          deployPhase = ds.phase ?? null;
          setDeployState(ds);
          if (ds.phase === "live" && ds.appUrl && sessionId) {
            const host = ds.appUrl.replace("https://", "").split("/")[0].split(".")[0];
            projectsMgr.markDeployed(sessionId, host, ds.appUrl);
            if (document.hidden && Notification.permission === "granted") {
              new Notification("Build complete!", { body: ds.appUrl, icon: "/icons/icon-192.png" });
            }
          }
          if (ds.phase === "error" && document.hidden && Notification.permission === "granted") {
            new Notification("Build failed", { body: ds.error?.slice(0, 100) || "Check VibeCode for details", icon: "/icons/icon-192.png" });
          }
          break;
        }
        case "error":
          assistantText += `\nError: ${evt.data}`;
          updateAssistant(assistantText);
          break;
      }
    };

    const readAgentStream = async (res: Response) => {
      if (!res.body) throw new Error("Empty response body");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      const processBlock = (block: string) => {
        let id: string | null = null;
        const data: string[] = [];
        for (const rawLine of block.split("\n")) {
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (data.length === 0) return;
        let evt: AgentStreamEvent;
        try {
          evt = JSON.parse(data.join("\n"));
        } catch {
          return;
        }
        if (id) lastEventId = id;
        handleStreamEvent(evt);
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split(/\n\n/);
        buf = blocks.pop() || "";
        for (const block of blocks) processBlock(block);
      }
      if (buf.trim()) processBlock(buf);
    };

    const reconnectLive = async () => {
      const headers = authHeaders();
      if (lastEventId) headers["Last-Event-ID"] = lastEventId;
      const res = await fetch(`${AGENT_URL}/session/${sessionId}/live`, { method: "GET", headers, signal: ctrl.signal });
      if (!res.ok) throw new Error(`Live reconnect failed (${res.status})`);
      await readAgentStream(res);
    };

    /** A turn's stream ended: say what it did when it said nothing, and notify a hidden tab. */
    const endTurn = () => {
      if (!assistantText && !waiting) updateAssistant(noTextSummary());
      if (assistantText && document.hidden && Notification.permission === "granted") {
        new Notification("VibeCode", { body: "AI response ready", icon: "/icons/icon-192.png" });
      }
    };

    try {
      if (message === null) {
        await reconnectLive();
        endTurn();
      } else {
        const res = await fetch(`${AGENT_URL}/session/${sessionId}/chat`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ message, aiConfig, ...(taskId ? { taskId } : {}) }),
          signal: ctrl.signal,
        });
        if (!res.ok) {
          if (res.status === 409) {
            // A task is already running: the answer was not accepted, so it is not shown as sent.
            // The task stays waiting and the user can answer again.
            setMessages((previous) => previous.filter((row) => !optimistic.includes(row)));
            await reconnectLive();
            endTurn();
          } else {
            // The endpoint returns JSON ({error|hint}) on validation failures —
            // show the clean message, not the raw envelope. Matches what the
            // server records via recordErrorTurn so reload looks identical.
            const raw = await res.text();
            let msg = raw;
            try { const j = JSON.parse(raw); msg = j.hint || j.error || raw; } catch { /* plain text */ }
            updateAssistant(`Error: ${msg}`);
            return;
          }
        } else {
          await readAgentStream(res);
          endTurn();
        }
      }
      // The server starts the next tasks by itself, one at a time: keep following them.
      for (let i = 0; i < 100 && following(); i++) {
        const view = await fetchOrchestrator();
        if (!view?.active || !following()) break;
        waiting = false; assistantText = ""; lastEventId = null; deployPhase = null; turnActivity = [];
        await reconnectLive();
        endTurn();
      }
    } catch (err) {
      if (!following()) return;
      // A followed task has nothing of ours to annotate; the saved history shows where it got to.
      if (message === null) { await loadHistoryRef.current(); return; }
      const errMsg = (err as Error).message || String(err);
      const isTransient = errMsg.includes("reset") || errMsg.includes("network") || errMsg.includes("Failed to fetch") || errMsg.includes("aborted") || errMsg.includes("ECONNRESET");
      if (isTransient) {
        updateAssistant(`${assistantText}\n\n_Connection lost — reconnecting..._`);
        await new Promise(r => setTimeout(r, 1000));
        try {
          await reconnectLive();
          if (!assistantText && !waiting) updateAssistant(noTextSummary());
        } catch {
          if (!following()) return;
          await loadHistoryRef.current();
          updateAssistant(`${assistantText}\n\nConnection interrupted. Reopen this project to resume from the saved build state.`);
        }
      } else {
        updateAssistant(`Connection error: ${errMsg}`);
      }
    } finally {
      if (following()) {
        // A task that only asked a question has no reply text: the tile shows the question.
        setMessages((previous) => finishActivities(waiting && !assistantText ? previous.filter((row) => !(row.role === "assistant" && row.content === "" && row.turnId === activeTurnId)) : previous, turnIds));
        streamAbortRef.current = null;
        isStreamingRef.current = false;
        setIsStreaming(false);
        // The saved session has each task's real reply and outcome when the stream missed them.
        if (!assistantText && !waiting) void loadHistoryRef.current();
      }
    }
  }, [sessionId, subscribePush, projectsMgr, fetchOrchestrator]);
  followRef.current = () => { if (!isStreamingRef.current) void streamMessage(null, null); };

  /** One call to the orchestrator; the reply is the new backlog. Starts following a task the server began. */
  const callOrchestrator = useCallback(async (path: string, body?: unknown): Promise<OrchestratorView | null> => {
    if (!sessionId) return null;
    const accountId = accountIdRef.current;
    const res = await fetch(`${AGENT_URL}/session/${sessionId}/orchestrator${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: authHeaders(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const view = readOrchestratorView(await res.json());
    if (!view || sessionIdRef.current !== sessionId || accountIdRef.current !== accountId) return null;
    showView(view);
    if (view.active) followRef.current();
    return view;
  }, [sessionId, showView]);

  const withErrorNote = useCallback(async (action: () => Promise<unknown>) => {
    try { await action(); } catch (err) {
      const note = { role: "assistant" as const, content: `Error: ${(err as Error).message || String(err)}`, at: Date.now() };
      setOrchestrator((view) => ({ ...view, messages: [...view.messages, note] }));
    }
  }, []);

  /** A message to the project goes to its orchestrator, which plans tasks and keeps the backlog. */
  const sendMessage = useCallback(async (message: string, aiConfig: AIConfig) => {
    if (!sessionId || !message.trim()) return;
    subscribePush();
    setOrchestrator((view) => ({ ...view, messages: [...view.messages, { role: "user", content: message, at: Date.now() }] }));
    setPlanning(true);
    try { await withErrorNote(() => callOrchestrator("/message", { message, aiConfig })); } finally { setPlanning(false); }
  }, [sessionId, subscribePush, callOrchestrator, withErrorNote]);

  /** Put a prompt in the backlog as it is, with no planning: publish, repair, retry. */
  const addTask = useCallback(async (prompt: string, aiConfig: AIConfig, title?: string) => {
    if (!sessionId || !prompt.trim()) return;
    subscribePush();
    await withErrorNote(() => callOrchestrator("/add", { prompt, aiConfig, ...(title ? { title } : {}) }));
  }, [sessionId, subscribePush, callOrchestrator, withErrorNote]);

  const answerTask = useCallback(async (taskId: string, answer: string, aiConfig: AIConfig) => {
    if (!sessionId || !answer.trim()) return;
    // A publish that keeps failing asks Try again / Stop; the orchestrator answers it, no model reads it (#1049).
    if (tasks.find((task) => task.id === taskId)?.origin === "publish") {
      await withErrorNote(() => callOrchestrator("/answer", { taskId, answer, aiConfig }));
      return;
    }
    await streamMessage(answer, aiConfig, taskId);
  }, [sessionId, streamMessage, tasks, callOrchestrator, withErrorNote]);

  const approveBacklog = useCallback(async (aiConfig: AIConfig) => {
    await withErrorNote(() => callOrchestrator("/approve", { aiConfig }));
  }, [callOrchestrator, withErrorNote]);

  /** The upcoming tasks in a new order (ids of tasks that have not started). */
  const reorderBacklog = useCallback(async (order: string[]) => {
    setOrchestrator((view) => {
      const byId = new Map(view.items.map((item) => [item.id, item]));
      const first = order.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
      return { ...view, items: [...first, ...view.items.filter((item) => !order.includes(item.id))] };
    });
    await withErrorNote(() => callOrchestrator("/reorder", { order }));
  }, [callOrchestrator, withErrorNote]);

  const updateBacklogItem = useCallback(async (id: string, patch: { title?: string; prompt?: string }) => {
    await withErrorNote(() => callOrchestrator("/update", { id, ...patch }));
  }, [callOrchestrator, withErrorNote]);

  const removeBacklogItem = useCallback(async (id: string) => {
    await withErrorNote(() => callOrchestrator("/remove", { id }));
  }, [callOrchestrator, withErrorNote]);

  /** Publish the draft through the orchestrator: the Publish draft button (#1045). A refusal shows as a note in the orchestrator chat. */
  const publishDraft = useCallback(async (aiConfig: AIConfig) => {
    subscribePush();
    await withErrorNote(() => callOrchestrator("/publish", { aiConfig }));
  }, [subscribePush, callOrchestrator, withErrorNote]);

  /** Pause the backlog (a running task finishes) or resume it (#1049). */
  const pauseBacklog = useCallback(async () => {
    await withErrorNote(() => callOrchestrator("/pause", {}));
  }, [callOrchestrator, withErrorNote]);

  const resumeBacklog = useCallback(async (aiConfig: AIConfig) => {
    subscribePush();
    await withErrorNote(() => callOrchestrator("/resume", { aiConfig }));
  }, [subscribePush, callOrchestrator, withErrorNote]);

  /** Change step and token caps; the server keeps the ones left out. A raised project cap starts a held backlog. */
  const setBudget = useCallback(async (budget: Partial<BudgetSettings>, aiConfig: AIConfig) => {
    await withErrorNote(() => callOrchestrator("/settings", { budget, aiConfig }));
  }, [callOrchestrator, withErrorNote]);

  /** The planner's own model for this provider; null goes back to the cheaper default. */
  const setOrchestratorModel = useCallback(async (provider: string, model: string | null) => {
    await withErrorNote(() => callOrchestrator("/settings", { provider, model }));
  }, [callOrchestrator, withErrorNote]);

  // The server runs the backlog without this page. While tasks are upcoming (or running on another
  // device), look now and then so a task it started is followed here.
  const pollNeeded = orchestrator.items.length > 0 || orchestrator.active;
  useEffect(() => {
    if (!sessionId || isStreaming || !pollNeeded) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !isStreamingRef.current) void callOrchestrator("").catch(() => {});
    }, 4000);
    return () => clearInterval(timer);
  }, [sessionId, isStreaming, pollNeeded, callOrchestrator]);

  return {
    messages, tasks, orchestrator, planning, isStreaming, isLoadingHistory, historyError, tokensIn, tokensOut, deployState,
    projects: projectsMgr.projects, currentProjectId: projectsMgr.currentId,
    projectsLoading: projectsMgr.loading, projectsError: projectsMgr.loadError, reloadProjects: projectsMgr.reload,
    sendMessage, addTask, answerTask, approveBacklog, reorderBacklog, updateBacklogItem, removeBacklogItem, setOrchestratorModel, publishDraft, setBudget, pauseBacklog, resumeBacklog,
    createProject, switchProject, openApp, retryHistory: loadHistory, deleteProject: projectsMgr.remove,
  };
}

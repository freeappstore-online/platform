import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Nav } from "../components/Nav";
import { TaskRow, TaskThread, taskMeta, taskStatus } from "../components/PromptTurn";
import { groupTurns } from "../lib/conversation";
import { Backlog } from "../components/Backlog";
import { ChatMessage } from "../components/ChatMessage";
import { WorkspacePreview } from "../components/studio/WorkspacePreview";
import { MyAppsConsole } from "../components/MyAppsConsole";
import { Segmented } from "../components/studio/Segmented";
import { ConversationMenu } from "../components/studio/ConversationMenu";
import { Toolbar } from "../components/studio/Toolbar";
import { DeployDetails, DeployDot, deployStatus } from "../components/studio/DeployStatusBar";
import { RemoteAiButton } from "../components/RemoteAiButton";
import { useRemoteAi } from "../hooks/useRemoteAi";
import type { StudioSettings } from "../components/studio/types";
import { useAuth } from "../hooks/useAuth";
import { useAgent, type AIConfig } from "../hooks/useAgent";
import { useSpeech } from "../hooks/useSpeech";
import { registerConsoleReloadGuard } from "../../console-update";
import { saveBuilderDraft, useBuilderDraftInput } from "../../useBuilderDraftInput";
import { PROVIDERS, MODEL_OPTIONS, fetchVaultStatus, getKey, getDefaultProvider, toVaultProvider, fromVaultProvider, type VaultKeyStatus } from "../lib/ai-keys";


export function Create() {
  const { user, loading, signIn } = useAuth();
  const agent = useAgent();
  const remoteAi = useRemoteAi();
  const speech = useSpeech(user?.id ?? null, agent.currentProjectId);
  const navigate = useNavigate();
  const { id: routeId, taskId } = useParams();
  const [searchParams] = useSearchParams();
  const openAppId = searchParams.get("app");
  const [openError, setOpenError] = useState<string | null>(null);
  const openingRef = useRef<string | null>(null);
  // The URL is the source of truth for which view: /app/:id → that app's chat,
  // bare / → the My Apps console. Pinning /app/:id to the home screen opens
  // straight into one app (iOS captures the current URL on Add to Home Screen).
  const view: "console" | "chat" = routeId ? "chat" : "console";
  const messagesEndRef = useRef<HTMLDivElement>(null);
  // The scrolling chat (orchestrator chat, or the open task's thread) follows new messages only while
  // the user is at its end; scrolled up to read, it stays put (#1050).
  const scrollerRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const onChatScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  // getDefaultProvider drops a stale provider (e.g. legacy "github") that's no
  // longer offered. Ensure the stored model is valid for the chosen provider.
  const [provider, setProvider] = useState(getDefaultProvider);
  const [model, setModel] = useState(() => {
    const p = getDefaultProvider();
    const stored = localStorage.getItem("fas_model");
    const valid = MODEL_OPTIONS[p]?.some((m) => m.value === stored);
    return valid ? stored! : MODEL_OPTIONS[p]?.[0]?.value || "claude-sonnet-4-6";
  });
  const [temperature, setTemperature] = useState(0.7);
  const [vaultKeys, setVaultKeys] = useState<VaultKeyStatus[]>([]);
  const [inputValue, setInputValue] = useBuilderDraftInput(user?.id ?? null, agent.currentProjectId);
  const [visibleCount, setVisibleCount] = useState(10);
  const [mobileTab, setMobileTab] = useState<"chat" | "preview">("chat");
  const [workspaceActive, setWorkspaceActive] = useState(false);
  const wasStreamingRef = useRef({ streaming: false, account: user?.id ?? null, project: agent.currentProjectId });

  // Sync the URL's app id into the selected project.
  useEffect(() => {
    if (routeId && routeId !== agent.currentProjectId) agent.switchProject(routeId);
  }, [routeId]);
  // A route id that is no project (the keys page links back by app slug; stale
  // or mistyped links) would silently show the newest project under the wrong
  // URL. Send it to the project bound to that app, else to the list (#590).
  useEffect(() => {
    // Auth and project loading settle in separate effects. An empty list in
    // between them is not evidence that this draft URL is invalid; successful
    // first-time loading seeds a project, so validation can wait for that list.
    if (!user || loading || !routeId || agent.projectsLoading || agent.projectsError || agent.projects.length === 0) return;
    if (agent.projects.some((p) => p.id === routeId)) return;
    const bound = agent.projects.find((p) => p.appId === routeId);
    navigate(bound ? `/app/${bound.id}` : "/", { replace: true });
  }, [user?.id, loading, routeId, agent.projectsLoading, agent.projectsError, agent.projects]);

  // Auto-speak: when a turn finishes (streaming true→false) and auto-speak is
  // on, read the latest assistant message aloud.
  useEffect(() => {
    const previous = wasStreamingRef.current;
    if (previous.account === (user?.id ?? null) && previous.project === agent.currentProjectId && previous.streaming && !agent.isStreaming && speech.enabled && speech.autoSpeak && speech.supported) {
      const msgs = agent.messages;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === "assistant" && msgs[i].content.trim()) {
          speech.speak(`msg-${i}`, msgs[i].content);
          break;
        }
      }
    }
    wasStreamingRef.current = { streaming: agent.isStreaming, account: user?.id ?? null, project: agent.currentProjectId };
  }, [agent.isStreaming, agent.messages, agent.currentProjectId, user?.id, speech]);

  // Refetch vault status whenever the signed-in user changes (including on
  // post-OAuth-redirect transitions, where the token arrives after Create
  // already mounted). Without [user?.id] this only ran once with no token.
  useEffect(() => {
    if (!user) { setVaultKeys([]); return; }
    fetchVaultStatus().then(setVaultKeys);
  }, [user?.id]);
  useEffect(() => { setWorkspaceActive(false); }, [agent.currentProjectId]);
  useEffect(() => registerConsoleReloadGuard(() => {
    if (agent.isStreaming || workspaceActive) return "Wait for the current build to finish before updating.";
    return null;
  }, () => saveBuilderDraft(user?.id ?? null, agent.currentProjectId, inputValue)), [user?.id, agent.currentProjectId, agent.isStreaming, workspaceActive, inputValue]);

  const vaultMap = new Map(vaultKeys.map((k) => [k.provider, k]));
  const providerCfg = PROVIDERS.find((p) => p.type === provider);
  const hasVaultKey = vaultMap.has(toVaultProvider(provider));
  const isFreeProvider = !!providerCfg?.free;
  const keyReady = isFreeProvider || hasVaultKey || !!getKey(provider);

  useEffect(() => {
    if (!user || keyReady || vaultKeys.length === 0) return;
    const nextProvider = vaultKeys
      .map((k) => fromVaultProvider(k.provider))
      .find((p) => MODEL_OPTIONS[p]?.length);
    if (!nextProvider || nextProvider === provider) return;
    setProvider(nextProvider);
    setModel(MODEL_OPTIONS[nextProvider][0]?.value || "");
  }, [user?.id, keyReady, vaultKeys, provider]);

  const keyStatus = isFreeProvider
    ? { color: "var(--success)", label: "Free · no key needed" }
    : hasVaultKey
    ? { color: "var(--success)", label: "Key in vault" }
    : { color: "var(--warning)", label: "No key — add one" };
  const settings: StudioSettings = {
    provider, setProvider, model, setModel, temperature, setTemperature,
    keyReady, keyStatus,
    voice: speech,
  };
  const aiConfig = () => ({ provider, model, apiKey: getKey(provider), temperature, maxTokens: 16384 } as AIConfig);
  // Send any local key we still have (legacy fallback). If empty, the agent
  // worker resolves the key from the platform vault server-side using the
  // user's auth token — so keys never need to be retyped after Profile setup.
  const send = (msg: string) => agent.sendMessage(msg, aiConfig());
  const waitingTasks = agent.tasks.filter((task) => task.status === "needs_input");
  const publishDraft = () => {
    setMobileTab("chat");
    void agent.publishDraft(aiConfig());
  };
  const upcoming = agent.orchestrator.items;
  const approveBacklog = () => void agent.approveBacklog(aiConfig());
  const resumeBacklog = () => void agent.resumeBacklog(aiConfig());
  const moveUpcoming = (id: string, delta: -1 | 1) => {
    const order = upcoming.map((item) => item.id);
    const from = order.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= order.length) return;
    [order[from], order[to]] = [order[to]!, order[from]!];
    void agent.reorderBacklog(order);
  };
  const currentProject = agent.projects.find((p) => p.id === agent.currentProjectId);
  const appId = currentProject?.appId;
  const previewUrl = currentProject?.appUrl
    || (appId ? `https://${appId}.freeappstore.online` : null);
  const deploy = deployStatus(agent.isStreaming, agent.deployState);
  const iconBtn = "inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-control-sm border border-line text-sm text-ink no-underline";

  // A connected assistant drives this page through the same actions as its buttons (#1015).
  remoteAi.control.current = {
    snapshot: () => ({
      projects: agent.projects,
      projectsLoading: agent.projectsLoading,
      currentProjectId: agent.currentProjectId,
      chatOpen: view === "chat",
      messages: agent.messages,
      isStreaming: agent.isStreaming,
      isLoadingHistory: agent.isLoadingHistory,
      backlog: {
        awaitingApproval: agent.orchestrator.awaitingApproval,
        paused: agent.orchestrator.paused,
        upcoming: upcoming.map(({ id, title, origin, attempt }) => ({ id, title, origin, attempt })),
        budget: agent.orchestrator.budget ?? null,
        recent: agent.orchestrator.messages.slice(-6).map(({ role, content }) => ({ role, content })),
      },
      waitingTasks: waitingTasks.map(({ id, prompt, question, options }) => ({ id, prompt, question: question ?? "", options: options ?? [] })),
      finishedTasks: agent.tasks
        .filter((task) => task.status !== "running" && task.status !== "needs_input" && task.origin !== "publish")
        .slice(-10)
        .map(({ id, title, prompt, status }) => ({ id, title: title ?? prompt, status })),
      deployState: agent.deployState,
      previewUrl,
      provider,
      model,
      keyReady,
      keyStatus: keyStatus.label,
      workspaceActive,
    }),
    newProject: (name) => { const id = agent.createProject(name); navigate(`/app/${id}`); },
    openProject: (id) => navigate(`/app/${id}`),
    send: (msg) => { void send(msg); },
    answerTask: (taskId, answer) => { void agent.answerTask(taskId, answer, aiConfig()); },
    reorderBacklog: (order) => { void agent.reorderBacklog(order); },
    approveBacklog,
    publishDraft,
    pauseBacklog: () => { void agent.pauseBacklog(); },
    resumeBacklog,
  };
  useEffect(() => () => { remoteAi.control.current = null; }, []);

  useEffect(() => {
    if (!followRef.current) return;
    setTimeout(() => messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 50);
  }, [agent.messages, agent.orchestrator.messages.length]);
  // Entering a view: the orchestrator chat, and a task that is running or needs you, open at their latest
  // message; a finished task opens at its start.
  const openTask = taskId ? agent.tasks.find((task) => task.id === taskId) : undefined;
  const openAtEnd = !taskId || openTask?.status === "running" || openTask?.status === "needs_input";
  useEffect(() => {
    if (agent.isLoadingHistory) return;
    followRef.current = openAtEnd;
    setTimeout(() => {
      const el = scrollerRef.current;
      if (el) el.scrollTop = openAtEnd ? el.scrollHeight : 0;
    }, 60);
  }, [agent.currentProjectId, agent.isLoadingHistory, taskId]);
  // Show only the last 10 prompts per app; "Load older" reveals 10 more.
  useEffect(() => { setVisibleCount(10); }, [agent.currentProjectId]);
  useEffect(() => { localStorage.setItem("fas_provider", provider); }, [provider]);
  useEffect(() => { localStorage.setItem("fas_model", model); }, [model]);

  // ?app=<id> (from "Open in VibeCode"): open that existing app, importing its
  // repo unless a project is already bound to it (#12). Waits for the project
  // list so an existing binding is found rather than duplicated.
  useEffect(() => {
    if (!user || !openAppId || agent.projectsLoading || openingRef.current === openAppId) return;
    openingRef.current = openAppId;
    setOpenError(null);
    agent
      .openApp(openAppId)
      .then((id) => navigate(`/app/${id}`, { replace: true }))
      .catch((err: unknown) => {
        setOpenError(`Couldn't open ${openAppId}: ${err instanceof Error ? err.message : String(err)}`);
        navigate("/", { replace: true });
      });
  }, [user?.id, openAppId, agent.projectsLoading]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-[100dvh]">
        <div className="text-center">
          <div className="inline-block w-6 h-6 border-2 rounded-full animate-spin mb-3 border-line border-t-accent"  />
          <p className="text-sm text-muted">Loading...</p>
        </div>
      </div>
    );
  }

  const handleSend = async () => {
    const msg = inputValue.trim();
    if (!msg) return;
    setInputValue("");
    await send(msg);
  };

  if (!user) {
    return (
      <>
        <Nav />
        <main className="flex flex-col items-center justify-center text-center min-h-[60vh] p-[4rem_1.5rem] max-w-[640px] m-[0_auto]">
          <h1 className="font-display text-5xl font-extrabold tracking-tight mb-3 text-ink-strong">VibeCode</h1>
          <p className="text-lg mb-8 text-muted max-w-[480px]">
            Describe the app you want. An AI agent builds your draft. Try it in the preview, then publish when you are ready.
          </p>
          <button onClick={signIn} className="inline-flex items-center gap-2 px-6 py-3 rounded-full font-semibold text-white bg-accent">
            Sign in with GitHub to start
          </button>
          <p className="text-sm mt-3 text-muted">Sign in, add your AI provider key, and start building.</p>
        </main>
      </>
    );
  }

  // Console view — My Apps with search
  if (view === "console") {
    return (
      <div className="flex flex-col h-[100dvh] overflow-hidden">
        <div className="shrink-0"><Nav /></div>
        {(openAppId || openError) && (
          <p role="status" className={`shrink-0 text-sm px-4 py-2 ${(openError ? "text-danger" : "text-muted")} [border-bottom:1px_solid_var(--line)]`} >
            {openError ?? `Opening ${openAppId}…`}
          </p>
        )}
        <MyAppsConsole
          projects={agent.projects}
          loading={agent.projectsLoading}
          error={agent.projectsError}
          onRetry={agent.reloadProjects}
          currentId={agent.currentProjectId}
          onSelect={(id) => navigate(`/app/${id}`)}
          onNewChat={() => { const id = agent.createProject("New App"); navigate(`/app/${id}`); }}
          onDelete={agent.deleteProject}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col h-[100dvh] overflow-hidden">
      {/* Desktop nav */}
      <div className="hidden md:block shrink-0"><Nav /></div>

      {/* Mobile studio bar — single bar: Code/Preview switch · remote AI · ⋯ conversation menu */}
      <div className="flex md:hidden shrink-0 items-center gap-2 p-[0.4rem_0.5rem] border-b border-line bg-panel">
        <Segmented
          value={mobileTab}
          onChange={setMobileTab}
          options={[{ value: "chat", label: "Code" }, { value: "preview", label: previewUrl ? "Preview ●" : "Preview" }]}
        />
        <RemoteAiButton compact />
        <ConversationMenu agent={agent} settings={settings} onAllProjects={() => navigate("/")} />
      </div>

      {(speech.error || speech.speakingId || speech.kokoro.status === "loading") && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line bg-panel px-3 py-2 text-xs">
          <p role={speech.error ? "alert" : "status"} className={`m-0 flex-1 ${speech.error ? "text-danger" : "text-muted"}`}>
            {speech.error || (speech.kokoro.status === "loading" ? `Loading local voice…${speech.kokoro.progress === null ? "" : ` ${Math.round(speech.kokoro.progress * 100)}%`}` : speech.loading ? "Preparing voice…" : "Reading message…")}
          </p>
          {(speech.speakingId || speech.kokoro.status === "loading") && <button type="button" onClick={speech.cancel} className="min-h-9 rounded-control-sm border border-line bg-paper px-2 text-ink cursor-pointer">Stop voice</button>}
        </div>
      )}

      <div className="grid flex-1 min-h-0 grid-cols-1 md:grid-cols-2">
        {/* Chat */}
        <div className={`${`flex flex-col overflow-hidden border-r ${mobileTab !== "chat" ? "hidden md:flex" : ""}`} border-line`} >
          {/* Desktop toolbar (mobile uses the studio bar above) */}
          <div className="hidden md:block">
            <Toolbar
              agent={agent}
              settings={settings}
              onBackToConsole={() => navigate("/")}
              onPickProject={(id: string) => navigate(`/app/${id}`)}
              onCreateProject={(name: string) => { const id = agent.createProject(name); navigate(`/app/${id}`); }}
              onOpenApp={(id: string) => navigate(`/?app=${encodeURIComponent(id)}`)}
            />
          </div>
          {(() => {
            const turns = groupTurns(agent.messages);
            const tasks = new Map(agent.tasks.map((task) => [task.id, task]));
            const renderMessage = ({ message: m, index }: { message: (typeof agent.messages)[number]; index: number }) => {
              const id = `msg-${index}`;
              return (
                <ChatMessage
                  key={id}
                  role={m.role}
                  content={m.content}
                  activity={m.activity}
                  canSpeak={speech.supported}
                  speaking={speech.speakingId === id}
                  onSpeak={() => speech.speak(id, m.content)}
                />
              );
            };
            const loading =
            agent.historyError && agent.messages.length <= 1 ? (
              <div className="self-center text-center py-8">
                <p className="text-sm font-semibold mb-1">Couldn't load this conversation</p>
                <p className="text-xs mb-3 text-muted">Connection issue — your history is safe on the server.</p>
                <button onClick={() => agent.retryHistory()} className="px-4 py-1.5 rounded-lg text-xs font-semibold text-white bg-accent border-0 cursor-pointer">
                  Retry
                </button>
              </div>
            ) : agent.isLoadingHistory && agent.messages.length <= 1 ? (
              <div className="self-center text-center py-8">
                <div className="inline-block w-5 h-5 border-2 rounded-full animate-spin mb-2 border-line border-t-accent"  />
                <p className="text-xs text-muted">Loading conversation…</p>
              </div>
            ) : null;
            // A task's own view: the header stays at the top, the thread scrolls under it.
            if (taskId) {
              const turn = turns.find((row) => row.key === taskId && row.prompt);
              const task = tasks.get(taskId);
              const status = taskStatus(task);
              return (
                <>
                  <div className="shrink-0 border-b border-line px-1.5 py-1 md:px-2">
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button type="button" onClick={() => navigate(`/app/${agent.currentProjectId}`)} aria-label="Back to backlog" title="Back to the backlog" className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-control-sm border border-line bg-paper px-2 text-xs font-semibold text-ink">
                      <span aria-hidden>←</span> Backlog
                    </button>
                    {status && <span title={status[0]} className={`h-2 w-2 shrink-0 rounded-full ${status[1]}`}><span className="sr-only">{status[0]}</span></span>}
                    <h2 className="m-0 min-w-0 flex-1 truncate text-[0.92rem] font-semibold text-ink-strong">{task?.title ?? turn?.prompt?.content ?? "Task"}</h2>
                    {status && <span className="shrink-0 text-xs text-muted">{[status[0], ...taskMeta(task)].join(" · ")}</span>}
                  </div>
                  </div>
                  <div ref={scrollerRef} onScroll={onChatScroll} className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-1.5 md:p-2">
                    {loading}
                    {turn ? (
                      <TaskThread
                        turn={turn}
                        task={task}
                        renderMessage={renderMessage}
                        onAnswer={(answer) => void agent.answerTask(turn.key, answer, aiConfig())}
                        answerDisabled={agent.isStreaming}
                      />
                    ) : (
                      <p className="m-0 text-xs text-muted">This task is not in the project's history.</p>
                    )}
                    <div ref={messagesEndRef} />
                  </div>
                </>
              );
            }
            // The backlog view: the tasks at the top in their own scroll, the orchestrator chat below.
            const rows = turns.filter((turn) => turn.prompt);
            const intro = turns.filter((turn) => !turn.prompt);
            const hidden = Math.max(0, rows.length - visibleCount);
            return (
              <>
                <div aria-label="Backlog" role="region" className="flex max-h-[45%] shrink-0 flex-col gap-1.5 overflow-y-auto border-b border-line p-1.5 md:p-2 empty:hidden">
                {hidden > 0 && (
                  <button
                    onClick={() => setVisibleCount((c) => c + 10)}
                    className="self-center text-xs font-semibold mb-1 px-3 py-1.5 rounded-full bg-panel border border-line text-muted cursor-pointer"
                  >
                    Load {Math.min(10, hidden)} older {hidden === 1 ? "task" : "tasks"}
                  </button>
                )}
                {rows.slice(hidden).map((turn) => (
                  <TaskRow
                    key={turn.key}
                    title={tasks.get(turn.key)?.title ?? turn.prompt?.content ?? ""}
                    task={tasks.get(turn.key)}
                    onOpen={() => navigate(`/app/${agent.currentProjectId}/task/${turn.key}`)}
                  />
                ))}
                <Backlog
                  items={upcoming}
                  awaitingApproval={agent.orchestrator.awaitingApproval}
                  held={waitingTasks.length > 0 && !agent.orchestrator.active}
                  paused={agent.orchestrator.paused}
                  onResume={resumeBacklog}
                  onApprove={approveBacklog}
                  onMove={moveUpcoming}
                  onRemove={(id) => void agent.removeBacklogItem(id)}
                  onEdit={(id, patch) => void agent.updateBacklogItem(id, patch)}
                />
                </div>
                <div ref={scrollerRef} onScroll={onChatScroll} className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-1.5 md:p-2">
                  <div className="flex-1" />
                  {loading}
                  {intro.flatMap((turn) =>
                    turn.items.map((item, j) =>
                      item.kind === "message" ? renderMessage(item) : <p key={`intro-${j}`} className="m-0 text-xs text-muted">{item.text}</p>,
                    ),
                  )}
                  {agent.planning && <p role="status" className="m-0 text-xs text-muted">Planning…</p>}
                  {agent.orchestrator.messages.map((message, index) => (
                    <ChatMessage key={`planner-${index}`} role={message.role} content={message.content} />
                  ))}
                  <div ref={messagesEndRef} />
                </div>
              </>
            );
          })()}
          {!taskId && <div className="flex gap-2 shrink-0 p-[0.5rem_0.75rem] border-t border-line bg-panel">
            <textarea
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
              placeholder="Build me a meditation timer..."
              aria-label="Message"
              rows={1}
              className="flex-1 resize-none border border-line rounded-[0.5rem] p-[0.55rem_0.7rem] bg-paper text-ink text-[1rem] min-h-[44px] max-h-[120px] font-[inherit]"
            />
            <button onClick={handleSend} className="self-end inline-flex items-center justify-center min-h-[44px] min-w-[44px] p-[0.55rem_0.9rem] bg-accent text-white border-0 rounded-control-sm font-[600] text-[1.1rem] cursor-pointer" title="Send to the orchestrator" aria-label="Send" >
              <span aria-hidden>↑</span>
            </button>
          </div>}
        </div>
        {/* Preview */}
        <div className={`flex flex-col overflow-hidden ${mobileTab !== "preview" ? "hidden md:flex" : ""}`}>
          <WorkspacePreview
            accountId={String(user.id)}
            sessionId={agent.currentProjectId}
            isStreaming={agent.isStreaming}
            updateSignal={agent.messages.length}
            liveUrl={previewUrl}
            onActivityChange={setWorkspaceActive}
            alert={deploy?.error}
            actions={<>
              {deploy && <DeployDot status={deploy} />}
              {previewUrl && <a href={previewUrl} target="_blank" rel="noopener" aria-label="Open the app in a new tab" title={previewUrl.replace("https://", "")} className={iconBtn}>↗</a>}
              <button type="button" disabled={agent.isStreaming || workspaceActive || !keyReady} onClick={publishDraft} aria-label="Publish draft" title="Publish draft" className={`${iconBtn} bg-accent text-white border-accent disabled:opacity-50`}>⇪</button>
            </>}
            info={<>
              {previewUrl && <p className="m-0 flex items-center gap-2"><a href={previewUrl} target="_blank" rel="noopener" className="min-w-0 flex-1 truncate font-[monospace] text-accent">{previewUrl.replace("https://", "")} ↗</a>
                {appId && <button type="button" onClick={() => navigate(`/app/${appId}/keys`)} className="shrink-0 cursor-pointer border-0 bg-transparent font-semibold text-muted">APIs</button>}</p>}
              {deploy && <DeployDetails status={deploy} deployState={agent.deployState} appId={appId}
                onRetry={(msg, cfg) => agent.addTask(msg, cfg, "Retry the deploy")}
                retryConfig={{ provider, model, apiKey: getKey(provider), temperature, maxTokens: 16384 } as AIConfig}
                onSwitchToChat={() => setMobileTab("chat")} />}
            </>}
            onRepair={() => {
              setMobileTab("chat");
              void agent.addTask("Fix the current browser preview errors and update the draft. Keep it as a draft; do not deploy.", { provider, model, apiKey: getKey(provider), temperature, maxTokens: 16384 } as AIConfig, "Fix the preview errors");
            }}
          />
        </div>
      </div>
    </div>
  );
}

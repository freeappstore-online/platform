# VibeCode Agent — Architecture

## Overview

The VibeCode agent lets users build and deploy FreeAppStore apps through conversation.
Users describe what they want; an orchestrator plans the work as a backlog of tasks, the AI agent writes
the code task by task, and the orchestrator publishes the draft — all from the browser. User-facing
behaviour (backlog, budgets, controls): [docs/builder.md](../../../docs/builder.md).

```
┌─────────────────────────────────────────────────────────┐
│  freeappstore.online/app/build                              │
│  ┌──────────────────────┐  ┌──────────────────────────┐ │
│  │  Chat panel           │  │  Preview panel           │ │
│  │  (SSE streaming)      │  │  (iframe of deployed app)│ │
│  └──────────┬───────────┘  └──────────────────────────┘ │
└─────────────┼───────────────────────────────────────────┘
              │ POST /session/:id/chat
              ▼
┌─────────────────────────────────────────────────────────┐
│  agent.freeappstore.online (Cloudflare Worker)           │
│  src/index.ts — routes to Durable Objects                │
│                                                          │
│  ┌────────────────────────────────────────────────────┐  │
│  │  AgentSession (Durable Object per session)         │  │
│  │                                                    │  │
│  │  State: messages[], files{}, appId, deployStatus   │  │
│  │                                                    │  │
│  │  Agent Loop (agent.ts):                            │  │
│  │    1. Send messages + tools to AI provider         │  │
│  │    2. Stream text/tool_calls back to client        │  │
│  │    3. Execute file tools locally                   │  │
│  │    4. Return infra tools to session for execution  │  │
│  │    5. Repeat until no more tool calls (one step    │  │
│  │       per alarm, within the task's budget)         │  │
│  │                                                    │  │
│  │  Orchestrator (orchestrator.ts, session.ts):       │  │
│  │    - backlog, one task at a time, fix tasks        │  │
│  │    - publishes: deploy / push_update → GH Actions  │  │
│  │      → R2 (tasks cannot call them)                 │  │
│  │  Task infra tools: get_build_logs, get_ci_results, │  │
│  │    check_deploy_status, etc., fed back to the task │  │
│  └────────────────────────────────────────────────────┘  │
│                                                          │
│  Providers:                                              │
│    github.ts  → models.github.ai (free, uses GH token)  │
│    openai.ts  → api.openai.com                           │
│    anthropic.ts → api.anthropic.com                      │
│    google.ts  → generativelanguage.googleapis.com        │
└─────────────────────────────────────────────────────────┘
              │
              ▼ on deploy
┌─────────────────────────────────────────────────────────┐
│  GitHub (freeappstore-online org)                        │
│  → Creates repo, pushes code                             │
│                                                          │
│  GitHub Actions → R2 (fas-apps bucket)                   │
│  → Auto-deploys on push, preview on {id}.freeappstore.online │
└─────────────────────────────────────────────────────────┘
```

## File Structure

```
platform/agent/
├── docs/
│   ├── ARCHITECTURE.md      ← this file
│   ├── SECRETS.md           ← how to set up secrets
│   └── SECURITY.md          ← security model
├── src/
│   ├── index.ts             ← Worker entry, routing, CORS
│   ├── session.ts           ← Durable Object: state, chat handler, infra execution, orchestrator runs
│   ├── orchestrator.ts      ← Backlog rules, fix tasks, planner tools (pure)
│   ├── budget.ts            ← Step/token budgets per task and project
│   ├── project-limits.ts    ← Project size limits (files, bytes)
│   ├── repo-sync.ts         ← Syncs commits made outside the builder into the draft
│   ├── agent.ts             ← Agent loop: AI call → tool execution → repeat
│   ├── tools.ts             ← Tool definitions + local execution (file ops, compliance)
│   ├── deploy.ts            ← Deploy pipeline: repo + push → GH Actions → R2 (write operations)
│   ├── infra.ts             ← Query tools: build logs, CI, audit, list apps (read ops)
│   ├── infra-exec.ts        ← Infra tool execution + authorization checks
│   ├── template.ts          ← Template files + system prompt
│   └── providers/
│       ├── types.ts          ← Shared types (AIConfig, Message, ToolCall, etc.)
│       ├── anthropic.ts      ← Anthropic Claude adapter (streaming SSE)
│       ├── openai.ts         ← OpenAI adapter (streaming SSE)
│       ├── google.ts         ← Google Gemini adapter (streaming SSE)
│       └── github.ts         ← GitHub Models adapter (extends OpenAI)
├── test.sh                   ← Integration tests (15 tests)
├── wrangler.toml             ← Worker config, DO bindings, vars
├── tsconfig.json
└── package.json
```

## Key Design Decisions

### Durable Objects for session state
Each user project gets its own DO instance (keyed by session UUID). The DO stores:
- `messages[]` — full conversation history (survives refresh)
- `files{}` — virtual filesystem (template files + user code), one storage key per file (`file:<path>`, `base:<path>` for the baseline), within the project limits (5 MB, 200 files, 512 KB per file)
- the prompt tasks (own thread, activity, usage and status each), the backlog (items, `awaitingApproval`, `paused`, failure counts) and the budget state
- `appId` / `appName` — which app was deployed from this session
- `deployStatus` — current deploy pipeline state
- `errors[]` — server-side error log

### The draft follows the repo (#1048)
The session records `repoHead`, the repo commit its `files` and `baselineFiles` match (set by an import, a deploy and every push). Commits pushed from elsewhere (the owner, the app's CI bot) move main past it, and a push of the session's delta would then replace those files with the session's stale copy. So `src/repo-sync.ts` compares the head before every task starts and before every publish: a moved repo is synced into working and baseline (only the files the compare lists, an importable-paths filter, whole-tree fallback), the agent gets a context note and the user an orchestrator message. A file the repo changed that the draft also has unpublished edits to is a conflict: the task or publish waits in `needs_input` (`repoHold:<taskId>`) until the user keeps the repo's version or overwrites it. `push_update` itself refuses any head other than `repoHead`, and the Git Data push passes the expected parent, so a repo that moves mid-publish is retried against the new head rather than overwritten.

### Orchestrator, tasks and budgets (#1042)
Two levels. The **orchestrator** chat (`/orchestrator/*`) plans a backlog (`create_tasks`, `reorder_tasks`, `update_task`, `cancel_task`, `approve_backlog`, `publish`, …); a new app's first backlog waits for approval. **Tasks** run one at a time, in order, each with its own thread. The turn runs server-side: `/chat` persists a pending turn and a Durable Object alarm runs one step at a time, so a closed tab does not stop it.
- **Waiting.** A task's `ask_user({question, options?})` ends the step and sets it to `needs_input`; the answer goes to `/chat` with `taskId` and the task resumes under the same id. Finished tasks take a follow-up the same way. Nothing new starts while a task waits.
- **Fix tasks.** A failed task or publish queues a fix task first, at most 2 attempts per failure and 4 per task. All publishes are one failure root, reset by a successful publish; after 2 failed fixes the publish asks (Try again / Stop, answered via `/orchestrator/answer`).
- **Publishing.** Tasks have no `deploy` or `push_update` tool (the system prompt says so); the orchestrator publishes as an `origin: publish` task through the same infra path (type check #1019 and compliance gate), when finished work is unpublished and the backlog has no more queued work or the task was a `milestone`. Also on request: `POST /orchestrator/publish`. Not while a task waits, a plan awaits approval, or the backlog is paused.
- **Pause.** `POST /orchestrator/pause` and `/resume`: a running task finishes, nothing starts or publishes meanwhile.
- **Budgets** (`budget.ts`, settings via `POST /orchestrator/settings`): a step is one model call. Defaults 25 steps and 1.5M tokens per task (steps clamped 5-60), 400 steps and 10M tokens per project. A task at its cap goes to `needs_input` (Continue with more budget grants one more allowance; Skip this task closes it and starts the next); a reached project cap holds the backlog until raised.
- **Delete.** Owner-only `POST /session/:id/delete` clears the session's Durable Object storage; 409 while a task runs and for a project bound to a published app (the backend's `DELETE /v1/agent/sessions/:id` applies the same rule). It never touches GitHub, R2 or the registry.

### File tools vs infra tools
- **File tools** (write_file, edit_file, read_file, etc.) execute locally in the agent loop — fast, no network. `read_file` pages (2,000 lines / 80k characters); `write_file` and `edit_file` results are capped at 200 KB.
- **Infra tools** execute in the session with access to env secrets. Tasks get the read-only ones (`check_deploy_status`, `get_build_logs`, `get_ci_results`, `get_audit_results`, `list_deployed_apps`, `fetch_url`); `deploy` and `push_update` run only for the orchestrator's publish.
- Results from infra tools are fed back into the conversation so the agent can react to failures

### Provider adapters
All providers implement the same `ProviderAdapter` interface: `run(systemPrompt, messages, tools) → AsyncGenerator<StreamEvent>`.
The adapters handle SSE parsing, tool call accumulation, and token usage tracking.
GitHub Models adapter extends OpenAI (same API, different base URL).

### SSE streaming
The chat endpoint returns `text/event-stream`. Events:
- `text` — streamed text from the AI
- `tool_call` — agent is calling a tool (shown in UI as tool labels)
- `tool_result` — result of a tool execution
- `usage` — token counts (input/output)
- `deploy_status` — deploy pipeline progress (provisioning steps, building, live)
- `error` — error from provider or tool
- `done` — turn complete

### APPNAME replacement
Template files contain `APPNAME` placeholders. At publish, the session replaces them:
- `package.json`, `web/package.json` → app ID (lowercase, e.g. "meditation-timer")
- Everything else → display name (e.g. "Meditation Timer")

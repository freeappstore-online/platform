# VibeCode builder

VibeCode (`freeappstore.online/app/build`) builds an app from plain-English requests. It works on two
levels: an **orchestrator** plans the work as a backlog of tasks, and the **task agent** runs the
tasks one at a time. Everything runs on the server, so closing the tab does not stop a running task.

## The backlog

- You chat with the orchestrator. It turns a request into tasks (up to 30 upcoming, 12 added per call) and
  shows them as the backlog. A new app's first plan waits for your **Approve**; later plans start by themselves.
- Tasks run **one at a time, in order**. You can reorder or remove upcoming tasks; a task that has started cannot move.
- **Pause / resume** with the play/pause button on the bar (or the conversation menu). A running task finishes;
  nothing starts or publishes while paused. Resume starts the next task, or publishes finished work that was waiting.
- A task that needs input stops in **Needs you** (the task agent's `ask_user`, with optional answer buttons). The
  backlog holds until you answer, and the task resumes under the same id with its own thread.

## Task threads

Each task has its own conversation, activity and usage, at `/app/build/app/<project>/task/<task>`. The model sees
its own thread plus a short summary of the other tasks. A completed, failed or interrupted task takes a
**follow-up** in its task screen: it resumes in its own thread with one more step allowance. Publish tasks do not.

## Publishing

Tasks only update the **draft**. They have no `deploy` or `push_update` tool. The orchestrator publishes, as
its own task ("Publish the draft"), after a finished task left unpublished changes and either no queued work
remains or the task was a milestone. It runs the type check and the compliance checks first (payments and ads
are a hard block). Not while a task waits for you, a plan awaits approval or the backlog is paused. The **Publish
draft** button (or `publish` through MCP and Remote AI) publishes on request.

- The first publish of a new app proposes the store listing (id, name, category, icon, description) from the
  task summaries; later publishes are updates.
- A failed task or publish queues a **fix task** at the front of the backlog: at most 2 automatic attempts per
  failure and 4 per task. Every publish failure counts as one failure, and a publish that goes through resets
  it. After 2 failed fixes the publish asks you: **Try again** (from zero) or **Stop**.

## Budgets

A step is one model call; tokens are input plus output. Defaults:

| | Steps | Tokens |
|---|---|---|
| Per task | 25 (range 5-60) | 1.5M |
| Per project | 400 | 10M |

A task at its cap stops in Needs you with **Continue with more budget** (one more full allowance) or
**Skip this task** (ends it and starts the next). A reached project cap holds the backlog and the orchestrator
says so once; raise it to continue. The conversation menu shows use against all four caps and edits them.

## Repo sync

The draft follows the repo. Before every task and every publish the builder compares the repo head with the
commit its files match. Commits made outside the builder (you, or the app's CI bot) are synced in and the agent is
told. If the repo changed a file that the draft also edited, the task or publish waits in Needs you until you
keep the repo's version or overwrite it. A publish never overwrites a head it has not seen.

## Project and file limits

| Limit | Value |
|---|---|
| Source per project | 5 MB, 200 files |
| One file | 512 KB stored; `write_file` and `edit_file` results are capped at 200 KB |
| `read_file` | numbered lines, up to 2,000 lines (80,000 characters) per page; pass `offset` to continue |

`edit_file` replaces exact text (each `old_text` must occur once; all edits apply or none). Files should stay under
about 400 lines; `run_compliance_check` warns above 600. Account-level session limits are in
[Limits](platform-limits.md#vibecode-sessions-creator-console).

## Deleting projects

Delete a project from the project list (confirmed in the page), or clear drafts not opened for 30 days (a preview
list first). Only unpublished drafts can be deleted: a project bound to a published app is refused (the app is
not affected), and so is a project with a running task. Deleting removes the session and its chat, never the
GitHub repo, hosting or store listing.

## Driving it from an assistant

**MCP** ([MCP server](mcp.md)): `agent_build` sends a message to the orchestrator (pass `task_id` to answer a
waiting task or follow up on a finished one); `agent_status`, `agent_activity` and `agent_backlog` read progress,
questions and the backlog; `agent_backlog_edit` has the actions `approve`, `reorder`, `remove`, `publish`,
`pause`, `resume` and `budget`.

**Remote AI** (the builder page, with Connect remote AI, exposes tools through `fas.runtime` while the tab is
open): `list_projects`, `get_conversation` (messages, backlog, `needs_you`, `recent_tasks`, budget use),
`new_project`, `open_project`, `send_message`, `answer_task`, `reorder_backlog`, `approve_backlog`,
`pause_backlog`, `resume_backlog`, `publish_draft`. See [Live app access through MCP](app-runtime.md).

Internals: [`workers/agent/docs/ARCHITECTURE.md`](https://github.com/freeappstore-online/platform/blob/main/workers/agent/docs/ARCHITECTURE.md).

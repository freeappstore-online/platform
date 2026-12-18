# Local AI tasks

Apps can submit a story to a local desktop model for translation without waiting for inference.
The desktop queues the task, translates one sentence at a time, and saves each completed sentence.
The app can retrieve progress and the aligned result later. No FAS server receives private task
content. This is distinct from public community generation and does not publish translations.

## Use the CLI worker with the current Desktop release

This route works with the existing signed FreeAppStore Desktop local bridge. It does not
require the newer native Local AI controls or a new desktop installer.

1. Start your installed FreeAppStore Desktop and your local model server.
2. Update the CLI with `npm install -g @freeappstore/cli`.
3. In a supported app's translation screen, explicitly connect its CLI worker queue.
4. Run `fas local-ai run --app lingualisten --model YOUR_INSTALLED_MODEL` in a terminal.
   For llama.cpp add `--provider openai --endpoint http://127.0.0.1:8080`.
5. Submit a story. Keep the terminal worker running; Ctrl-C stops it safely.

The CLI discovers the current Desktop profile's local connection token without printing it.
It calls only the explicitly selected app's fixed translation-queue tools. Model inference and
task data stay local. No app is opened automatically, and no model is downloaded. See the
[CLI options](cli.md#run-a-local-ai-worker) for an alternate profile/port, state file and one-task mode.

The app's queue is in its own IndexedDB profile. Once claimed, the CLI saves a private local
copy before inference and checkpoints each sentence. It can finish while the app is closed;
it keeps the result until the same app/profile reopens and enables the connection. The worker
identity and claim token survive restarts. A repeated claim recovers that worker's task; there
is no automatic lease expiry that could reassign offline work. If a worker state file is lost,
cancel and retry the task in the app to revoke its old claim. The CLI never delivers an old
claim after cancellation or reset. Pause/cancel can reach a running worker only while the app
is connected; while disconnected the worker may continue its already-claimed local copy.
Removing an app task does not synchronously erase an offline worker's copy; it is discarded
on reconnection when its claim is rejected. Stop the worker before removing its state file.

App authors can opt in after a user action:

```ts
import { exposeLocalTaskQueue } from '@freeappstore/sdk/local-tasks';
const queue = exposeLocalTaskQueue({ appId: 'lingualisten', enabled: false });
// Offer explicit Connect/Disconnect controls. Do not enable on startup.
queue.setEnabled(true);
// queue has the same translate/list/get/action methods as createLocalTasks().
// Close during teardown; IndexedDB tasks remain saved.
queue.close();
```

The bridge exposes only `local_tasks_claim`, `local_tasks_progress`, and
`local_tasks_complete`. Claims are app-local, durably assigned to a worker, and guarded by a
fresh token when the user retries. Checkpoints must extend the exact accepted result prefix;
completion must match the source sentence count. Delivery is idempotent. There is no generic
code execution or app-controlled model endpoint. Enabling this bridge grants local AI clients
access to its translation queue; expose it only after the user's explicit activation.

Transport limits also apply: each task record is at most 700 KB, with 100 retained tasks and
19 MB of content plus reserved error/control space under the 20 MB queue limit. Oversized
results fail visibly while keeping accepted checkpoints. This queue is distinct from the
newer native Desktop queue; the two are not merged automatically. Ordinary browser tabs may
use the existing local bridge subject to the browser's local-network permission controls;
using an app window in Desktop avoids those browser-specific restrictions. Phones cannot
reach a desktop loopback bridge.

## Set up a desktop model

1. Install and run [Ollama](https://docs.ollama.com/) or a local
   [llama.cpp server](https://github.com/ggml-org/llama.cpp/tree/master/tools/server).
   Download a suitable local instruction model separately. Desktop does not download models or
   start model servers. Choose a model whose license permits your use and target languages.
2. In FreeAppStore Desktop Home, open **Local AI**. Choose **Ollama** with endpoint
   `http://127.0.0.1:11434`, or **OpenAI-compatible local server** with its numeric loopback
   address, usually `http://127.0.0.1:8080` for llama.cpp. Enter the installed model name.
   The endpoint must have no API path: Desktop appends `/api/chat` or `/v1/chat/completions`.
3. Select the apps allowed to submit tasks and enable processing. Save the configuration.
4. Open the supported app inside Desktop and submit a translation. Apps using an older SDK
   or without the local-task feature need integration before this option appears.

Only HTTP `127.0.0.1` endpoints are accepted. Redirects, DNS hostnames, LAN/remote hosts,
credentials and custom API paths are refused. Use an installed local model: cloud-tag model
names are rejected. A local server can itself be configured to proxy elsewhere, so use a trusted
local server without remote forwarding. Desktop performs no cloud fallback. The model server
controls GPU use and process priority; Ollama receives a one-thread CPU preference, an 8,192-token
context limit, a 2,048-token output cap, temperature zero and `keep_alive: 0`. These preferences
are not an operating-system CPU/GPU cap. Desktop runs one request at a time and waits one second
between sentences. OpenAI-compatible servers manage their own resource settings.

## Integrate an app

```ts
import { createLocalTasks, splitSentences } from '@freeappstore/sdk/local-tasks';

const tasks = createLocalTasks();
if (!tasks.available) throw new Error('Open this app in FreeAppStore Desktop');

const source = 'The fox walked through the forest. It was a cold morning.';
const task = await tasks.translate({
  id: crypto.randomUUID(), // persist this ID before submitting if retries are possible
  sentences: splitSentences(source, 'en'),
  sourceLanguage: 'en',
  targetLanguage: 'zh-Hans',
});
// No inference wait here: the response confirms the task was saved locally.
const current = await tasks.get(task.id);
for (let i = 0; i < current.result.length; i++) {
  console.log(current.sentences[i], current.result[i]);
}
await tasks.action(task.id, 'pause');
await tasks.action(task.id, 'resume');
```

`list()` returns this app's tasks. `get(id)` returns the task including exact original sentences,
languages, `result` (a partial, index-aligned translation array), timestamps, status and an optional
error. Status is `queued`, `running`, `paused`, `completed`, `failed` or `cancelled`.
A completed task has one translated string per original sentence. App IDs are derived from the
host's app window and never accepted from the page. Only the app's own top-level origin may use
the IPC channel. Pages cannot choose the endpoint, configure models or grant permissions.

Use `action(id, 'pause' | 'resume' | 'cancel' | 'retry' | 'remove')`. Pause/cancel abort current
inference and discard late responses; completed sentences are retained. Resume handles a paused
task; retry handles failed/cancelled tasks from the last completed sentence. Remove deletes the
desktop task and its result. Reusing the same app-local task ID with identical input returns the
existing task; different input is rejected. Source text and languages are fixed at submission.
The model configuration is the current Home configuration; changing it aborts current inference
and requeues the current sentence. Existing completed sentences remain unchanged.

`splitSentences(text, locale)` uses `Intl.Segmenter`; concatenating its returned sentences
reconstructs nonblank source text exactly, including spacing. Pass explicit sentence boundaries
when your content has reviewed alignment. The model sees neighbouring source sentences for
context but translates only the selected sentence. JSON shape, response completion and nonempty
output are checked; semantic accuracy is not guaranteed. Display model output as plain text and
allow users to inspect it before publishing or treating it as an authoritative translation.

## Persistence, lifecycle and limits

The queue lives in `local-tasks.json` in Desktop's local profile, written with an atomic rename
and owner-only file permissions on systems that support them. It is private device storage,
not encrypted storage or an account backup. It is scoped by desktop profile and app origin,
not by the app's signed-in FAS account. Sign-out does not delete it. A different account using
the same desktop profile and app can see its tasks. Use a separate OS profile on shared machines,
or remove private tasks before changing users. Revoking an app stops new submissions and running
work for it; the app can still list/remove its own previously saved tasks.

Closing an app or Home window leaves Desktop running in the tray, where work continues. Quitting
Desktop or sleeping the computer stops progress. Restart resumes queued work and an interrupted
sentence, keeping completed sentence checkpoints. A request may take up to 30 minutes; exceeding
that deadline fails the task for manual retry. There is no scheduled wake or background browser
service. Missing/unavailable models fail visibly and require retry after fixing the connection.
Global disable pauses queue processing without deleting tasks. Corrupt or unwritable queue files
fail closed and show a Home error; the damaged file is preserved for recovery.

Limits: 100 retained tasks, 20 MB total serialized queue, 500 sentences per task, 4,000 characters
per sentence and 200,000 source characters per task; model responses are at most 64 KB and each
translation at most 16,000 characters. Remove old tasks to release storage. Do not poll an inactive
app; refresh on opening or poll conservatively only while its progress view is visible.

The native channel requires the app inside FreeAppStore Desktop on the same computer as the
model server. Ordinary browser tabs and phones cannot submit to the native channel. There is no cloud
mailbox, unattended phone-to-desktop handoff or remote access to the local model. Apps may separately
use the existing explicitly activated [live device exchange](live.md) or user-held files to move
finished content, with their usual availability and size limits.

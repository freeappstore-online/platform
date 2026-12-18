# Generation nodes

Any signed-in FAS user can manage their own computers in **Generate → Nodes** at
<https://freeappstore.online/app/generate>. No creator or administrator role is required.

Install Node.js 22+, FFmpeg on the service PATH, and the published CLI:

```sh
npm install -g @freeappstore/cli
fas node pair --label "My computer"
fas node install --model kokoro@v1.0
fas node run --app books --mode low
```

Approve the pairing link in the owning FAS account. The worker receives its own
revocable device credential, stored privately in `~/.fas/node`. It expires after
90 days. `--state-dir` selects another profile. Stop the worker before pairing
again or running `fas node remove`; a profile lock prevents concurrent workers
and credential changes. `fas node status` prints non-secret connection metadata.

Models are installed explicitly from checksum-pinned packages. Repeat `--app`
and `--model` for more permitted apps and installed models. Account policy can
restrict this local allowlist but cannot expand it or install models.

The dashboard shows status, last seen, sentence progress, submitted/failed counts
since worker start, model capabilities and requested versus applied settings.
Owners can pause/resume, select idle/low mode, restrict apps or revoke a node.
Policy is checked every 30 seconds; stale status begins after 90 seconds.

Both modes use one inference thread and request low OS priority. Low mode rests
three times the measured synthesis time between sentences; this is pacing, not
a fixed CPU ceiling. Low free memory holds either mode. Idle mode also checks
system load and requires `--activity-file /absolute/activity.json`.

The local monitor writes `{busy, reason, observedAt}` with epoch milliseconds.
Missing, invalid or older than 30 seconds means hold. Busy observations hold both
modes; reasons include `coder_busy`, `ci_busy`, `power` and `thermal`. Local checks
run every two seconds. Pause, revocation and local holds cancel native inference;
loss of the control connection stops the worker. Unfinished leases expire.

Generic low mode without a monitor does not detect coders/CI, power or thermal
state. Serge's machine-setup supplies a PAGS/GitHub runner adapter and macOS user
service integration; actual rollout and unsupported platforms are tracked there.

This headless queue generates owner-defined public narration through the existing
claim, lease, quarantine and verification APIs. Private LLM translation remains
a separate local queue. Heartbeats contain bounded status metadata and IDs, never
job text, audio, credentials or coding prompts. See [community generation](community-generation.md).

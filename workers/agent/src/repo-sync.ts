/**
 * Keep a VibeCode session in step with its app's repo (#1048).
 *
 * The session records the commit its files and baseline correspond to (`repoHead`:
 * the commit it imported or last pushed). Commits pushed from elsewhere (the
 * owner's machine, the app's own CI bot) move main past it. Pushing the session's
 * delta then replaces those files with the session's stale copy, so before any
 * task starts and before any push the session is brought up to date from the repo.
 * A file the repo changed that the session has unpublished edits to is a conflict:
 * nothing is overwritten until the user picks a side.
 */
import { PROJECT_MAX_BYTES, PROJECT_MAX_FILE_BYTES, PROJECT_MAX_FILES, projectBytes } from "./project-limits";
import { fetchRepoFiles, isImportablePath } from "./repo-import";

/** Paths the repo changed since the recorded commit: the new content, or null when removed. */
export type RepoChanges = Map<string, string | null>;

/** The compare API lists at most 300 files; a response that long may be cut short. */
const COMPARE_FILE_LIMIT = 300;
/** Marks a push refused because the repo moved; the session syncs and publishes again. */
export const REPO_MOVED_PREFIX = "Not pushed: the repo moved";

function headers(agentName: string, token: string | undefined, accept = "application/vnd.github+json"): Record<string, string> {
  const h: Record<string, string> = { Accept: accept, "User-Agent": agentName };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

/** The commit main points at, or null when GitHub would not say. */
export async function fetchRepoHead(repo: string, agentName: string, token?: string): Promise<string | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/git/ref/heads/main`, { headers: headers(agentName, token) });
    if (!res.ok) return null;
    const sha = ((await res.json()) as { object?: { sha?: string } }).object?.sha;
    return typeof sha === "string" && sha ? sha : null;
  } catch {
    return null;
  }
}

type Fetched = { ok: true; changes: RepoChanges; skipped: string[] } | { ok: false; error: string };

/** The importable files `from..to` touched, read at `to`. Null when the compare API can't give a complete answer. */
async function changesBetween(repo: string, from: string, to: string, agentName: string, token?: string): Promise<Fetched | null> {
  let data: { status?: string; files?: { filename: string; status: string; previous_filename?: string }[] };
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/compare/${from}...${to}`, { headers: headers(agentName, token) });
    if (!res.ok) return null;
    data = await res.json();
  } catch {
    return null;
  }
  if (data.status === "identical") return { ok: true, changes: new Map(), skipped: [] };
  // Only a linear history lists exactly what changed; after a force push the diff is not the repo's story.
  if (data.status !== "ahead" || !data.files || data.files.length >= COMPARE_FILE_LIMIT) return null;

  const changes: RepoChanges = new Map();
  const present: string[] = [];
  for (const file of data.files) {
    if (file.status === "renamed" && file.previous_filename && isImportablePath(file.previous_filename))
      changes.set(file.previous_filename, null);
    if (!isImportablePath(file.filename)) continue;
    if (file.status === "removed") changes.set(file.filename, null);
    else present.push(file.filename);
  }
  const skipped: string[] = [];
  for (let i = 0; i < present.length; i += 10) {
    const batch = present.slice(i, i + 10);
    const texts = await Promise.all(
      batch.map(async (path) => {
        const res = await fetch(
          `https://api.github.com/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${to}`,
          {
            headers: headers(agentName, token, "application/vnd.github.raw+json"),
          },
        );
        return res.ok ? await res.text() : null;
      }),
    );
    for (const [index, path] of batch.entries()) {
      const text = texts[index];
      if (text === null || text === undefined) return { ok: false, error: `Could not read ${path} from ${repo}; try again.` };
      if (new TextEncoder().encode(text).length > PROJECT_MAX_FILE_BYTES) skipped.push(path);
      else changes.set(path, text);
    }
  }
  return { ok: true, changes, skipped };
}

/** The whole repo against the baseline, for when the compare API can't say what changed. */
async function changesFromTree(repo: string, baseline: Record<string, string>, agentName: string, token?: string): Promise<Fetched> {
  const imported = await fetchRepoFiles(repo, agentName, token);
  if (!imported.ok) return { ok: false, error: imported.error };
  const changes: RepoChanges = new Map();
  for (const [path, content] of Object.entries(imported.files)) if (baseline[path] !== content) changes.set(path, content);
  for (const path of Object.keys(baseline)) if (isImportablePath(path) && !(path in imported.files)) changes.set(path, null);
  return { ok: true, changes, skipped: [] };
}

export interface SyncPlan {
  /** Repo changes the session has no unpublished edit against: taken as they are. */
  clean: RepoChanges;
  /** Files the repo changed and the session has unpublished edits to. */
  conflicts: string[];
}

/**
 * Three-way: the baseline is what the repo held when the session last synced,
 * the session's files are baseline plus its edits, `changes` is the repo's side.
 */
export function planSync(files: Record<string, string>, baseline: Record<string, string>, changes: RepoChanges): SyncPlan {
  const clean: RepoChanges = new Map();
  const conflicts: string[] = [];
  for (const [path, repoValue] of changes) {
    const base = baseline[path] ?? null;
    if (repoValue === base) continue;
    const mine = files[path] ?? null;
    if (mine === base || mine === repoValue) clean.set(path, repoValue);
    else conflicts.push(path);
  }
  return { clean, conflicts: conflicts.sort() };
}

function applyChange(record: Record<string, string>, path: string, value: string | null): void {
  if (value === null) delete record[path];
  else record[path] = value;
}

/** `keep_repo` drops the session's edits to conflicting files; `keep_mine` keeps them and lets the next push replace the repo's version. */
export type ConflictPolicy = "keep_repo" | "keep_mine";

export type RepoSyncResult =
  | { status: "current"; head: string }
  | {
      status: "synced";
      head: string;
      added: string[];
      updated: string[];
      removed: string[];
      skipped: string[];
      kept: string[];
      note: string;
    }
  | { status: "conflict"; head: string; conflicts: string[]; changed: string[] }
  | { status: "unknown"; error: string };

const list = (paths: string[]) => `${paths.slice(0, 8).join(", ")}${paths.length > 8 ? `, +${paths.length - 8} more` : ""}`;

function syncNote(
  r: { added: string[]; updated: string[]; removed: string[]; skipped: string[]; kept: string[] },
  from: string,
  to: string,
): string {
  const parts = [
    r.updated.length ? `updated ${list(r.updated)}` : "",
    r.added.length ? `added ${list(r.added)}` : "",
    r.removed.length ? `removed ${list(r.removed)}` : "",
  ].filter(Boolean);
  const lines = [
    `The app's repo changed outside the builder (${from.slice(0, 7)}..${to.slice(0, 7)}); the draft was brought up to date first: ${parts.join("; ")}.`,
  ];
  if (r.kept.length) lines.push(`Kept the draft's own unpublished version of ${list(r.kept)}; the next publish replaces the repo's.`);
  if (r.skipped.length) lines.push(`Not imported (too large): ${list(r.skipped)}.`);
  return lines.join(" ");
}

/**
 * Compare the repo's head with `recorded` and, when it moved, bring `files` and
 * `baseline` (mutated in place on "synced") up to date from the repo. Without a
 * recorded commit (a session from before #1048) the head is adopted as is.
 */
export async function syncFromRepo(args: {
  repo: string;
  recorded: string | undefined;
  files: Record<string, string>;
  baseline: Record<string, string>;
  agentName: string;
  token?: string;
  policy?: ConflictPolicy;
}): Promise<RepoSyncResult> {
  const { repo, recorded, files, baseline, agentName, token, policy } = args;
  const head = await fetchRepoHead(repo, agentName, token);
  if (!head) return { status: "unknown", error: `Could not read the head of ${repo}` };
  if (!recorded || head === recorded) return { status: "current", head };

  const fetched =
    (await changesBetween(repo, recorded, head, agentName, token)) ?? (await changesFromTree(repo, baseline, agentName, token));
  if (!fetched.ok) return { status: "unknown", error: fetched.error };
  const { clean, conflicts } = planSync(files, baseline, fetched.changes);
  if (conflicts.length && !policy) return { status: "conflict", head, conflicts, changed: [...clean.keys(), ...conflicts].sort() };
  if (clean.size === 0 && conflicts.length === 0 && fetched.skipped.length === 0) return { status: "current", head };

  const nextFiles = { ...files };
  const nextBaseline = { ...baseline };
  for (const [path, value] of clean) {
    applyChange(nextFiles, path, value);
    applyChange(nextBaseline, path, value);
  }
  for (const path of conflicts) {
    const value = fetched.changes.get(path) ?? null;
    applyChange(nextBaseline, path, value);
    if (policy === "keep_repo") applyChange(nextFiles, path, value);
  }
  const names = Object.keys(nextFiles);
  if (names.length > PROJECT_MAX_FILES || projectBytes(Object.values(nextFiles)) > PROJECT_MAX_BYTES) {
    return {
      status: "unknown",
      error: `The repo's changes would put the draft over the project limits (${PROJECT_MAX_FILES} files, ${Math.round(PROJECT_MAX_BYTES / 1024 / 1024)} MB)`,
    };
  }

  const applied = [...clean.keys(), ...(policy === "keep_repo" ? conflicts : [])];
  const added = applied.filter((p) => fetched.changes.get(p) !== null && !(p in files));
  const removed = applied.filter((p) => fetched.changes.get(p) === null);
  const updated = applied.filter((p) => !added.includes(p) && !removed.includes(p));
  const kept = policy === "keep_mine" ? conflicts : [];
  for (const key of Object.keys(files)) delete files[key];
  Object.assign(files, nextFiles);
  for (const key of Object.keys(baseline)) delete baseline[key];
  Object.assign(baseline, nextBaseline);
  const result = { added, updated, removed, skipped: fetched.skipped, kept };
  return { status: "synced", head, ...result, note: syncNote(result, recorded, head) };
}

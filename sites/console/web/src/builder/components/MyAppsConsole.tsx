import { useEffect, useState } from "react";
import type { Project, ProjectsLoadError } from "../hooks/useProjects";
import { useAuth } from "../hooks/useAuth";
import { useAppStatuses, type DevStatus } from "../hooks/useAppStatuses";
import { RemoteAiButton } from "./RemoteAiButton";
import { DeleteProject, isPublished } from "./DeleteProject";

/** A draft not changed for this long is offered for cleanup (#1055). */
export const STALE_DRAFT_MS = 30 * 24 * 60 * 60 * 1000;

export function MyAppsConsole({ projects, loading, error, onRetry, currentId, onSelect, onNewChat, onDelete }: {
  projects: Project[];
  loading: boolean;
  error: ProjectsLoadError;
  onRetry: () => void;
  currentId: string | null;
  onSelect: (id: string) => void;
  onNewChat: () => void;
  /** Delete a draft project; throws the reason when refused. */
  onDelete: (id: string) => Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<"edited" | "name">(() => (localStorage.getItem("fas_apps_sort") as "edited" | "name") || "edited");
  useEffect(() => { localStorage.setItem("fas_apps_sort", sort); }, [sort]);
  const statuses = useAppStatuses(projects.map((p) => p.id));

  const q = search.toLowerCase();
  const sorter = (a: Project, b: Project) =>
    sort === "name" ? a.name.localeCompare(b.name) : (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  const filtered = projects
    .filter((p) => !q || p.name.toLowerCase().includes(q) || p.appId?.toLowerCase().includes(q))
    .slice()
    .sort(sorter);

  const stale = projects.filter((p) => !isPublished(p) && p.id !== currentId && Date.now() - (p.updatedAt ?? 0) > STALE_DRAFT_MS);

  const deployed = filtered.filter((p) => p.deployed);
  const drafts = filtered.filter((p) => !p.deployed);

  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden">
      <div className="container py-6 max-w-[720px]">
        {/* "Projects", not "My Apps": the console's Apps page is the list of apps (#588). */}
        <div className="flex items-center justify-between gap-2 mb-5">
          <h1 className="text-lg font-bold text-ink">Projects</h1>
          <div className="flex items-center gap-2">
          <RemoteAiButton />
          <button
            onClick={onNewChat}
            title="New app"
            aria-label="New app"
            className="rounded-lg font-semibold text-white inline-flex items-center justify-center gap-1.5 shrink-0 bg-accent border-0 cursor-pointer min-h-[40px] p-[0_0.85rem] text-[0.9rem]"
          >
            <span aria-hidden className="text-[1.1rem] leading-[1]">+</span>
            <span className="hidden sm:inline">New App</span>
          </button>
          </div>
        </div>

        {/* Search + sort */}
        <div className="mb-5 flex gap-2">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search apps..."
            className="flex-1 p-3 rounded-xl border text-sm bg-panel border-line text-ink"
          />
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as "edited" | "name")}
            aria-label="Sort apps"
            className="rounded-xl border text-sm px-3 bg-panel border-line text-ink"
          >
            <option value="edited">Last edited</option>
            <option value="name">Name</option>
          </select>
        </div>

        {loading && (
          <div className="text-center py-12">
            <div className="inline-block w-6 h-6 border-2 rounded-full animate-spin mb-3 border-line border-t-accent"  />
            <p className="text-sm text-muted">Loading your apps…</p>
          </div>
        )}

        {/* Load failure — distinguish expired session from connection issues */}
        {!loading && error && projects.length === 0 && (
          <div className="text-center py-12">
            {error === 'auth' ? (
              <AuthExpiredBanner />
            ) : (
              <>
                <p className="text-sm font-semibold mb-1">Couldn't load your apps</p>
                <p className="text-xs mb-4 text-muted">
                  Your apps are safe on the server — this was a connection issue.
                </p>
                <button onClick={onRetry} className="px-5 py-2 rounded-lg text-sm font-semibold text-white bg-accent border-0 cursor-pointer">
                  Retry
                </button>
              </>
            )}
          </div>
        )}

        {!loading && !error && projects.length <= 1 && !projects[0]?.deployed && (
          <div className="text-center py-12">
            <p className="text-lg font-semibold mb-2">No apps yet</p>
            <p className="text-sm mb-6 text-muted">
              Describe what you want to build and the AI agent will create it for you.
            </p>
            <button
              onClick={() => { if (projects[0]) onSelect(projects[0].id); else onNewChat(); }}
              className="px-6 py-3 rounded-xl font-semibold text-white bg-accent border-0 cursor-pointer"
            >
              Build your first app
            </button>
          </div>
        )}

        {/* Drafts first — work-in-progress is what you usually came back for */}
        {drafts.length > 0 && (
          <div className="mb-6">
            <div className="flex items-center justify-between gap-2 mb-3">
              <h2 className="text-xs font-bold uppercase m-0 tracking-wide text-muted">Drafts ({drafts.length})</h2>
              {stale.length > 0 && <StaleDrafts drafts={stale} onDelete={onDelete} />}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {drafts.map((p) => (
                <div key={p.id} className="min-w-0">
                  <AppCard project={p} status={statuses.get(p.id)} isCurrent={p.id === currentId} onSelect={onSelect} />
                  <div className="px-4 pt-1.5"><DeleteProject project={p} onDelete={onDelete} /></div>
                </div>
              ))}
            </div>
          </div>
        )}

        {deployed.length > 0 && (
          <div>
            <h2 className="text-xs font-bold uppercase mb-3 tracking-wide text-muted">Live ({deployed.length})</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {deployed.map((p) => (
                <div key={p.id} className="min-w-0">
                  <AppCard project={p} status={statuses.get(p.id)} isCurrent={p.id === currentId} onSelect={onSelect} />
                  <div className="px-4 pt-1.5"><DeleteProject project={p} onDelete={onDelete} /></div>
                </div>
              ))}
            </div>
          </div>
        )}

        {filtered.length === 0 && search && (
          <p className="text-center py-8 text-sm text-muted">No apps matching "{search}"</p>
        )}
      </div>
    </div>
  );
}

/** Clear drafts nobody changed for 30 days: preview the list, confirm in the page, then delete one by one (a refused one stays). */
function StaleDrafts({ drafts, onDelete }: { drafts: Project[]; onDelete: (id: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    let kept = 0;
    for (const p of drafts) await onDelete(p.id).catch(() => { kept++; });
    setBusy(false);
    setOpen(false);
    setResult(kept ? `${kept} could not be deleted (a task may be running).` : null);
  }

  return (
    <div className="text-xs text-right">
      {!open && (
        <button onClick={() => setOpen(true)} className="bg-transparent border-0 p-0 cursor-pointer text-xs underline text-muted">
          Clean up {drafts.length} old draft{drafts.length === 1 ? "" : "s"}…
        </button>
      )}
      {result && <p role="status" className="m-0 mt-1 text-muted">{result}</p>}
      {open && (
        <div role="alertdialog" aria-label="Delete old drafts" className="text-left p-3 border rounded-control border-line bg-panel">
          <p className="m-0 mb-2 text-ink">These drafts have not changed for 30 days. Delete them and their chats? This cannot be undone.</p>
          <ul className="m-0 mb-2 pl-4 text-muted">
            {drafts.map((p) => <li key={p.id}>{p.name}</li>)}
          </ul>
          <button onClick={run} disabled={busy} className="mr-3 bg-transparent border-0 p-0 cursor-pointer text-xs font-semibold text-danger disabled:opacity-50">
            {busy ? "Deleting…" : `Delete ${drafts.length}`}
          </button>
          <button onClick={() => setOpen(false)} disabled={busy} className="bg-transparent border-0 p-0 cursor-pointer text-xs text-muted">Cancel</button>
        </div>
      )}
    </div>
  );
}

function AppCard({ project, status, isCurrent, onSelect }: {
  project: Project;
  status?: DevStatus;
  isCurrent: boolean;
  onSelect: (id: string) => void;
}) {

  // Dot + label combine dev status (working/error) with resting state (live/draft).
  const working = status?.state === "working" || status?.state === "deploying";
  const errored = status?.state === "error";
  const dotClass = working ? "bg-warning text-warning" : errored ? "bg-danger text-danger" : project.deployed ? "bg-success text-success" : "bg-(--line-strong) text-(--line-strong)";
  const label = working || errored
    ? status!.detail
    : project.appId
    ? `${project.appId}.freeappstore.online`
    : "Draft";
  const labelClass = working ? "text-warning" : errored ? "text-danger" : "text-muted";

  return (
    <button
      onClick={() => onSelect(project.id)}
      className={`w-full text-left p-4 border rounded-control shadow-control hover:shadow-(--shadow-lg) hover:-translate-y-px transition-[box-shadow,border-color,transform] duration-150 ease-[ease] cursor-pointer ${isCurrent ? "bg-(--accent-soft) border-accent" : "bg-panel border-line hover:border-(--line-strong)"}`}
    >
      <div className="flex items-center gap-2 mb-1 min-w-0">
        <span
          className={`w-2 h-2 rounded-full shrink-0 ${dotClass} ${working ? "status-pulse" : ""}`}
        />
        <span className="text-sm font-semibold truncate text-ink-strong min-w-0">{project.name}</span>
        {project.deployed && !working && !errored && (
          <span className="text-xs px-1.5 py-0.5 rounded-full font-semibold shrink-0 bg-[color-mix(in_srgb,_var(--success)_14%,_transparent)] text-success">Live</span>
        )}
      </div>
      <p className={`text-xs truncate pl-4 tabular-nums ${labelClass}`}>
        {label}
      </p>
    </button>
  );
}

/** Shown when the sessions fetch returns 401 (session expired). */
function AuthExpiredBanner() {
  const { signIn } = useAuth();
  return (
    <>
      <p className="text-sm font-semibold mb-1">Session expired</p>
      <p className="text-xs mb-4 text-muted">
        Please sign in again to load your apps.
      </p>
      <button
        onClick={signIn}
        className="px-5 py-2 rounded-lg text-sm font-semibold text-white bg-accent border-0 cursor-pointer"
      >
        Sign in again
      </button>
    </>
  );
}

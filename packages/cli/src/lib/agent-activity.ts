/** Public agent activity: an allowlist, never a serialization of tool arguments or output. */
export type ActivityPhase =
  | 'preparing'
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'unconfirmed'
  | 'interrupted';

export interface ToolActivity {
  id: string;
  name: string;
  phase: ActivityPhase;
  path?: string;
  appId?: string;
  turnId?: string;
  preview?: boolean;
  query?: string;
  queryRedacted?: boolean;
  searchResult?: SearchActivityResult;
}

/** Search observations contain routing references, never matching source lines. */
export interface SearchActivityResult {
  matchCount: number;
  fileCount: number;
  references: Array<{ path: string; line: number }>;
  referencesLimited: boolean;
}

const PHASES = new Set<ActivityPhase>([
  'preparing',
  'queued',
  'running',
  'completed',
  'failed',
  'unconfirmed',
  'interrupted',
]);
const TOOLS = new Set([
  'write_file',
  'edit_file',
  'read_file',
  'delete_file',
  'list_files',
  'search_files',
  'install_capabilities',
  'register_api',
  'run_compliance_check',
  'deploy',
  'push_update',
  'check_deploy_status',
  'list_deployed_apps',
  'fetch_url',
  'get_build_logs',
  'get_ci_results',
  'get_audit_results',
]);
const FILE_TOOLS = new Set(['write_file', 'edit_file', 'read_file', 'delete_file']);
const CREDENTIAL = /(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]+|github_pat_|bearer\s)/i;

/** Search text is useful context, but source-sized or secret-like queries stay private. */
export function safeActivityQuery(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > 160) return;
  if (
    CREDENTIAL.test(value) ||
    /(?:AIza[A-Za-z0-9_-]{20,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN|\b[A-Za-z0-9_-]{32,}\b)/.test(
      value,
    ) ||
    /(?:api[_-]?key|password|secret|token)\s*[:=]\s*\S+/i.test(value) ||
    /(?:^|[\s/"'`])(?:\.env(?:\.[\w.-]+)?|\.git|credentials?\.(?:json|ya?ml|toml)|id_(?:rsa|ecdsa))(?:$|[\s/"'`])/i.test(
      value,
    ) ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject invisible characters in search labels.
    /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(value)
  )
    return;
  return value.trim();
}

export function safeSearchReferencePath(value: unknown): string | undefined {
  const path = safeActivityPath(value);
  if (
    !path ||
    path
      .split('/')
      .some(
        (part) =>
          part.startsWith('.') ||
          /^(?:node_modules|credentials?|secrets?|id_rsa|id_ecdsa)(?:\.|$)/i.test(part),
      ) ||
    /\.(?:pem|p8|key)$/i.test(path)
  )
    return;
  return path;
}

export function readSearchResult(value: unknown): SearchActivityResult | undefined {
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  const count = (n: unknown): n is number =>
    Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= 10_000_000;
  if (
    !count(row.matchCount) ||
    !count(row.fileCount) ||
    row.fileCount > row.matchCount ||
    (row.matchCount > 0 && row.fileCount === 0) ||
    !Array.isArray(row.references)
  )
    return;
  const references = row.references.slice(0, 10).flatMap((value) => {
    if (!value || typeof value !== 'object') return [];
    const ref = value as Record<string, unknown>;
    const path = safeSearchReferencePath(ref.path);
    return path && count(ref.line) && ref.line > 0 ? [{ path, line: ref.line }] : [];
  });
  if (references.length > row.matchCount) return;
  return {
    matchCount: row.matchCount,
    fileCount: row.fileCount,
    references,
    referencesLimited:
      row.referencesLimited === true ||
      row.references.length > references.length ||
      row.matchCount > references.length,
  };
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w-]{1,160}$/.test(value) && !CREDENTIAL.test(value)
    ? value
    : undefined;
}

export function safeActivityPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 300 || CREDENTIAL.test(value)) return;
  if (
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject invisible characters in public filenames.
    /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff\\?#<>]/.test(value) ||
    value.startsWith('/')
  )
    return;
  if (value.split('/').some((part) => !part || part === '.' || part === '..')) return;
  return value;
}

export function readActivity(
  value: unknown,
  fallback: ActivityPhase = 'unconfirmed',
): ToolActivity | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const id = identifier(row.id);
  const name = typeof row.name === 'string' ? row.name : row.tool;
  if (!id || typeof name !== 'string' || !TOOLS.has(name)) return null;
  const input =
    row.input && typeof row.input === 'object' ? (row.input as Record<string, unknown>) : {};
  const phase = PHASES.has(row.phase as ActivityPhase) ? (row.phase as ActivityPhase) : fallback;
  const activity: ToolActivity = { id, name, phase };
  const path = FILE_TOOLS.has(name)
    ? safeActivityPath(input.path ?? row.path)
    : name === 'register_api'
      ? 'fas.json'
      : undefined;
  const appId = name === 'deploy' || name === 'push_update' ? (input.id ?? row.appId) : undefined;
  const turnId = identifier(row.turnId);
  if (path) activity.path = path;
  if (typeof appId === 'string' && /^[a-z][a-z0-9-]{0,30}$/.test(appId)) activity.appId = appId;
  if (turnId) activity.turnId = turnId;
  if (name === 'search_files') {
    const rawQuery = input.pattern ?? row.query;
    const query = row.queryRedacted === true ? undefined : safeActivityQuery(rawQuery);
    if (query) activity.query = query;
    else if (row.queryRedacted === true || (typeof rawQuery === 'string' && rawQuery.length > 0))
      activity.queryRedacted = true;
    const result = readSearchResult(row.searchResult);
    if (result && phase === 'completed') activity.searchResult = result;
  }
  if (name === 'install_capabilities' && (input.dryRun === true || row.preview === true))
    activity.preview = true;
  return activity;
}

export function activityPayload(activity: ToolActivity) {
  return {
    id: activity.id,
    name: activity.name,
    input: {
      ...(activity.path ? { path: activity.path } : {}),
      ...(activity.appId ? { id: activity.appId } : {}),
      ...(activity.preview ? { dryRun: true } : {}),
      ...(activity.query ? { pattern: activity.query } : {}),
    },
    phase: activity.phase,
    ...(activity.turnId ? { turnId: activity.turnId } : {}),
    ...(activity.queryRedacted ? { queryRedacted: true } : {}),
    ...(activity.searchResult ? { searchResult: activity.searchResult } : {}),
  };
}

/** Only a complete leading path/id/pattern string is inspected. Partial text is never exposed. */
export function preparingActivity(
  id: string,
  name: string,
  argumentsPrefix = '',
): ToolActivity | null {
  const input: Record<string, unknown> = {};
  const match = argumentsPrefix
    .slice(0, 4096)
    .match(/^\s*\{\s*"(path|id|pattern)"\s*:\s*("(?:[^"\\]|\\.)*")\s*[,}]/);
  if (match) {
    try {
      input[match[1]!] = JSON.parse(match[2]!);
    } catch {
      /* wait for complete JSON */
    }
  }
  return readActivity({ id, name, input }, 'preparing');
}

const ACTIONS: Record<string, [string, string, string]> = {
  write_file: ['write', 'Writing', 'Wrote'],
  edit_file: ['edit', 'Editing', 'Edited'],
  read_file: ['read', 'Reading', 'Read'],
  delete_file: ['delete', 'Deleting', 'Deleted'],
  register_api: [
    'update API configuration in',
    'Updating API configuration in',
    'Updated API configuration in',
  ],
};

export function activityLabel(activity: ToolActivity): string {
  if (activity.name === 'search_files') {
    const query = activity.query
      ? ` for “${activity.query}”`
      : activity.queryRedacted
        ? ' (query hidden)'
        : '';
    const action = `search project files${query}`;
    if (activity.phase === 'failed') return `Could not ${action}`;
    if (activity.phase === 'preparing') return `Preparing to ${action}…`;
    if (activity.phase === 'queued') return `Queued: ${action}`;
    if (activity.phase === 'unconfirmed' || activity.phase === 'interrupted')
      return `Result unconfirmed: ${action}`;
    if (activity.phase !== 'completed') return `Searching project files${query}…`;
    const result = activity.searchResult;
    return `Searched project files${query} — ${result ? `${result.matchCount} ${result.matchCount === 1 ? 'match' : 'matches'} in ${result.fileCount} ${result.fileCount === 1 ? 'file' : 'files'}` : 'result details unavailable'}`;
  }
  const file = ACTIONS[activity.name];
  const target = activity.path || 'a project file';
  if (file) {
    if (activity.phase === 'failed') return `Could not ${file[0]} ${target}`;
    if (activity.phase === 'completed') return `${file[2]} ${target}`;
    if (activity.phase === 'preparing') return `Preparing ${activity.path || 'a file change'}…`;
    if (activity.phase === 'queued') return `Queued: ${file[0]} ${target}`;
    if (activity.phase === 'unconfirmed' || activity.phase === 'interrupted')
      return `Result unconfirmed: ${file[0]} ${target}`;
    return `${file[1]} ${target}…`;
  }
  const [action, doing, done] = {
    list_files: ['list project files', 'Listing project files', 'Listed project files'],
    search_files: ['search project files', 'Searching project files', 'Searched project files'],
    install_capabilities: activity.preview
      ? ['preview app capabilities', 'Previewing app capabilities', 'Previewed app capabilities']
      : [
          'configure app capabilities',
          'Configuring app capabilities',
          'Configured app capabilities',
        ],
    run_compliance_check: [
      'check app compliance',
      'Checking app compliance',
      'Checked app compliance',
    ],
    deploy: ['request deployment', 'Requesting deployment', 'Submitted deployment'],
    push_update: ['publish draft changes', 'Publishing draft changes', 'Submitted draft changes'],
    check_deploy_status: [
      'check deployment status',
      'Checking deployment status',
      'Checked deployment status',
    ],
    list_deployed_apps: ['list deployed apps', 'Listing deployed apps', 'Listed deployed apps'],
    fetch_url: ['check a URL', 'Checking a URL', 'Checked a URL'],
    get_build_logs: ['read build logs', 'Reading build logs', 'Read build logs'],
    get_ci_results: ['read CI results', 'Reading CI results', 'Read CI results'],
    get_audit_results: ['read quality results', 'Reading quality results', 'Read quality results'],
  }[activity.name] || ['complete this action', 'Working on this action', 'Completed this action'];
  const app = activity.appId ? ` for ${activity.appId}` : '';
  if (activity.phase === 'failed') return `Could not ${action}${app}`;
  if (activity.phase === 'completed') return `${done}${app}`;
  if (activity.phase === 'preparing') return `Preparing to ${action}${app}…`;
  if (activity.phase === 'queued') return `Queued: ${action}${app}`;
  if (activity.phase === 'unconfirmed' || activity.phase === 'interrupted')
    return `Result unconfirmed: ${action}${app}`;
  return `${doing}${app}…`;
}

/** Compact project map for the per-turn system prompt (#1028): every file with
 *  its size and exported names, so the agent finds code without searching. */

const MAP_BUDGET = 7000;
const MAX_NAMES = 12;
const MAX_NAMES_CHARS = 160;
const CODE_FILE = /\.(?:tsx?|jsx?|mjs|cjs)$/;

const DECLARATION =
  /^export\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
const NAMED_LIST = /^export\s+(?:type\s+)?\{([^}]*)\}/gm;
const DEFAULT_REF = /^export\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/gm;

/** Exported names found by a cheap regex over export statements. */
export function exportedNames(source: string): string[] {
  const names = new Set<string>();
  for (const m of source.matchAll(DECLARATION)) names.add(m[1]);
  for (const m of source.matchAll(DEFAULT_REF)) names.add(m[1]);
  for (const m of source.matchAll(NAMED_LIST)) {
    for (const part of m[1].split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()
        ?.replace(/^type\s+/, "");
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  return [...names];
}

function formatSize(chars: number): string {
  return chars < 1024 ? `${chars}B` : `${(chars / 1024).toFixed(1)}KB`;
}

/** One line per file, code files first, bounded to about 7 KB. Over budget, later
 *  files lose their export names, then drop out with a pointer to list_files. */
export function buildProjectMap(files: Map<string, string> | Record<string, string>): string {
  const entries = files instanceof Map ? [...files] : Object.entries(files);
  entries.sort(([a], [b]) => Number(!CODE_FILE.test(a)) - Number(!CODE_FILE.test(b)) || (a < b ? -1 : a > b ? 1 : 0));
  const lines: string[] = [];
  let total = 0;
  for (let i = 0; i < entries.length; i++) {
    const [path, content] = entries[i];
    const base = `${path} (${formatSize(content.length)})`;
    let names = CODE_FILE.test(path) ? exportedNames(content).slice(0, MAX_NAMES).join(", ") : "";
    if (names.length > MAX_NAMES_CHARS) names = `${names.slice(0, MAX_NAMES_CHARS)}…`;
    const full = names ? `${base}: ${names}` : base;
    const line = total + full.length + 1 <= MAP_BUDGET ? full : total + base.length + 1 <= MAP_BUDGET ? base : null;
    if (line === null) {
      lines.push(`… ${entries.length - i} more files (use list_files)`);
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join("\n");
}

/** How much source one VibeCode session may hold (#1032). Each file is stored
 *  under its own Durable Object key, so the bound is the project, not the 2 MB
 *  value limit. A write past a limit is refused with a message the agent can
 *  relay, instead of failing later when the session is persisted. */

export const PROJECT_MAX_FILES = 200;
export const PROJECT_MAX_BYTES = 5 * 1024 * 1024;
/** One file is one storage value (2 MB limit, and a string can serialise at
 *  twice its length), so this holds well under it. */
export const PROJECT_MAX_FILE_BYTES = 512 * 1024;

const encoder = new TextEncoder();
const byteLength = (content: string): number => encoder.encode(content).length;
const kb = (bytes: number): string => `${Math.ceil(bytes / 1024)} KB`;

export function projectBytes(files: Iterable<string>): number {
  let total = 0;
  for (const content of files) total += byteLength(content);
  return total;
}

/** Why writing `content` to `path` would break a project limit, or null. */
export function projectLimitError(files: Map<string, string>, path: string, content: string): string | null {
  const size = byteLength(content);
  if (size > PROJECT_MAX_FILE_BYTES) {
    return `${path} is ${kb(size)}; a single file can be at most ${kb(PROJECT_MAX_FILE_BYTES)}. Split it into smaller files.`;
  }
  if (!files.has(path) && files.size >= PROJECT_MAX_FILES) {
    return `The project already has ${files.size} files; at most ${PROJECT_MAX_FILES} are allowed. Delete or merge files before adding ${path}.`;
  }
  const previous = files.get(path);
  const total = projectBytes(files.values()) - (previous === undefined ? 0 : byteLength(previous)) + size;
  if (total > PROJECT_MAX_BYTES) {
    return `Writing ${path} would make the project ${kb(total)}; at most ${kb(PROJECT_MAX_BYTES)} of source is allowed. Delete or shrink files first.`;
  }
  return null;
}

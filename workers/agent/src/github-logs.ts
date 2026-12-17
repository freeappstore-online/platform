import { boundedToolOutput } from "./tool-output";

async function readLogBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      const remaining = 512_000 - bytes;
      text += decoder.decode(chunk.value.subarray(0, remaining), { stream: true });
      bytes += chunk.value.length;
      if (bytes >= 512_000) {
        await reader.cancel();
        return `${text}\n[Job log exceeded the retained download limit.]`;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const TS_ERROR = /^(.+?)(?:\((\d+),(\d+)\)|:(\d+):(\d+)) ?[:-] error (TS\d+): (.*)$/;
const TS_HEADING = "TypeScript errors";

/**
 * The `error TS…` lines of a CI log (#1019), grouped by message so a mistake
 * repeated in twenty places is one entry with its first locations, and
 * compact: the continuation lines tsc prints under each error (which can
 * outnumber the errors tenfold), timestamps and runner noise are dropped.
 * Null when the log has no TypeScript errors.
 */
export function typeErrorSummary(log: string, maxChars = 2800): string | null {
  const groups = new Map<string, { message: string; places: string[] }>();
  let total = 0;
  for (const raw of log.split("\n")) {
    const line = raw
      .replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "")
      .replace(/^##\[error\]/, "")
      .trimEnd();
    const match = TS_ERROR.exec(line);
    if (!match) continue;
    const [, file, row1, col1, row2, col2, code, message] = match;
    const place = `${file}(${row1 ?? row2},${col1 ?? col2})`;
    const key = `${code}: ${message}`;
    const group = groups.get(key) ?? { message: `${code}: ${message.slice(0, 200)}`, places: [] };
    group.places.push(place);
    groups.set(key, group);
    total++;
  }
  if (!total) return null;
  const lines: string[] = [];
  let size = 0;
  let shown = 0;
  for (const { message, places } of groups.values()) {
    const rest =
      places.length > 1 ? ` (also ${places.slice(1, 4).join(", ")}${places.length > 4 ? `, +${places.length - 4} more` : ""})` : "";
    const entry = `${places[0]} ${message}${rest}`;
    if (size + entry.length > maxChars) break;
    lines.push(entry);
    size += entry.length + 1;
    shown += places.length;
  }
  if (shown < total) lines.push(`+${total - shown} more errors not shown`);
  return `${TS_HEADING} (${total}):\n${lines.join("\n")}`;
}

/** True for failed-job log evidence that leads with the TypeScript errors. */
export function hasTypeErrorSummary(evidence: string): boolean {
  return evidence.startsWith(`${TS_HEADING} (`);
}

/** GitHub's signed log URL gets no API Authorization header and never enters the result. */
export async function failedJobLog(repo: string, jobId: number, token: string, agentName: string): Promise<string> {
  try {
    const signal = AbortSignal.timeout(10_000);
    let response = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${jobId}/logs`, {
      headers: { Authorization: `Bearer ${token}`, "User-Agent": agentName, Accept: "application/vnd.github+json" },
      redirect: "manual",
      signal,
    });
    if (response.status === 302) {
      const url = new URL(response.headers.get("Location") ?? "");
      if (
        url.protocol !== "https:" ||
        (url.port && url.port !== "443") ||
        url.username ||
        url.password ||
        !/(?:\.blob\.core\.windows\.net|\.actions\.githubusercontent\.com)$/.test(url.hostname)
      )
        return "Failed job log detail unavailable.";
      response = await fetch(url.href, { redirect: "manual", signal });
    }
    if (!response.ok) return `Failed job log detail unavailable (HTTP ${response.status}).`;
    const text = await readLogBody(response);
    const clean = text.replaceAll(token, "[REDACTED]");
    // A typecheck failure is the errors themselves, not the log around them.
    const typeErrors = typeErrorSummary(clean);
    return typeErrors ? boundedToolOutput(typeErrors, 3200) : boundedToolOutput(clean, 4000);
  } catch {
    return "Failed job log detail unavailable.";
  }
}

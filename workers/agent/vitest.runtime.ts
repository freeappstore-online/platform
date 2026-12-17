// Runtime integration tests (#7): the real agent Worker in workerd with its
// real SQLite-backed Durable Object and D1 (the backend's migrations), via
// `exports.default.fetch()`. The unit suite (vitest.config.ts) mocks these;
// this one proves the entry → PLATFORM binding → Durable Object → D1 chain.
//
// The stand-ins run in the Node process, so tests prove their effects through
// the Worker's responses and D1, not by inspecting them.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

/** Sessions the platform backend knows, and what its key vault resolves for each. */
const USERS: Record<string, { user: Record<string, unknown>; resolved: Record<string, unknown> }> = {
  "Bearer alice-session": {
    user: { id: "gh:1", login: "alice", githubLogin: "alice", roles: ["user"], aud: "console" },
    resolved: { key: null, source: "none" },
  },
  "Bearer bob-session": {
    user: { id: "gh:2", login: "bob", githubLogin: "bob", roles: ["user"], aud: "console" },
    resolved: { key: null, source: "grant_unfunded", provider: "anthropic", model: "claude-sonnet-4-6" },
  },
};

/** The FAS backend over the PLATFORM service binding. */
async function platform(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const who = USERS[req.headers.get("authorization") ?? ""];
  if (!who) return Response.json({ error: "invalid session" }, { status: 401 });
  if (url.pathname === "/v1/auth/me") return Response.json(who.user);
  if (url.pathname.startsWith("/v1/keys/resolve-agent/")) return Response.json(who.resolved);
  return new Response("not found", { status: 404 });
}

/** What the "update" script writes; the push stub only accepts this content. */
const UPDATED_APP = "export default function App() { return <main>Updated title</main>; }";
/** The commit the push creates; Actions reports success for exactly this SHA. */
const PUSHED_SHA = "commit-dict-1";

/** GitHub's Git Data + Actions APIs for the orchestrator's push_update to freeappstore-online/dict. */
async function githubPush(req: Request, url: URL): Promise<Response | null> {
  const base = "/repos/freeappstore-online/dict";
  if (!url.pathname.startsWith(base)) return null;
  if (req.headers.get("authorization") !== "Bearer gh-test-token") return Response.json({ message: "Bad credentials" }, { status: 401 });
  const path = url.pathname.slice(base.length);
  if (req.method === "GET" && path === "/git/ref/heads/main") return Response.json({ object: { sha: "parent-sha" } });
  if (req.method === "POST" && path === "/git/blobs") {
    const { content } = (await req.json()) as { content: string };
    return content === UPDATED_APP ? Response.json({ sha: "blob-sha" }) : Response.json({ message: "unexpected blob" }, { status: 422 });
  }
  if (req.method === "GET" && path === "/git/commits/parent-sha") return Response.json({ tree: { sha: "base-tree-sha" } });
  if (req.method === "POST" && path === "/git/trees") return Response.json({ sha: "tree-sha" });
  if (req.method === "POST" && path === "/git/commits") {
    return Response.json({ sha: PUSHED_SHA });
  }
  if (req.method === "PATCH" && path === "/git/refs/heads/main") return Response.json({ ref: "refs/heads/main" });
  if (req.method === "GET" && path === "/actions/runs") {
    return Response.json({ workflow_runs: [{ id: 7, status: "completed", conclusion: "success", head_sha: PUSHED_SHA }] });
  }
  return null;
}

/** GitHub, for /import: one small app repo. */
const REPO: Record<string, string> = {
  "web/src/App.tsx": "export default function App() { return <main>Dictionary</main>; }",
  "package.json": '{ "name": "dict" }',
};
/** One Anthropic SSE body: `blocks` are the content blocks, with usage. */
function anthropicSSE(blocks: Array<{ type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown }>): Response {
  const events: unknown[] = [{ type: "message_start", message: { usage: { input_tokens: 100 } } }];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: {}, usage: { output_tokens: 20 } }, { type: "message_stop" });
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/**
 * A scripted model. The latest message the user typed names the script:
 *   "build ..."      → write web/src/App.tsx, then answer once it sees the tool result
 *   "overloaded ..." → Anthropic's 529
 *   "explain ..."    → answer in text, changing no files
 *   "update ..."     → edit web/src/App.tsx, then answer once it sees the result
 *   "hold ..."       → the first call doesn't answer until the test fetches
 *                      https://control.test/release, so a step is reliably in flight
 */
const held: Array<{ script: string; release: () => void }> = [];
async function anthropic(req: Request): Promise<Response> {
  if (req.headers.get("x-api-key") !== "sk-test") return Response.json({ type: "error", error: { type: "authentication_error" } }, { status: 401 });
  const body = (await req.json()) as { messages: Array<{ role: string; content: unknown }> };
  // The script is named by the latest message the user typed (a string), not by
  // tool results or the platform's follow-up prompt, so each turn picks its own.
  // The last message carries a cache breakpoint (#1027), so a typed prompt can arrive as one text block.
  const typedText = (content: unknown) =>
    typeof content === "string" ? content : Array.isArray(content) && content.length === 1 && content[0]?.type === "text" ? String(content[0].text) : null;
  const typed = body.messages
    .map((m, i) => ({ m, i, text: m.role === "user" ? typedText(m.content) : null }))
    .filter(({ text }) => text !== null && !/^(?:The (?:action completed|tool action above)|Continue the unfinished requested work|Original user request:)/.test(text));
  const latest = typed.at(-1);
  const script = JSON.stringify(latest?.text ?? "");
  if (script.includes("truncated")) return new Response('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Now let me build"}}\n\n');
  if (script.includes("overloaded")) return Response.json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { status: 529 });
  const sawToolResult = JSON.stringify(body.messages.slice((latest?.i ?? -1) + 1)).includes("tool_result");
  if (script.includes("hold") && !sawToolResult) await new Promise<void>((release) => held.push({ script, release }));
  if (script.includes("premature") && sawToolResult) {
    const transcript = JSON.stringify(body.messages);
    if (!transcript.includes("Continue the unfinished requested work") || script.includes("stubborn")) {
      return anthropicSSE([{ type: "text", text: "Now let me build the core dictionary data and screens:" }]);
    }
    if (!transcript.includes("tu_resume")) return anthropicSSE([{ type: "tool_use", id: "tu_resume", name: "write_file", input: { path: "web/src/dictionary.ts", content: "export const words = ['hello'];" } }]);
    return anthropicSSE([{ type: "text", text: "Done — finished the dictionary." }]);
  }
  if (script.includes("explain")) return anthropicSSE([{ type: "text", text: "Here is the explanation." }]);
  if (script.includes("update")) {
    if (sawToolResult) return anthropicSSE([{ type: "text", text: "Updated the title." }]);
    return anthropicSSE([
      { type: "text", text: "Updating the title." },
      { type: "tool_use", id: "tu_w", name: "write_file", input: { path: "web/src/App.tsx", content: UPDATED_APP } },
    ]);
  }
  if (!sawToolResult) {
    return anthropicSSE([
      { type: "text", text: "Building it." },
      { type: "tool_use", id: "tu_1", name: "write_file", input: { path: "web/src/App.tsx", content: "export default function App() { return <main>Built</main>; }" } },
    ]);
  }
  return anthropicSSE([{ type: "text", text: "Done — built it." }]);
}

async function internet(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages") return anthropic(req);
  if (url.hostname === "control.test" && ["/held", "/release"].includes(url.pathname)) {
    const script = url.searchParams.get("script");
    const matches = held.filter((entry) => !script || entry.script.includes(script));
    if (url.pathname === "/held") return Response.json({ held: matches.length });
    for (const entry of matches) {
      held.splice(held.indexOf(entry), 1);
      entry.release();
    }
    return Response.json({ released: matches.length });
  }
  if (url.hostname === "api.github.com") {
    const pushed = await githubPush(req, url);
    if (pushed) return pushed;
    if (url.pathname === "/repos/freeappstore-online/dict/git/trees/main") {
      return Response.json({ tree: Object.entries(REPO).map(([p, c]) => ({ path: p, type: "blob", size: c.length })) });
    }
    const file = url.pathname.match(/^\/repos\/freeappstore-online\/dict\/contents\/(.+)$/);
    if (file && REPO[file[1]] !== undefined) return new Response(REPO[file[1]]);
  }
  return Response.json({ error: `unexpected outbound ${req.method} ${req.url}` }, { status: 599 });
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "../../packages/backend/migrations"));
  return {
    resolve: {
      tsconfigPaths: true,
      alias: { "@babel/parser": fileURLToPath(new URL("./node_modules/@babel/parser/lib/index.js", import.meta.url)) },
    },
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, GITHUB_TOKEN: "gh-test-token" },
          serviceBindings: { PLATFORM: platform },
          outboundService: internet,
        },
      }),
    ],
    test: {
      include: ["test/runtime/**/*.test.ts"],
      setupFiles: ["./test/runtime/apply-migrations.ts"],
    },
  };
});

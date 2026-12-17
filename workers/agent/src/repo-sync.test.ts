// #1048: the three-way sync between a session's draft and its repo.
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROJECT_MAX_FILE_BYTES } from "./project-limits";
import { planSync, type RepoChanges, syncFromRepo } from "./repo-sync";

const changes = (entries: Record<string, string | null>): RepoChanges => new Map(Object.entries(entries));

describe("planSync", () => {
  it("takes a repo change the draft has no edit against, a new file, and a removal", () => {
    const baseline = { "a.ts": "a", "gone.ts": "g" };
    const plan = planSync({ ...baseline }, baseline, changes({ "a.ts": "a2", "new.ts": "n", "gone.ts": null }));
    expect([...plan.clean.entries()]).toEqual([
      ["a.ts", "a2"],
      ["new.ts", "n"],
      ["gone.ts", null],
    ]);
    expect(plan.conflicts).toEqual([]);
  });

  it("is a conflict when the draft edited a file the repo also changed", () => {
    const baseline = { "a.ts": "a", "b.ts": "b" };
    const plan = planSync({ "a.ts": "mine", "b.ts": "b" }, baseline, changes({ "a.ts": "theirs", "b.ts": "b2" }));
    expect(plan.conflicts).toEqual(["a.ts"]);
    expect([...plan.clean.keys()]).toEqual(["b.ts"]);
  });

  it("is a conflict when the draft deleted a file the repo changed, or edited one the repo deleted", () => {
    const baseline = { "a.ts": "a", "b.ts": "b" };
    const plan = planSync({ "b.ts": "mine" }, baseline, changes({ "a.ts": "a2", "b.ts": null }));
    expect(plan.conflicts).toEqual(["a.ts", "b.ts"]);
  });

  it("is not a conflict when both sides made the same change, or the repo already matches the baseline", () => {
    const baseline = { "a.ts": "a", "b.ts": "b" };
    const plan = planSync({ "a.ts": "same", "b.ts": "edited" }, baseline, changes({ "a.ts": "same", "b.ts": "b" }));
    expect(plan.conflicts).toEqual([]);
    expect([...plan.clean.keys()]).toEqual(["a.ts"]);
  });
});

const REPO = "freeappstore-online/app";
type Route = (url: string) => Response | undefined;

function serve(routes: Route[]) {
  const urls: string[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    for (const route of routes) {
      const response = route(url);
      if (response) return response;
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return urls;
}
const head =
  (sha: string): Route =>
  (url) =>
    url.endsWith("/git/ref/heads/main") ? Response.json({ object: { sha } }) : undefined;
const compare =
  (body: unknown): Route =>
  (url) =>
    url.includes("/compare/") ? Response.json(body) : undefined;
const contents =
  (files: Record<string, string>): Route =>
  (url) => {
    const match = url.match(/\/contents\/(.+)\?ref=/);
    if (!match) return undefined;
    const content = files[decodeURIComponent(match[1]!)];
    return content === undefined ? new Response("", { status: 404 }) : new Response(content);
  };
const run = (
  recorded: string | undefined,
  files: Record<string, string>,
  baseline: Record<string, string>,
  policy?: "keep_repo" | "keep_mine",
) => syncFromRepo({ repo: REPO, recorded, files, baseline, agentName: "t", token: "tok", policy });

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("syncFromRepo", () => {
  it("does nothing, and reads no files, when the head is the recorded commit", async () => {
    const urls = serve([head("c1")]);
    expect(await run("c1", {}, {})).toEqual({ status: "current", head: "c1" });
    expect(urls).toHaveLength(1);
  });

  it("adopts the head of a session that recorded none (from before #1048) without changing its files", async () => {
    serve([head("c9")]);
    const files = { "a.ts": "a" };
    expect(await run(undefined, files, { ...files })).toEqual({ status: "current", head: "c9" });
    expect(files).toEqual({ "a.ts": "a" });
  });

  it("reads only the files the compare lists, and skips ones the builder never holds (workflows, lockfiles, binaries)", async () => {
    const urls = serve([
      head("c2"),
      compare({
        status: "ahead",
        files: [
          { filename: "a.ts", status: "modified" },
          { filename: "new.tsx", status: "added" },
          { filename: "old.ts", status: "removed" },
          { filename: "moved/new.ts", status: "renamed", previous_filename: "moved/old.ts" },
          { filename: ".github/workflows/deploy.yml", status: "modified" },
          { filename: "pnpm-lock.yaml", status: "modified" },
          { filename: "icon.png", status: "added" },
        ],
      }),
      contents({ "a.ts": "a2", "new.tsx": "n", "moved/new.ts": "m" }),
    ]);
    const files: Record<string, string> = { "a.ts": "a", "old.ts": "o", "moved/old.ts": "m", "keep.ts": "k" };
    const baseline = { ...files };
    const result = await run("c0", files, baseline);
    expect(result).toMatchObject({
      status: "synced",
      head: "c2",
      updated: ["a.ts"],
      added: ["new.tsx", "moved/new.ts"],
      removed: ["old.ts", "moved/old.ts"],
    });
    expect(files).toEqual({ "a.ts": "a2", "new.tsx": "n", "moved/new.ts": "m", "keep.ts": "k" });
    expect(baseline).toEqual(files);
    expect(urls.some((url) => /workflows|lock|icon/.test(url))).toBe(false);
  });

  it("a bot commit to a file the draft never edited is a plain update, never a conflict", async () => {
    serve([
      head("c1"),
      compare({ status: "ahead", files: [{ filename: "web/public/narration.json", status: "modified" }] }),
      contents({ "web/public/narration.json": '{"v":2}' }),
    ]);
    const files = { "web/public/narration.json": "{}", "web/src/App.tsx": "edited" };
    const baseline = { "web/public/narration.json": "{}", "web/src/App.tsx": "orig" };
    expect(await run("c0", files, baseline)).toMatchObject({ status: "synced", updated: ["web/public/narration.json"] });
    expect(files["web/src/App.tsx"]).toBe("edited");
    expect(baseline["web/src/App.tsx"]).toBe("orig");
  });

  it("reports a conflict and changes nothing until a side is chosen", async () => {
    serve([
      head("c1"),
      compare({
        status: "ahead",
        files: [
          { filename: "a.ts", status: "modified" },
          { filename: "b.ts", status: "modified" },
        ],
      }),
      contents({ "a.ts": "theirs", "b.ts": "b2" }),
    ]);
    const files = { "a.ts": "mine", "b.ts": "b" };
    const baseline = { "a.ts": "a", "b.ts": "b" };
    const result = await run("c0", files, baseline);
    expect(result).toEqual({ status: "conflict", head: "c1", conflicts: ["a.ts"], changed: ["a.ts", "b.ts"] });
    expect(files).toEqual({ "a.ts": "mine", "b.ts": "b" });
    expect(baseline).toEqual({ "a.ts": "a", "b.ts": "b" });
  });

  it("keep_repo takes the repo's file for a conflict; keep_mine keeps the draft's and moves only its baseline", async () => {
    const routes = [
      head("c1"),
      compare({ status: "ahead", files: [{ filename: "a.ts", status: "modified" }] }),
      contents({ "a.ts": "theirs" }),
    ];
    serve(routes);
    const repoFiles = { "a.ts": "mine" };
    const repoBase = { "a.ts": "a" };
    await run("c0", repoFiles, repoBase, "keep_repo");
    expect(repoFiles).toEqual({ "a.ts": "theirs" });
    expect(repoBase).toEqual({ "a.ts": "theirs" });

    serve(routes);
    const mineFiles = { "a.ts": "mine" };
    const mineBase = { "a.ts": "a" };
    expect(await run("c0", mineFiles, mineBase, "keep_mine")).toMatchObject({ status: "synced", kept: ["a.ts"] });
    expect(mineFiles).toEqual({ "a.ts": "mine" });
    expect(mineBase).toEqual({ "a.ts": "theirs" });
  });

  it("falls back to the whole tree when history is not linear or the compare is cut off", async () => {
    for (const body of [
      { status: "diverged", files: [] },
      { status: "ahead", files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts`, status: "added" })) },
    ]) {
      serve([
        head("c2"),
        compare(body),
        (url) =>
          url.includes("/git/trees/main")
            ? Response.json({
                tree: [
                  { path: "a.ts", type: "blob", size: 2 },
                  { path: "new.ts", type: "blob", size: 1 },
                ],
              })
            : undefined,
        contents({ "a.ts": "a2", "new.ts": "n" }),
      ]);
      const files = { "a.ts": "a", "old.ts": "o" };
      const baseline = { ...files };
      expect(await run("c0", files, baseline)).toMatchObject({
        status: "synced",
        updated: ["a.ts"],
        added: ["new.ts"],
        removed: ["old.ts"],
      });
      expect(files).toEqual({ "a.ts": "a2", "new.ts": "n" });
    }
  });

  it("is unknown, and changes nothing, when GitHub cannot be read", async () => {
    serve([]);
    expect(await run("c0", { "a.ts": "a" }, { "a.ts": "a" })).toMatchObject({ status: "unknown" });
    serve([head("c1"), compare({ status: "ahead", files: [{ filename: "a.ts", status: "modified" }] })]);
    const files = { "a.ts": "a" };
    expect(await run("c0", files, { ...files })).toMatchObject({ status: "unknown", error: expect.stringContaining("a.ts") });
    expect(files).toEqual({ "a.ts": "a" });
  });

  it("leaves out a changed file that is too large for a session, and says so", async () => {
    serve([
      head("c1"),
      compare({ status: "ahead", files: [{ filename: "big.json", status: "added" }] }),
      contents({ "big.json": "x".repeat(PROJECT_MAX_FILE_BYTES + 1) }),
    ]);
    const files: Record<string, string> = {};
    expect(await run("c0", files, {})).toMatchObject({ status: "synced", skipped: ["big.json"] });
    expect(files).toEqual({});
  });
});

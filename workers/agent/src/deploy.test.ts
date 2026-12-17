import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConfig } from "./config";
import {
  computeFileDelta,
  DEPLOY_POLL_TIMEOUT_MS,
  type DeployStatus,
  deployApp,
  failureExcerpt,
  keyErrorLines,
  pushUpdate,
  readDeployRun,
  waitForGitHubDeploy,
} from "./deploy";
// Most deploy flow tests exercise executeInfraTool, which wraps the GitHub
// helpers; the baseline/delta tests below mock fetch at the Git API boundary.
import { executeInfraTool } from "./infra-exec";

const appsConfig = getConfig("apps");

/** Platform backend stand-in: every /v1/publish succeeds, and the calls are recorded. */
const publishCalls: { name: string }[] = [];
const mockEnv = {
  GITHUB_TOKEN: "ghp_test",
  PLATFORM: {
    fetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/publish")) publishCalls.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 200 });
    },
  } as never,
};

let originalFetch: typeof fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  publishCalls.length = 0;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("deploy uniqueness — apps", () => {
  it("auto-resolves to the next free ID when the requested one is taken (HTTP 200)", async () => {
    // Base "taken-app" exists (200); the "-2" variant and other URLs are free (404).
    globalThis.fetch = vi.fn((url: string) => {
      const taken = typeof url === "string" && url.endsWith("/taken-app");
      return Promise.resolve({ status: taken ? 200 : 404, json: () => Promise.resolve(taken ? { id: 1 } : {}) });
    }) as any;
    const onAppDeployed = vi.fn();

    const result = await executeInfraTool(
      {
        id: "1",
        name: "deploy",
        input: { id: "taken-app", name: "Taken", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
      },
      { appId: null, files: new Map(), env: mockEnv, authHeader: "Bearer t", config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed },
    );
    expect(result).not.toContain("already taken");
    expect(publishCalls.map((call) => call.name)).toEqual(["taken-app-2"]);
    expect(onAppDeployed).toHaveBeenCalledWith("taken-app-2", "Taken");
  });

  it("allows deploy when repo does not exist (HTTP 404)", async () => {
    // First call: uniqueness check (404 = not taken)
    // Subsequent calls: deploy flow (will fail but that's fine — we just check it gets past uniqueness)
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 404, json: () => Promise.resolve({ message: "Not Found" }) }) // uniqueness check
      .mockResolvedValue({ status: 200, json: () => Promise.resolve({ id: null, message: "error" }) }); // deploy calls fail
    globalThis.fetch = mockFetch as any;

    const result = await executeInfraTool(
      {
        id: "1",
        name: "deploy",
        input: { id: "new-app", name: "New", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
      },
      { appId: null, files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    // Should NOT contain "already taken" — it passed uniqueness check
    expect(result).not.toContain("already taken");
  });

  it("skips uniqueness check for re-deploy (appId matches)", async () => {
    // Mock: repo exists (200) — but since ctx.appId is set, uniqueness check is skipped
    // The deploy flow will still call the repo endpoint, but should NOT return "already taken"
    const mockFetch = vi.fn().mockResolvedValue({ status: 200, json: () => Promise.resolve({ id: 123 }) }) as any;
    globalThis.fetch = mockFetch as any;

    const result = await executeInfraTool(
      {
        id: "1",
        name: "deploy",
        input: { id: "my-app", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
      },
      { appId: "my-app", files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    // Should NOT contain "already taken" — uniqueness check was skipped
    expect(result).not.toContain("already taken");
  });
});

describe("deploy ID validation edge cases", () => {
  it("rejects ID with spaces", async () => {
    const result = await executeInfraTool(
      {
        id: "1",
        name: "deploy",
        input: { id: "my app", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
      },
      { appId: null, files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).toContain("invalid");
  });

  it("rejects ID with uppercase", async () => {
    const result = await executeInfraTool(
      {
        id: "1",
        name: "deploy",
        input: { id: "MyApp", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
      },
      { appId: null, files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).toContain("invalid");
  });

  it("rejects ID starting with hyphen", async () => {
    const result = await executeInfraTool(
      {
        id: "1",
        name: "deploy",
        input: { id: "-my-app", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
      },
      { appId: null, files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).toContain("invalid");
  });

  it("rejects ID ending with hyphen", async () => {
    const result = await executeInfraTool(
      {
        id: "1",
        name: "deploy",
        input: { id: "my-app-", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
      },
      { appId: null, files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).toContain("invalid");
  });

  it("rejects ID over 58 chars", async () => {
    const result = await executeInfraTool(
      {
        id: "1",
        name: "deploy",
        input: { id: "a".repeat(59), name: "Long", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
      },
      { appId: null, files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).toContain("invalid");
  });

  it("allows valid ID with hyphens and numbers", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 404 })
      .mockResolvedValue({ status: 200, json: () => Promise.resolve({ id: null }) }) as any;

    const result = await executeInfraTool(
      {
        id: "1",
        name: "deploy",
        input: { id: "my-cool-app-2", name: "Cool", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
      },
      { appId: null, files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).not.toContain("invalid");
  });

  // #279: apps follow FreeAppStore's id rule (packages/backend/src/lib/apps.ts),
  // so the agent can't deploy an id the store then can't list or manage.
  it.each([
    ["x", "one character"],
    ["2048-clone", "starts with a digit"],
    ["a".repeat(32), "32 characters"],
  ])("rejects app ID %s (%s)", async (id) => {
    const result = await executeInfraTool(
      { id: "1", name: "deploy", input: { id, name: "X", category: "utilities", icon: "x", iconBg: "#fff", description: "test" } },
      { appId: null, files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).toContain("invalid");
    expect(result).toContain("2-31 characters");
  });

  it.each(["ab", "a".repeat(31), "clone-2048"])("allows app ID %s", async (id) => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 404 })
      .mockResolvedValue({ status: 200, json: () => Promise.resolve({ id: null }) }) as any;

    const result = await executeInfraTool(
      { id: "1", name: "deploy", input: { id, name: "X", category: "utilities", icon: "x", iconBg: "#fff", description: "test" } },
      { appId: null, files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).not.toContain("invalid");
  });
});

describe("infra tool authorization", () => {
  it("rejects get_build_logs for different app", async () => {
    const result = await executeInfraTool(
      { id: "1", name: "get_build_logs", input: { id: "other-app" } },
      { appId: "my-app", files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).toContain("you can only");
    expect(result).toContain("my-app");
  });

  it("rejects check_deploy_status for different app", async () => {
    const result = await executeInfraTool(
      { id: "1", name: "check_deploy_status", input: { id: "other-app" } },
      { appId: "my-app", files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).toContain("you can only");
  });

  it("rejects get_ci_results with no deployed app", async () => {
    const result = await executeInfraTool(
      { id: "1", name: "get_ci_results", input: { id: "some-app" } },
      { appId: null, files: new Map(), env: mockEnv, config: appsConfig, onDeployStatus: vi.fn(), onAppDeployed: vi.fn() },
    );
    expect(result).toContain("no app deployed yet");
  });
});

describe("baseline/delta deploy protection", () => {
  function baseline() {
    return new Map<string, string>([
      ["pnpm-workspace.yaml", "packages:\n  - web\n"],
      ["web/src/App.tsx", "export default function App() { return <main>Template</main>; }"],
      ["web/src/main.tsx", "platform main"],
      ["web/package.json", '{"dependencies":{"@freeappstore/sdk":"^0.14.25"}}'],
      [".github/workflows/deploy.yml", "platform workflow"],
      ["pnpm-lock.yaml", "platform lockfile"],
    ]);
  }

  it("empty-delta: reports no files when generated files match the baseline", () => {
    const files = baseline();
    expect([...computeFileDelta(files, baseline()).entries()]).toEqual([]);
  });

  it("edit: includes only an edited app source file", () => {
    const files = baseline();
    files.set("web/src/App.tsx", "export default function App() { return <main>Agent edit</main>; }");
    expect([...computeFileDelta(files, baseline()).entries()]).toEqual([
      ["web/src/App.tsx", "export default function App() { return <main>Agent edit</main>; }"],
    ]);
  });

  it("new-file: includes new agent-authored files", () => {
    const files = baseline();
    files.set("web/src/components/Widget.tsx", "export function Widget() { return null; }");
    expect([...computeFileDelta(files, baseline()).entries()]).toEqual([
      ["web/src/components/Widget.tsx", "export function Widget() { return null; }"],
    ]);
  });

  it("package: includes an explicit package change without pulling in unchanged scaffold", () => {
    const files = baseline();
    files.set("web/package.json", '{"dependencies":{"@freeappstore/sdk":"^0.14.25","three":"^0.180.0"}}');
    const delta = computeFileDelta(files, baseline());
    expect([...delta.keys()]).toEqual(["web/package.json"]);
    expect(delta.get("web/package.json")).toContain("three");
  });

  it("workflow: preserves the platform workflow when it was not agent-authored", () => {
    const files = baseline();
    files.set("web/src/App.tsx", "changed");
    const delta = computeFileDelta(files, baseline());
    expect(delta.has(".github/workflows/deploy.yml")).toBe(false);
  });

  it("lockfile: preserves the platform lockfile when it was not agent-authored", () => {
    const files = baseline();
    files.set("web/src/App.tsx", "changed");
    const delta = computeFileDelta(files, baseline());
    expect(delta.has("pnpm-lock.yaml")).toBe(false);
  });

  it("base-tree: push_update merges only the delta onto the current repo tree", async () => {
    const originalFetch = globalThis.fetch;
    const treeBodies: any[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || "GET";
      if (method === "GET" && url.endsWith("/git/ref/heads/main")) {
        return { json: async () => ({ object: { sha: "parent-sha" } }) } as Response;
      }
      if (method === "POST" && url.endsWith("/git/blobs")) {
        return { json: async () => ({ sha: "blob-sha" }) } as Response;
      }
      if (method === "GET" && url.endsWith("/git/commits/parent-sha")) {
        return { json: async () => ({ tree: { sha: "base-tree-sha" } }) } as Response;
      }
      if (method === "POST" && url.endsWith("/git/trees")) {
        treeBodies.push(JSON.parse(String(init?.body)));
        return { json: async () => ({ sha: "tree-sha" }) } as Response;
      }
      if (method === "POST" && url.endsWith("/git/commits")) {
        return { json: async () => ({ sha: "commit-sha" }) } as Response;
      }
      if (method === "PATCH" && url.endsWith("/git/refs/heads/main")) {
        return { json: async () => ({ ref: "refs/heads/main" }) } as Response;
      }
      return { json: async () => ({ message: `Unexpected request: ${method} ${url}` }) } as Response;
    }) as typeof fetch;

    try {
      const files = baseline();
      files.set("web/src/App.tsx", "changed");
      const result = await pushUpdate("my-app", files, baseline(), "Update app", mockEnv, appsConfig, "parent-sha");

      expect(result.ok).toBe(true);
      expect(treeBodies).toHaveLength(1);
      expect(treeBodies[0].base_tree).toBe("base-tree-sha");
      expect(treeBodies[0].tree).toEqual([{ path: "web/src/App.tsx", mode: "100644", type: "blob", sha: "blob-sha" }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("push_update skips deleting a file main no longer has, and reports a rejected tree (#586)", async () => {
    const originalFetch = globalThis.fetch;
    const treeBodies: any[] = [];
    let treeResponse: object = { sha: "tree-sha" };
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || "GET";
      const path = new URL(url).pathname;
      if (method === "GET" && path.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: "parent-sha" } });
      if (method === "GET" && path.endsWith("/git/commits/parent-sha")) return Response.json({ tree: { sha: "base-tree-sha" } });
      if (method === "GET" && path.endsWith("/git/trees/base-tree-sha"))
        return Response.json({ tree: [{ path: "web/src/App.tsx", type: "blob", sha: "a" }] });
      if (method === "POST" && path.endsWith("/git/blobs")) return Response.json({ sha: "blob-sha" });
      if (method === "POST" && path.endsWith("/git/trees")) {
        treeBodies.push(JSON.parse(String(init?.body)));
        return Response.json(treeResponse);
      }
      if (method === "POST" && path.endsWith("/git/commits")) return Response.json({ sha: "commit-sha" });
      if (method === "PATCH" && path.endsWith("/git/refs/heads/main")) return Response.json({ ref: "refs/heads/main" });
      return Response.json({ message: `Unexpected request: ${method} ${path}` });
    }) as typeof fetch;

    try {
      const base = new Map([
        ["web/src/App.tsx", "v0"],
        ["web/src/gone.ts", "removed from main outside the session"],
      ]);
      const files = new Map([["web/src/App.tsx", "v1"]]);

      const pushed = await pushUpdate("my-app", files, base, "Update app", mockEnv, appsConfig, "parent-sha");
      expect(pushed.ok).toBe(true);
      expect(treeBodies[0].tree).toEqual([{ path: "web/src/App.tsx", mode: "100644", type: "blob", sha: "blob-sha" }]);

      const onlyGone = await pushUpdate(
        "my-app",
        new Map([["web/src/App.tsx", "v0"]]),
        base,
        "Update app",
        mockEnv,
        appsConfig,
        "parent-sha",
      );
      expect(onlyGone).toMatchObject({ ok: true, skipped: true });
      expect(treeBodies).toHaveLength(1);

      treeResponse = { message: "GitRPC::BadObjectState" };
      const rejected = await pushUpdate("my-app", files, base, "Update app", mockEnv, appsConfig, "parent-sha");
      expect(rejected).toEqual({
        ok: false,
        message: "Error: Failed to create tree for freeappstore-online/my-app: GitRPC::BadObjectState",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    { name: "new repository", existing: false, bootstrapOnly: false, raced: false, emptyRefStatus: 404 },
    { name: "new empty repository with GitHub ref 409", existing: false, bootstrapOnly: false, raced: false, emptyRefStatus: 409 },
    { name: "existing empty repository", existing: true, bootstrapOnly: false, raced: false, emptyRefStatus: 404 },
    { name: "retry after bootstrap commit", existing: true, bootstrapOnly: true, raced: false, emptyRefStatus: 404 },
    { name: "concurrent empty-repository initialization", existing: true, bootstrapOnly: false, raced: true, emptyRefStatus: 404 },
  ])("$name seeds the scaffold before pushing the agent delta", async ({ existing, bootstrapOnly, raced, emptyRefStatus }) => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const treeBodies: any[] = [];
    const repoCreateBodies: any[] = [];
    let blobCount = 0;
    let commitCount = 0;
    let initialized = bootstrapOnly;
    let initContent = "";
    const base = baseline();
    const bootstrapPath = "pnpm-workspace.yaml";
    const routes: {
      method: string;
      suffix: string;
      json: (init?: RequestInit) => unknown;
    }[] = [
      { method: "GET", suffix: "/repos/freeappstore-online/my-app", json: () => (existing ? { id: 123 } : {}) },
      {
        method: "POST",
        suffix: "/orgs/freeappstore-online/repos",
        json: (init) => {
          repoCreateBodies.push(JSON.parse(String(init?.body)));
          return { id: 123 };
        },
      },
      {
        method: "GET",
        suffix: "/git/ref/heads/main",
        json: () =>
          commitCount > 0
            ? { object: { sha: "scaffold-sha" } }
            : initialized
              ? { object: { sha: "init-sha" } }
              : emptyRefStatus === 409
                ? { message: "Git Repository is empty." }
                : {},
      },
      {
        method: "PUT",
        suffix: `/contents/${bootstrapPath}`,
        json: (init) => {
          initialized = true;
          initContent = JSON.parse(String(init?.body)).content;
          return raced ? { message: "Repository changed concurrently" } : { content: { sha: "init-blob" }, commit: { sha: "init-sha" } };
        },
      },
      {
        method: "GET",
        suffix: "/git/commits/init-sha",
        json: () => ({
          message: `Initialize FreeAppStore scaffold: my-app`,
          tree: { sha: "init-tree" },
          parents: [],
        }),
      },
      {
        method: "GET",
        suffix: "/git/trees/init-tree?recursive=1",
        json: () => ({ tree: [{ path: bootstrapPath, type: "blob" }] }),
      },
      {
        method: "GET",
        suffix: `/contents/${bootstrapPath}?ref=main`,
        json: () => ({ encoding: "base64", content: initContent || btoa(base.get(bootstrapPath)!) }),
      },
      {
        method: "POST",
        suffix: "/git/blobs",
        json: () => {
          blobCount += 1;
          return { sha: `blob-${blobCount}` };
        },
      },
      {
        method: "POST",
        suffix: "/git/trees",
        json: (init) => {
          treeBodies.push(JSON.parse(String(init?.body)));
          return { sha: treeBodies.length === 1 ? "scaffold-tree" : "delta-tree" };
        },
      },
      {
        method: "POST",
        suffix: "/git/commits",
        json: () => {
          commitCount += 1;
          return { sha: commitCount === 1 ? "scaffold-sha" : "delta-sha" };
        },
      },
      { method: "POST", suffix: "/git/refs", json: () => ({ ref: "refs/heads/main" }) },
      { method: "GET", suffix: "/git/commits/scaffold-sha", json: () => ({ tree: { sha: "scaffold-tree" } }) },
      { method: "PATCH", suffix: "/git/refs/heads/main", json: () => ({ ref: "refs/heads/main" }) },
      {
        method: "GET",
        suffix: "/actions/runs?per_page=10",
        json: () => ({ workflow_runs: [{ id: 1, status: "completed", conclusion: "success", head_sha: "delta-sha" }] }),
      },
    ];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || "GET";
      const route = routes.find((candidate) => candidate.method === method && url.endsWith(candidate.suffix));
      const status =
        route?.method === "GET" && route.suffix === "/git/ref/heads/main"
          ? initialized || commitCount > 0
            ? 200
            : emptyRefStatus
          : route?.method === "GET" && route.suffix === "/repos/freeappstore-online/my-app"
            ? existing
              ? 200
              : 404
            : route?.method === "PUT"
              ? raced
                ? 409
                : 201
              : route
                ? 200
                : 404;
      return { status, json: async () => (route ? route.json(init) : { message: `Unexpected request: ${method} ${url}` }) } as Response;
    }) as typeof fetch;

    try {
      const files = baseline();
      files.set("web/src/App.tsx", "changed");
      const status = vi.fn();
      const result = deployApp(
        { id: "my-app", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
        files,
        mockEnv,
        appsConfig,
        status,
        existing,
        base,
      );
      await vi.advanceTimersByTimeAsync(8000);
      await result;

      expect(repoCreateBodies.length).toBe(existing ? 0 : 1);
      if (!existing) expect(repoCreateBodies[0]).toMatchObject({ name: "my-app", auto_init: false });
      if (!bootstrapOnly) expect(initContent).toBe(btoa(base.get(bootstrapPath)!));
      expect(treeBodies).toHaveLength(2);
      expect(treeBodies[0].base_tree).toBe("init-tree");
      expect(treeBodies[0].tree.map((entry: { path: string }) => entry.path).sort()).toEqual([...base.keys()].sort());
      expect(treeBodies[1].base_tree).toBe("scaffold-tree");
      expect(treeBodies[1].tree).toEqual([{ path: "web/src/App.tsx", mode: "100644", type: "blob", sha: "blob-7" }]);
      expect(status).toHaveBeenCalledWith({ phase: "live", appUrl: "https://my-app.freeappstore.online" });
    } finally {
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("refuses to push a delta when main is not the commit the baseline matches (#1048)", async () => {
    const originalFetch = globalThis.fetch;
    const writes: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || "GET";
      if (method !== "GET") writes.push(`${method} ${url}`);
      if (method === "GET" && url.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: "owner-pushed-sha" } });
      return Response.json({ message: `Unexpected request: ${method} ${url}` }, { status: 404 });
    }) as typeof fetch;
    try {
      const files = baseline();
      files.set("web/src/App.tsx", "changed");
      const result = await pushUpdate("my-app", files, baseline(), "Update app", mockEnv, appsConfig, "parent-sha");
      expect(result.ok).toBe(false);
      expect(result.message).toContain("Not pushed: the repo moved");
      expect(writes).toEqual([]); // no blob, tree, commit or ref update
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("status message: empty push_update is a successful no-op", async () => {
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.fn() as unknown as typeof fetch;
    globalThis.fetch = fetchSpy;
    try {
      const result = await pushUpdate("my-app", baseline(), baseline(), "Update app", mockEnv, appsConfig, "parent");
      expect(result).toEqual({
        ok: true,
        skipped: true,
        message: "No agent-authored changes to push for freeappstore-online/my-app; platform scaffold and current app files are unchanged.",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not initialize or write into a populated existing repository", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ method: string; url: string }> = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, url });
      const path = new URL(url).pathname;
      if (method === "GET" && path.endsWith("/repos/freeappstore-online/my-app")) return Response.json({ id: 123 });
      if (method === "GET" && path.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: "parent" } });
      if (method === "GET" && path.endsWith("/git/commits/parent"))
        return Response.json({ message: "Existing app history", tree: { sha: "existing-tree" }, parents: [{ sha: "older" }] });
      return Response.json({ message: `Unexpected request: ${method} ${path}` }, { status: 404 });
    });

    try {
      const base = baseline();
      const status = vi.fn();
      await deployApp(
        { id: "my-app", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
        baseline(),
        mockEnv,
        appsConfig,
        status,
        true,
        base,
      );

      expect(calls.some((call) => call.method === "PUT" && call.url.includes("/contents/"))).toBe(false);
      expect(calls.some((call) => call.url.endsWith("/git/blobs"))).toBe(false);
      expect(status).toHaveBeenCalledWith({ phase: "live", appUrl: "https://my-app.freeappstore.online" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    [409, "Repository is locked"],
    [403, "Resource not accessible by integration"],
  ])("does not treat an unrelated ref HTTP %i as an empty repository", async (httpStatus, message) => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ method: string; url: string }> = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, url });
      if (url.endsWith("/repos/freeappstore-online/my-app")) return Response.json({ id: 123 });
      if (url.endsWith("/git/ref/heads/main")) return Response.json({ message }, { status: httpStatus });
      return Response.json({ message: `Unexpected request: ${method} ${url}` }, { status: 404 });
    });

    try {
      await expect(
        deployApp(
          { id: "my-app", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
          baseline(),
          mockEnv,
          appsConfig,
          vi.fn(),
          true,
          baseline(),
        ),
      ).rejects.toThrow(`(${httpStatus})`);
      expect(calls).toHaveLength(2);
      expect(calls.some((call) => call.method === "PUT")).toBe(false);
      expect(calls.some((call) => call.url.endsWith("/git/blobs"))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not mistake matching scaffold paths with different blob contents for the canonical scaffold", async () => {
    const originalFetch = globalThis.fetch;
    const base = baseline();
    const writes: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = new URL(url).pathname;
      if (method === "GET" && path.endsWith("/repos/freeappstore-online/my-app")) return Response.json({ id: 123 });
      if (method === "GET" && path.endsWith("/git/ref/heads/main")) {
        return writes.length
          ? Response.json({ object: { sha: "other-head" } })
          : Response.json({ message: "Git Repository is empty." }, { status: 409 });
      }
      if (method === "PUT" && path.endsWith("/contents/pnpm-workspace.yaml")) {
        writes.push("bootstrap");
        return Response.json({ message: "Repository changed concurrently" }, { status: 409 });
      }
      if (method === "GET" && path.endsWith("/git/commits/other-head")) {
        return Response.json({ message: "Someone else's commit", tree: { sha: "other-tree" }, parents: [{ sha: "older" }] });
      }
      if (method === "GET" && path.endsWith("/git/trees/other-tree")) {
        return Response.json({ tree: [...base.keys()].map((filePath) => ({ path: filePath, type: "blob", sha: "different-content" })) });
      }
      return Response.json({ message: `Unexpected request: ${method} ${path}` }, { status: 404 });
    });

    try {
      await expect(
        deployApp(
          { id: "my-app", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
          base,
          mockEnv,
          appsConfig,
          vi.fn(),
          true,
          base,
        ),
      ).rejects.toThrow(/changed while its initial scaffold was being created/);
      expect(writes).toEqual(["bootstrap"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("distinguishes repository authorization failures from a missing repository", async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string) => {
      calls.push(url);
      return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    });

    try {
      const status = vi.fn();
      await deployApp(
        { id: "my-app", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
        baseline(),
        mockEnv,
        appsConfig,
        status,
        false,
        baseline(),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("/repos/freeappstore-online/my-app");
      expect(status).toHaveBeenCalledWith(expect.objectContaining({ phase: "error", error: expect.stringContaining("403") }));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not treat a repository with a non-main default branch as empty", async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string) => {
      calls.push(url);
      return Response.json({ id: 123, default_branch: "master" });
    });

    try {
      const status = vi.fn();
      await deployApp(
        { id: "my-app", name: "My App", category: "utilities", icon: "x", iconBg: "#fff", description: "test" },
        baseline(),
        mockEnv,
        appsConfig,
        status,
        true,
        baseline(),
      );
      expect(calls).toHaveLength(1);
      expect(status).toHaveBeenCalledWith(expect.objectContaining({ phase: "error", error: expect.stringContaining("not main") }));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("deploy run polling (#11)", () => {
  const SHA = "abc123";
  const FAILED_LOG = [
    "2026-09-26T10:00:01.0000000Z > vite build",
    "2026-09-26T10:00:02.0000000Z src/App.tsx(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    "2026-09-26T10:00:02.5000000Z ##[error]Process completed with exit code 2.",
  ].join("\n");

  /** GitHub stand-in: the run for SHA has `run`'s state; jobs + logs for a failure. */
  function mockGitHub(run: { status: string; conclusion: string | null }) {
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url.includes("/actions/runs?")) return Response.json({ workflow_runs: [{ id: 7, head_sha: SHA, ...run }] });
      if (url.endsWith("/actions/runs/7/jobs")) {
        return Response.json({
          jobs: [
            {
              id: 70,
              name: "build",
              status: "completed",
              conclusion: "failure",
              steps: [
                { name: "Install", status: "completed", conclusion: "success" },
                { name: "Build web", status: "completed", conclusion: "failure" },
                { name: "Upload to R2", status: "completed", conclusion: "skipped" },
              ],
            },
          ],
        });
      }
      if (url.endsWith("/actions/jobs/70/logs")) return new Response(FAILED_LOG);
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
  }

  it("a failed run leads with the failing step and error line, within the 500 chars the session keeps", async () => {
    mockGitHub({ status: "completed", conclusion: "failure" });

    const status = await readDeployRun("dict", mockEnv, appsConfig, SHA);

    expect(status?.phase).toBe("error");
    const head = status?.phase === "error" ? status.error.slice(0, 500) : "";
    expect(head).toMatch(/^Build failed at build › Build web \(run 7\)/);
    expect(head).toContain("src/App.tsx(3,7) TS2322: Type 'string' is not assignable to type 'number'.");
    expect(head).toContain("https://github.com/freeappstore-online/dict/actions/runs/7");
  });

  it("a failed typecheck keeps every distinct error TS line, compactly, ahead of the step list (#1019)", async () => {
    // Shaped like freeappstore-online/lingualisten run 49929697022: 28 errors, most of them one mistake,
    // each followed by tsc's indented continuation lines.
    const stamp = "2026-12-16T23:16:29.4873228Z ";
    const log = [
      `${stamp}Current runner version: '2.338.2'`,
      `${stamp}##[error]src/App.tsx(5,8): error TS2305: Module '"@freeappstore/sdk/ui"' has no exported member 'SettingSpec'.`,
      `${stamp}##[error]src/App.tsx(152,13): error TS2322: Type 'string[] | undefined' is not assignable to type 'string[]'.`,
      `${stamp}  Type 'undefined' is not assignable to type 'string[]'.`,
      ...Array.from({ length: 12 }, (_, i) => [
        `${stamp}##[error]src/screens/Library${i}.tsx(${30 + i},24): error TS2538: Type '[string, (value: string) => void]' cannot be used as an index type.`,
        `${stamp}    Type '(value: string) => void' is not assignable to type 'ReactNode'.`,
      ]).flat(),
      `${stamp}##[error]Process completed with exit code 2.`,
    ].join("\n");
    mockGitHub({ status: "completed", conclusion: "failure" });
    const base = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) =>
      url.endsWith("/actions/jobs/70/logs") ? new Response(log) : base(url, init),
    ) as typeof fetch;

    const status = await readDeployRun("dict", mockEnv, appsConfig, SHA);

    const error = status?.phase === "error" ? status.error : "";
    expect(error).toMatch(/^Build failed at build › Build web \(run 7\)\nTypeScript errors \(14\):\n/);
    expect(error).toContain("src/App.tsx(5,8) TS2305: Module '\"@freeappstore/sdk/ui\"' has no exported member 'SettingSpec'.");
    expect(error).toContain("src/App.tsx(152,13) TS2322: Type 'string[] | undefined' is not assignable to type 'string[]'.");
    // The repeated mistake is one entry naming its first places, not twelve.
    expect(error.match(/TS2538/g)).toHaveLength(1);
    expect(error).toContain("src/screens/Library0.tsx(30,24) TS2538");
    expect(error).toContain("+8 more");
    expect(error).not.toContain("Current runner version");
    expect(error).not.toContain("is not assignable to type 'ReactNode'");
    expect(error.indexOf("TypeScript errors")).toBeLessThan(error.indexOf("Run: https://github.com"));
    expect(error.slice(0, 500)).toContain("SettingSpec");
  });

  it("a successful run is live", async () => {
    mockGitHub({ status: "completed", conclusion: "success" });
    expect(await readDeployRun("dict", mockEnv, appsConfig, SHA)).toEqual({ phase: "live", appUrl: "https://dict.freeappstore.online" });
  });

  it("an unfinished run is not a result yet", async () => {
    mockGitHub({ status: "in_progress", conclusion: null });
    expect(await readDeployRun("dict", mockEnv, appsConfig, SHA)).toBeNull();
  });

  it("times out as still building: returns null and never reports live", async () => {
    vi.useFakeTimers();
    try {
      mockGitHub({ status: "in_progress", conclusion: null });
      const statuses: DeployStatus[] = [];
      const done = waitForGitHubDeploy("dict", mockEnv, appsConfig, (s) => void statuses.push(s), SHA);
      await vi.advanceTimersByTimeAsync(DEPLOY_POLL_TIMEOUT_MS + 10_000);

      expect(await done).toBeNull();
      expect(statuses).toEqual([{ phase: "building", deployUrl: "https://dict.freeappstore.online" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("failureExcerpt ends at the failing step, not in the post-job cleanup (#592)", () => {
    const cleanup = "Post job cleanup.\n".repeat(400);
    const log = `${"setup line\n".repeat(400)}src/App.tsx(3,7): error TS2322: bad type\n##[error]Process completed with exit code 2.\n${cleanup}`;
    const excerpt = failureExcerpt(log);
    expect(excerpt.length).toBeLessThanOrEqual(1500);
    expect(excerpt).toContain("error TS2322");
    expect(excerpt.endsWith("##[error]Process completed with exit code 2.")).toBe(true);
    expect(failureExcerpt("no marker here")).toBe("no marker here");
  });

  it("keyErrorLines keeps error lines, drops timestamps and the exit-code noise", () => {
    expect(keyErrorLines(FAILED_LOG)).toEqual(["src/App.tsx(3,7): error TS2322: Type 'string' is not assignable to type 'number'."]);
  });
});

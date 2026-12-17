// #11: deploy and push_update report the real CI outcome (live, a concrete
// build failure with fix instructions, or still building) instead of a vague
// success, and check_deploy_status moves the session out of "building" once CI
// finishes. The GitHub-facing functions in deploy.ts are mocked; everything in
// infra-exec.ts is real.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConfig } from "./config";
import { computeFileDelta, type DeployStatus, deployApp, pushUpdate, readDeployRun, waitForGitHubDeploy } from "./deploy";
import { executeInfraTool } from "./infra-exec";

vi.mock("./deploy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deploy")>();
  return { ...actual, deployApp: vi.fn(), pushUpdate: vi.fn(), waitForGitHubDeploy: vi.fn(), readDeployRun: vi.fn() };
});

const deployMock = vi.mocked(deployApp);
const pushMock = vi.mocked(pushUpdate);
const waitMock = vi.mocked(waitForGitHubDeploy);
const readMock = vi.mocked(readDeployRun);

const APP_URL = "https://dict.freeappstore.online";
const BUILD_ERROR =
  "Build failed at build › Build web (run 7)\nsrc/App.tsx(3,7): error TS2322: Type 'string' is not assignable to type 'number'.";

/** D1 stand-in: `apps` ownership plus a record of every statement run. */
function makeDb(apps: Map<string, string>) {
  const ran: string[] = [];
  const inserted: unknown[][] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>(): Promise<T | null> {
              const owner = sql.includes("FROM apps WHERE id") ? apps.get(args[0] as string) : undefined;
              return owner ? ({ owner_login: owner } as T) : null;
            },
            async run() {
              ran.push(sql);
              if (sql.includes("INSERT INTO apps")) inserted.push(args);
              if (sql.includes("INSERT INTO apps") && !apps.has(args[0] as string)) apps.set(args[0] as string, args[1] as string);
              if (sql.includes("DELETE FROM apps") && apps.get(args[0] as string) === args[1]) apps.delete(args[0] as string);
              return { success: true };
            },
          };
        },
      };
    },
  };
  return { db, ran, inserted };
}

function makeCtx(overrides: { appId?: string | null; deployStatus?: DeployStatus | null } = {}) {
  // A session bound to an app is working on alice's own app.
  const apps = new Map<string, string>(overrides.appId ? [[overrides.appId, "alice"]] : []);
  const { db, ran, inserted } = makeDb(apps);
  const published: string[] = [];
  const events: string[] = [];
  const publishResponse = { current: () => new Response("{}", { status: 200 }) };
  const PLATFORM = {
    fetch: vi.fn(async (url: string, init: RequestInit) => {
      // The session re-check before deploy (#518) is not a publish.
      if (url.endsWith("/v1/auth/me")) return Response.json({ id: "gh:1", aud: "console" });
      events.push("publish");
      published.push(String(init.body));
      return publishResponse.current();
    }),
  };
  const statuses: DeployStatus[] = [];
  const ctx = {
    appId: overrides.appId ?? null,
    ownerLogin: "alice",
    authHeader: "Bearer tok",
    files: new Map<string, string>(),
    env: { GITHUB_TOKEN: "gh", DB: db as never, PLATFORM: PLATFORM as never },
    config: getConfig("apps"),
    deployStatus: overrides.deployStatus ?? null,
    repoHead: "head-1",
    onDeployStatus: vi.fn(async (s: DeployStatus) => {
      statuses.push(s);
    }),
    onAppDeployed: vi.fn(),
  };
  return { ctx, apps, ran, inserted, published, statuses, events, publishResponse };
}

const deployCall = {
  id: "t1",
  name: "deploy",
  input: { id: "dict", name: "Dict", category: "learning", icon: "x", iconBg: "#fff", description: "A dictionary" },
};
const pushCall = { id: "t2", name: "push_update", input: { id: "dict", message: "fix" } };

/** Make deployApp report `statuses` through onStatus, as the real one does. */
function deployReports(...statuses: DeployStatus[]) {
  deployMock.mockImplementation(async (_cfg, _files, _env, _config, onStatus) => {
    for (const status of statuses) await onStatus(status);
  });
}

const originalFetch = globalThis.fetch;
beforeEach(() => {
  vi.resetAllMocks();
  // repoExists: the id is free.
  globalThis.fetch = vi.fn(async (url: RequestInfo | URL) =>
    String(url).endsWith("/git/ref/heads/main") ? Response.json({ object: { sha: "head-1" } }) : new Response("{}", { status: 404 }),
  ) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("deploy reports the CI outcome (#11)", () => {
  it("successful deploy: says live only once CI reached live", async () => {
    deployReports({ phase: "building", deployUrl: APP_URL }, { phase: "live", appUrl: APP_URL });
    const { ctx } = makeCtx();

    const result = await executeInfraTool(deployCall, ctx);

    expect(result).toBe(`Deploy succeeded. Live: ${APP_URL}. Store listing registered; it appears after the first successful deploy.`);
  });

  it("terminal error deploy: fails with the build reason and fix instructions, keeps the app provisioned", async () => {
    deployReports({ phase: "building", deployUrl: APP_URL }, { phase: "error", error: BUILD_ERROR });
    const { ctx, apps, published, statuses } = makeCtx();

    const result = await executeInfraTool(deployCall, ctx);

    expect(result).toMatch(/^Deploy FAILED: the code was pushed but the build broke\./);
    expect(result).toContain("error TS2322");
    expect(result).toContain("Use get_build_logs to see the full log and fix the code in the draft; the orchestrator publishes again.");
    // The code is on GitHub, so ownership stays; /v1/publish (repo, route, listing) ran once, before the push.
    expect(apps.get("dict")).toBe("alice");
    expect(published).toHaveLength(1);
    // The error was reported once, by the build, not repeated by the tool.
    expect(statuses.filter((s) => s.phase === "error")).toHaveLength(1);
  });

  it("poll timeout: says CI is still building, never live, and never reads as a failure", async () => {
    deployReports({ phase: "building", deployUrl: APP_URL });
    const { ctx, statuses } = makeCtx();

    const result = await executeInfraTool(deployCall, ctx);

    expect(result).toMatch(/^Deploy pushed\. CI is still building/);
    expect(result).toContain("check_deploy_status");
    // The session's follow-up prompt treats /error|fail|threw/ as a broken action.
    expect(result).not.toMatch(/error|fail|threw/i);
    expect(statuses.some((s) => s.phase === "live")).toBe(false);
  });

  it("failure before the code was pushed stops there and releases the claim", async () => {
    deployReports({ phase: "error", error: "GitHub repo creation failed: 422" });
    const { ctx, apps, ran } = makeCtx();

    const result = await executeInfraTool(deployCall, ctx);

    expect(result).toBe("Deploy FAILED: GitHub repo creation failed: 422");
    expect(apps.has("dict")).toBe(false);
    expect(ran.some((sql) => sql.includes("INSERT INTO routes"))).toBe(false);
  });
});

describe("push-time preflight blocks a broken app before anything is created or pushed (#550)", () => {
  function appFiles(webPackage: object, manifestIcon = "/icon.svg") {
    return new Map<string, string>([
      ["fas.json", JSON.stringify({ appId: "dict", applicationRoot: "web" })],
      ["package.json", JSON.stringify({ name: "dict", scripts: { build: "pnpm --dir web build" } })],
      ["web/package.json", JSON.stringify(webPackage)],
      ["web/index.html", '<script type="module" src="/src/main.tsx"></script>'],
      ["web/src/main.tsx", "import './App';"],
      ["web/src/App.tsx", "export default () => null"],
      ["web/public/icon.svg", "<svg></svg>"],
      ["web/public/manifest.json", JSON.stringify({ icons: [{ src: manifestIcon }] })],
    ]);
  }

  it("refuses deploy when scripts.test runs vitest that is not installed", async () => {
    const { ctx, published } = makeCtx();
    ctx.files = appFiles({ scripts: { build: "vite build", test: "vitest run" } });

    const result = await executeInfraTool(deployCall, ctx);

    expect(result).toMatch(/^Deploy BLOCKED:/);
    expect(result).toContain("scripts.test runs vitest");
    expect(published).toHaveLength(0);
    expect(deployMock).not.toHaveBeenCalled();
  });

  it("refuses push_update when a declared icon was never committed", async () => {
    const { ctx } = makeCtx({ appId: "dict" });
    ctx.files = appFiles({ scripts: { build: "vite build" } }, "/pwa-512x512.png");

    const result = await executeInfraTool(pushCall, ctx);

    expect(result).toMatch(/^Deploy BLOCKED:/);
    expect(result).toContain("/pwa-512x512.png");
    expect(pushMock).not.toHaveBeenCalled();
  });
});

describe("deploy provisions before it pushes (#548)", () => {
  it("publishes the route and listing BEFORE the first push, so the first deploy cannot hit 'has no route'", async () => {
    const { ctx, events } = makeCtx();
    deployMock.mockImplementation(async (_cfg, _files, _env, _config, onStatus) => {
      events.push("push");
      await onStatus({ phase: "live", appUrl: APP_URL });
    });

    await executeInfraTool(deployCall, ctx);

    expect(events).toEqual(["publish", "push"]);
  });

  it("a failing /v1/publish stops the deploy: nothing is pushed and the session reports the reason", async () => {
    const { ctx, publishResponse, statuses } = makeCtx();
    publishResponse.current = () =>
      Response.json(
        { error: "admin_provision_partial_failure", failedSteps: [{ name: "Hosting route", detail: "D1 write failed" }] },
        { status: 502 },
      );

    const result = await executeInfraTool(deployCall, ctx);

    expect(deployMock).not.toHaveBeenCalled();
    expect(result).toMatch(/^Deploy FAILED: Provisioning dict failed, so nothing was pushed: Hosting route: D1 write failed/);
    expect(statuses.at(-1)).toEqual({
      phase: "error",
      error: "Provisioning dict failed, so nothing was pushed: Hosting route: D1 write failed",
    });
    expect(ctx.onAppDeployed).not.toHaveBeenCalled();
  });

  it("a thrown publish error is surfaced, never swallowed", async () => {
    const { ctx } = makeCtx();
    ctx.env.PLATFORM.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/v1/auth/me")) return Response.json({ id: "gh:1", aud: "console" });
      throw new Error("service binding down");
    });

    const result = await executeInfraTool(deployCall, ctx);

    expect(result).toContain("service binding down");
    expect(deployMock).not.toHaveBeenCalled();
  });

  it("records the normalised category and the chosen type, not placeholders", async () => {
    deployReports({ phase: "live", appUrl: APP_URL });
    const { ctx, inserted, published } = makeCtx();

    await executeInfraTool({ ...deployCall, input: { ...deployCall.input, category: "health", type: "connected" } }, ctx);

    // apps insert binds: id, owner, owner_id, created_at, category, type, ...
    expect(inserted[0]?.[4]).toBe("Health & Fitness");
    expect(inserted[0]?.[5]).toBe("connected");
    expect(JSON.parse(published[0]!)).toMatchObject({ category: "Health & Fitness", type: "connected" });
    expect(JSON.parse(published[0]!).repo).toBeUndefined();
  });

  it("re-running deploy for the same id after a failed provision resumes and completes", async () => {
    // The repo exists (an earlier run created it), so the claim is kept for the retry.
    globalThis.fetch = vi.fn(async () => Response.json({ id: 1 }, { status: 200 })) as typeof fetch;
    // A new session: the earlier one left the owned apps row and the repo behind.
    const { ctx, apps, publishResponse } = makeCtx({ appId: "dict" });
    ctx.appId = null;
    publishResponse.current = () => new Response("boom", { status: 500 });

    const first = await executeInfraTool(deployCall, ctx);
    expect(first).toContain("Run deploy again to retry");
    expect(apps.get("dict")).toBe("alice");
    expect(deployMock).not.toHaveBeenCalled();

    publishResponse.current = () => new Response("{}", { status: 200 });
    deployReports({ phase: "building", deployUrl: APP_URL }, { phase: "live", appUrl: APP_URL });
    const second = await executeInfraTool(deployCall, ctx);

    expect(second).toContain("Deploy succeeded");
    expect(deployMock).toHaveBeenCalledTimes(1);
    expect(ctx.onAppDeployed).toHaveBeenCalledWith("dict", "Dict");
  });
});

describe("push_update reports the CI outcome (#11)", () => {
  beforeEach(() => {
    pushMock.mockResolvedValue({ ok: true, message: "Pushed update to freeappstore-online/dict (abc1234): 1 file.", commitSha: "abc1234" });
  });

  it("successful update: live", async () => {
    waitMock.mockResolvedValue({ phase: "live", appUrl: APP_URL });
    const { ctx } = makeCtx({ appId: "dict" });

    const result = await executeInfraTool(pushCall, ctx);

    expect(result).toContain(`Update deployed and LIVE at ${APP_URL}.`);
    expect(waitMock).toHaveBeenCalledWith("dict", ctx.env, ctx.config, ctx.onDeployStatus, "abc1234");
  });

  it("failed update: the build reason and fix instructions", async () => {
    waitMock.mockResolvedValue({ phase: "error", error: BUILD_ERROR });
    const { ctx } = makeCtx({ appId: "dict" });

    const result = await executeInfraTool(pushCall, ctx);

    expect(result).toMatch(/^Update pushed but the build FAILED:/);
    expect(result).toContain("error TS2322");
    expect(result).toContain("Use get_build_logs to see the full log and fix the code in the draft; the orchestrator publishes again.");
  });

  it("poll timeout: still building, not a failure", async () => {
    waitMock.mockResolvedValue(null);
    const { ctx } = makeCtx({ appId: "dict" });

    const result = await executeInfraTool(pushCall, ctx);

    expect(result).toContain("CI is still building");
    expect(result).not.toMatch(/error|fail|threw/i);
  });
});

describe("check_deploy_status settles a build that finished after the wait (#11)", () => {
  const checkCall = { id: "t3", name: "check_deploy_status", input: { id: "dict" } };

  it("moves a session stuck on building to live", async () => {
    readMock.mockResolvedValue({ phase: "live", appUrl: APP_URL });
    const { ctx, statuses } = makeCtx({ appId: "dict", deployStatus: { phase: "building", deployUrl: APP_URL } });

    const result = await executeInfraTool(checkCall, ctx);

    expect(statuses).toEqual([{ phase: "live", appUrl: APP_URL }]);
    expect(result).toBe(`Latest deploy: live at ${APP_URL}`);
  });

  it("reports a late failure once, with fix instructions", async () => {
    readMock.mockResolvedValue({ phase: "error", error: BUILD_ERROR });
    const { ctx, statuses } = makeCtx({ appId: "dict", deployStatus: { phase: "building", deployUrl: APP_URL } });

    const result = await executeInfraTool(checkCall, ctx);

    expect(statuses).toEqual([{ phase: "error", error: BUILD_ERROR }]);
    expect(result).toContain("error TS2322");
    expect(result).toContain("the orchestrator publishes again");

    // Polling again: same failure, nothing new to record.
    const again = makeCtx({ appId: "dict", deployStatus: { phase: "error", error: BUILD_ERROR } });
    await executeInfraTool(checkCall, again.ctx);
    expect(again.statuses).toEqual([]);
  });
});

describe("push_update ownership guard (#12)", () => {
  it("refuses a non-owner before anything is pushed, even when the session is bound to the app", async () => {
    const { ctx, apps } = makeCtx({ appId: "dict" });
    apps.set("dict", "someone-else");

    const result = await executeInfraTool(pushCall, ctx);

    expect(result).toBe('Error: you do not own the app "dict", so push_update is refused.');
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("lets a platform admin update an app they don't own", async () => {
    pushMock.mockResolvedValue({ ok: true, message: "Pushed update.", commitSha: "abc1234" });
    waitMock.mockResolvedValue({ phase: "live", appUrl: APP_URL });
    const { ctx, apps } = makeCtx({ appId: "dict" });
    apps.set("dict", "someone-else");

    const result = await executeInfraTool(pushCall, { ...ctx, isAdmin: true });

    expect(result).toContain("LIVE");
    expect(pushMock).toHaveBeenCalledOnce();
  });

  it("refuses when ownership can't be checked (no D1)", async () => {
    const { ctx } = makeCtx({ appId: "dict" });

    const result = await executeInfraTool(pushCall, { ...ctx, env: { ...ctx.env, DB: undefined } });

    expect(result).toMatch(/cannot verify ownership/);
    expect(pushMock).not.toHaveBeenCalled();
  });
});

describe("the baseline follows what was pushed (#38)", () => {
  /** Record, at call time, the delta each push would send. */
  function capturePushes(result: Awaited<ReturnType<typeof pushUpdate>>) {
    const sent: Array<Map<string, string | null>> = [];
    pushMock.mockImplementation(async (_id, files, baseline) => {
      sent.push(computeFileDelta(files, baseline));
      return result;
    });
    waitMock.mockResolvedValue({ phase: "live", appUrl: APP_URL });
    return sent;
  }

  it("deletes a pushed file the agent later removed, and resends nothing else", async () => {
    const sent = capturePushes({ ok: true, message: "Pushed.", commitSha: "c1" });
    const { ctx } = makeCtx({ appId: "dict" });
    const session = { ...ctx, baselineFiles: new Map([["web/src/App.tsx", "v0"]]) };
    session.files.set("web/src/App.tsx", "v1");
    session.files.set("web/src/util.ts", "helper");

    await executeInfraTool(pushCall, session);
    session.files.delete("web/src/util.ts");
    await executeInfraTool(pushCall, session);

    expect(sent[0]).toEqual(
      new Map([
        ["web/src/App.tsx", "v1"],
        ["web/src/util.ts", "helper"],
      ]),
    );
    // Before #38 the baseline stayed at v0, so this resent App.tsx and never deleted util.ts.
    expect(sent[1]).toEqual(new Map([["web/src/util.ts", null]]));
  });

  it("a push with nothing to send reports the last build's failure, not live (#592)", async () => {
    pushMock.mockResolvedValue({ ok: true, skipped: true, message: "No changes to push." });
    readMock.mockResolvedValue({ phase: "error", error: "Build failed at build" });
    const { ctx } = makeCtx({ appId: "dict" });

    const result = await executeInfraTool(pushCall, ctx);

    expect(result).toContain("The last build FAILED");
    expect(ctx.onDeployStatus).toHaveBeenLastCalledWith({ phase: "error", error: "Build failed at build" });
  });

  it("leaves the baseline alone when the push didn't land", async () => {
    capturePushes({ ok: false, message: "Error: failed to update ref" });
    const { ctx } = makeCtx({ appId: "dict" });
    const baselineFiles = new Map([["web/src/App.tsx", "v0"]]);
    ctx.files.set("web/src/App.tsx", "v1");

    await executeInfraTool(pushCall, { ...ctx, baselineFiles });

    expect(baselineFiles).toEqual(new Map([["web/src/App.tsx", "v0"]]));
  });

  it("a first deploy that pushed code moves the baseline; one that failed before pushing doesn't", async () => {
    deployReports({ phase: "building", deployUrl: APP_URL }, { phase: "live", appUrl: APP_URL });
    const pushed = makeCtx();
    const pushedBaseline = new Map([["web/src/App.tsx", "template"]]);
    pushed.ctx.files.set("web/src/App.tsx", "built");
    await executeInfraTool(deployCall, { ...pushed.ctx, baselineFiles: pushedBaseline });
    expect(pushedBaseline.get("web/src/App.tsx")).toBe("built");

    deployReports({ phase: "error", error: "GitHub repo creation failed: 422" });
    const failed = makeCtx();
    const failedBaseline = new Map([["web/src/App.tsx", "template"]]);
    failed.ctx.files.set("web/src/App.tsx", "built");
    await executeInfraTool(deployCall, { ...failed.ctx, baselineFiles: failedBaseline });
    expect(failedBaseline.get("web/src/App.tsx")).toBe("template");
  });
});

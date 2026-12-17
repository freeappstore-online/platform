/** Execute infra tools server-side. Extracted from session.ts to keep it manageable. */

import { APP_ID_RE } from "../../../packages/backend/src/lib/apps";
import { isReservedAppId } from "../../../packages/backend/src/lib/reserved-app-ids";
import { runSourcePreflight } from "../../../packages/compliance/src/checks/source-preflight";
import type { CheckResult } from "../../../packages/compliance/src/types";
import { checkBuildSanity, formatSanityBlock } from "./build-sanity";
import { formatSharedFailure, runSharedChecks } from "./compliance";
import type { StoreConfig } from "./config";
import type { DeployEnv, DeployStatus } from "./deploy";
import { deployApp, pushUpdate, readDeployRun, waitForGitHubDeploy } from "./deploy";
import { checkDeployStatus, fetchUrl, getAuditResults, getBuildLogs, getCIResults, listDeployed } from "./infra";
import type { ToolCall } from "./providers/types";
import { fetchRepoHead, REPO_MOVED_PREFIX } from "./repo-sync";
import { fetchUrlDenied } from "./ssrf";
import { substituteAppName } from "./template";

// FreeAppStore ids use the backend's APP_ID_RE (#279): the storefront listing,
// unpublish and admin transfer all use it, so an id the agent deployed outside
// it went live but couldn't be listed or managed.
const FAS_APP_ID_MAX = 31;
const ID_RULE_TEXT = "Must be 2-31 characters: a lowercase letter first, then lowercase letters, numbers and hyphens.";

interface ExecContext {
  appId: string | null;
  /** Immutable account id (`gh:<numeric>`): what `apps.owner_id` is checked against (#566). */
  ownerId?: string | null;
  ownerLogin: string | null;
  /** Platform admin: may update any app (#12). */
  isAdmin?: boolean;
  authHeader?: string;
  files: Map<string, string>;
  baselineFiles?: Map<string, string>;
  /** The repo commit `baselineFiles` matches; push_update refuses any other head (#1048). */
  repoHead?: string;
  /** The repo head after a deploy or push landed. */
  onRepoHead?: (sha: string) => void;
  env: DeployEnv;
  config: StoreConfig;
  /** Awaited at every call site so the session's storage write settles before
   *  the deploy moves on (#41). */
  onDeployStatus: (status: DeployStatus) => void | Promise<void>;
  /** The session's current deploy status, so check_deploy_status only reports a change. */
  deployStatus?: DeployStatus | null;
  onAppDeployed: (id: string, name: string) => void | Promise<void>;
  /** TypeScript errors the builder's typecheck found in the current source; null when none are known (#1019). */
  typeErrors?: () => Promise<string[] | null>;
}

/** What the model should do after a terminal build failure (#11). */
const FIX_HINT = "Use get_build_logs to see the full log and fix the code in the draft; the orchestrator publishes again.";
/** For a deploy that outlived the poll window. Deliberately avoids "error"/"fail",
 *  which would make the follow-up prompt treat an unfinished build as broken. */
const STILL_BUILDING =
  "CI is still building, so it is not live yet. Call check_deploy_status shortly to confirm it went live; if the build did not succeed, it will say why.";

/** The model-facing refusal when the code breaks the no-payments or no-ads rule. */
function formatRuleBlock(fails: CheckResult[], config: StoreConfig): string {
  const lines = fails.map((result) => `  - ${formatSharedFailure(result)}`);
  return (
    `Deploy BLOCKED: ${config.storeName} ${config.noun}s are free: they take no payments and show no ads. ` +
    `Remove these, then deploy again:\n\n${lines.join("\n")}`
  );
}

/** The model-facing refusal while the draft has TypeScript errors (#1019). */
export function formatTypeErrorBlock(errors: string[]): string {
  return (
    `Deploy BLOCKED: the draft has TypeScript errors. The app's CI runs the same typecheck and would fail, ` +
    `leaving the old version live. Fix these in the source, then deploy again:\n\n${errors.map((error) => `  - ${error}`).join("\n")}`
  );
}

/** Re-check the caller's bearer with the backend. Skipped only where there is no binding or token to check with. */
async function sessionStillValid(ctx: ExecContext): Promise<boolean> {
  if (!ctx.env.PLATFORM || !ctx.authHeader) return true;
  try {
    const res = await ctx.env.PLATFORM.fetch("https://backend/v1/auth/me", {
      headers: { Authorization: ctx.authHeader },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Execute a single infra tool. Returns the result string. */
export async function executeInfraTool(tc: ToolCall, ctx: ExecContext): Promise<string> {
  const { config } = ctx;

  // Authorization: scope write tools to the session's own item
  const requestedId = tc.input.id as string | undefined;
  // The id these tools act on: the one named, else the session's own. Resolved
  // once so an omitted `id` can never reach GitHub as "undefined" (#575).
  const id = requestedId || ctx.appId || undefined;
  if (["push_update", "get_build_logs", "get_ci_results", "check_deploy_status", "get_audit_results"].includes(tc.name)) {
    if (!ctx.appId || !id) return `Error: no ${config.noun} deployed yet. Deploy first before using ${tc.name}.`;
    if (id !== ctx.appId) return `Error: you can only ${tc.name} on your own ${config.noun} "${ctx.appId}". No access to "${id}".`;
  }

  // Validate deploy ID
  if (tc.name === "deploy" && tc.input.id) {
    const deployId = tc.input.id as string;
    if (!APP_ID_RE.test(deployId) || deployId.startsWith("free") || deployId.startsWith("pro") || isReservedAppId(deployId)) {
      return `Error: invalid ${config.noun} ID "${deployId}". ${ID_RULE_TEXT} No "free"/"pro" prefix, no reserved names.`;
    }
    if (ctx.appId && ctx.appId !== deployId) {
      return `Error: this session already deployed "${ctx.appId}". Create a new project for a different ${config.noun}.`;
    }
  }

  // The session was validated up to 30 minutes ago (session.ts). deploy and
  // push_update write to GitHub with the platform token, so ask the backend
  // again: a sign-out-everywhere takes effect here at once (#518).
  if (tc.name === "deploy" || tc.name === "push_update") {
    if (!(await sessionStillValid(ctx))) {
      return `Error: your session is no longer valid, so ${tc.name} is refused. Sign in again.`;
    }
  }

  if (tc.name === "push_update") {
    const denied = await pushUpdateDenied(id as string, ctx);
    if (denied) return denied;
  }

  if (tc.name === "deploy" || tc.name === "push_update") {
    if (ctx.files.has("fas.json")) {
      const preview = new Map(ctx.files);
      const expectedAppId = id;
      if (expectedAppId) applyPlaceholders(preview, expectedAppId, (tc.input.name as string) ?? expectedAppId);
      // One shared source-level preflight (build target, declared icons, test
      // script vs vitest), the same one MCP and `fas publish` run (#550).
      const preflight = await runSourcePreflight(
        {
          async *list() {
            yield* preview.keys();
          },
          async read(path) {
            return preview.get(path) ?? null;
          },
          async readBytes(path) {
            const text = preview.get(path);
            return text === undefined ? null : new TextEncoder().encode(text);
          },
        },
        { expectedAppId },
      );
      if (!preflight.ok) {
        const reasons = preflight.failures.join("\n  - ");
        await ctx.onDeployStatus({ phase: "error", error: preflight.failures[0] ?? "Preflight failed" });
        return `Deploy BLOCKED: ${preflight.failures.length === 1 ? reasons : `\n  - ${reasons}`}`;
      }
    }
    const findings = checkBuildSanity(ctx.files);
    if (findings.length) {
      await ctx.onDeployStatus({
        phase: "error",
        error: `Build check failed: ${findings.map((finding) => finding.file).join(", ")}`,
      });
      return formatSanityBlock(findings, config.noun);
    }
    // Payments and ads are hard platform rules (fas check fails them, app CI
    // and the Terms forbid them), so they block here like a broken build
    // instead of shipping and failing CI with the old version left live.
    const ruleFails = (await runSharedChecks(ctx.files)).filter((result) => result.status === "fail");
    if (ruleFails.length) {
      await ctx.onDeployStatus({
        phase: "error",
        error: `Compliance check failed: ${ruleFails.map((result) => result.name).join(", ")}`,
      });
      return formatRuleBlock(ruleFails, config);
    }
  }

  if ((tc.name === "deploy" || tc.name === "push_update") && ctx.typeErrors) {
    const typeErrors = await ctx.typeErrors();
    // A refusal, not a failed build: the live version and its status stay as they are.
    if (typeErrors) return formatTypeErrorBlock(typeErrors);
  }

  switch (tc.name) {
    case "deploy":
      return executeDeploy(tc, ctx);
    case "push_update":
      return executePushUpdate(tc, ctx, id as string);
    case "check_deploy_status":
      return executeCheckDeployStatus(id as string, ctx);
    case "list_deployed_apps":
      return listDeployed(ctx.env, config);
    case "fetch_url":
      return executeFetchUrl(tc, config);
    case "get_build_logs":
      return getBuildLogs(id as string, ctx.env, config);
    case "get_ci_results":
      return getCIResults(id as string, ctx.env, config);
    case "get_audit_results":
      return getAuditResults(id as string, config);
    default:
      return `Unknown infra tool: ${tc.name}`;
  }
}

/**
 * True if a repo with this id already exists in the org.
 *
 * Only 200 and 404 are answers. A 403 (rate limit), 429 or 5xx says nothing
 * about existence, and reporting "free" there is what let three sessions
 * deploy under one id (#29) — so anything else aborts the deploy instead.
 */
async function repoExists(id: string, ctx: ExecContext): Promise<boolean> {
  const res = await fetch(`https://api.github.com/repos/${ctx.config.org}/${id}`, {
    headers: {
      Authorization: `Bearer ${ctx.env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": ctx.config.agentName,
    },
  });
  if (res.status === 200) return true;
  if (res.status === 404) return false;
  throw new Error(
    `GitHub returned ${res.status} while checking whether "${id}" is free. Not deploying — this would risk overwriting another ${ctx.config.noun}. Try again shortly.`,
  );
}

/** The `apps` row fields that decide who may change an app. */
export interface AppOwnerRow {
  /** Immutable `gh:<id>` of the owner; null until the owner's first sign-in binds it (#566). */
  owner_id: string | null;
  owner_login: string;
  display_name: string | null;
}

/** One store's rows only: PAS rows in the shared table have their own ids (#571). */
export async function readAppOwner(db: D1Database, id: string, store = "apps"): Promise<AppOwnerRow | null> {
  const row = await db
    .prepare(`SELECT owner_id, owner_login FROM apps WHERE id = ? AND (store IS NULL OR store = ?)`)
    .bind(id, store)
    .first<{ owner_id: string | null; owner_login: string }>();
  if (!row) return null;
  // apps.display_name isn't created by the backend's migrations, so on a
  // database built from them selecting it fails the whole query (found by the
  // runtime suite, #7). Read it separately and treat it as optional.
  const named = await db
    .prepare(`SELECT display_name FROM apps WHERE id = ?`)
    .bind(id)
    .first<{ display_name: string | null }>()
    .catch(() => null);
  return { owner_id: row.owner_id, owner_login: row.owner_login, display_name: named?.display_name ?? null };
}

interface Caller {
  id: string | null;
  login: string | null;
}

/**
 * Does the caller own this row? By the immutable account id (#566). A row not
 * yet bound to an id (attributed to a login whose owner had not signed in)
 * falls back to the login, compared case-insensitively as GitHub does.
 */
export function ownsApp(row: Pick<AppOwnerRow, "owner_id" | "owner_login">, caller: Caller): boolean {
  if (row.owner_id) return !!caller.id && row.owner_id === caller.id;
  return !!caller.login && row.owner_login.toLowerCase() === caller.login.toLowerCase();
}

/**
 * May this caller change an existing app (#12)? Its owner by `apps.owner_id`
 * (the same authority deploy claims against) or a platform admin. An app with
 * no row is unknown: we cannot prove whose it is, so only an admin gets in.
 */
export function editAccess(row: AppOwnerRow | null, caller: Caller, isAdmin: boolean): "ok" | "not_owner" | "unknown_app" {
  if (isAdmin) return "ok";
  if (!row) return "unknown_app";
  return ownsApp(row, caller) ? "ok" : "not_owner";
}

function callerOf(ctx: ExecContext): Caller {
  return { id: ctx.ownerId ?? null, login: ctx.ownerLogin };
}

/** Refuse push_update into an app the caller doesn't own, whatever the session is bound to. */
async function pushUpdateDenied(appId: string, ctx: ExecContext): Promise<string | null> {
  if (ctx.isAdmin) return null;
  if (!ctx.env.DB) return `Error: cannot verify ownership of "${appId}" right now, so push_update is refused.`;
  const access = editAccess(await readAppOwner(ctx.env.DB, appId, ctx.config.store), callerOf(ctx), false);
  if (access === "ok") return null;
  return `Error: you do not own the ${ctx.config.noun} "${appId}", so push_update is refused.`;
}

interface AppRow {
  owner_id: string | null;
  owner_login: string;
  store: string | null;
}

/** The `apps` row for an id in ANY store, or null if unclaimed / no DB binding. */
async function appRow(id: string, ctx: ExecContext): Promise<AppRow | null> {
  if (!ctx.env.DB) return null;
  return ctx.env.DB.prepare(`SELECT owner_id, owner_login, store FROM apps WHERE id = ?`).bind(id).first<AppRow>();
}

/** Another store (PAS) holds this id in the shared `apps` table (#571). */
function heldByOtherStore(row: AppRow, ctx: ExecContext): boolean {
  return !!row.store && row.store !== ctx.config.store;
}

/**
 * May this caller deploy into `id`?
 *
 * The `apps` row is the authority on ownership — not the GitHub repo, which is
 * only a side effect of a past deploy. A repo with no `apps` row is treated as
 * taken: we cannot prove it is ours, and pushing into it would overwrite a
 * stranger's app.
 */
async function isAvailableTo(id: string, ctx: ExecContext): Promise<boolean> {
  const row = await appRow(id, ctx);
  if (row) return !heldByOtherStore(row, ctx) && ownsApp(row, callerOf(ctx));
  // With no ownership store there is nothing to consult, so fall back to the
  // session's own id — a redeploy of what this session just built. Never do
  // this when D1 *is* available: an unclaimed id whose repo exists is someone
  // else's orphan, and session state is exactly the signal that mislead us
  // into deploying over a stranger's app (#29).
  if (!ctx.env.DB && ctx.appId === id) return true;
  return !(await repoExists(id, ctx));
}

/**
 * Resolve a collision-free id. Returns the requested id if available, else the
 * first free `-2`, `-3`, … variant. Checking up front and picking an available
 * id beats erroring back to the model, which just guesses another name and
 * collides again. Trims the base so the suffix stays within the 31-char limit.
 */
async function resolveAvailableId(baseId: string, ctx: ExecContext): Promise<string> {
  if (await isAvailableTo(baseId, ctx)) return baseId;
  for (let n = 2; n <= 50; n++) {
    const suffix = `-${n}`;
    const candidate = `${baseId.slice(0, FAS_APP_ID_MAX - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (await isAvailableTo(candidate, ctx)) return candidate;
  }
  throw new Error(`Could not find an available ${ctx.config.noun} ID based on "${baseId}". Try a different name.`);
}

type Claim = { ok: true; createdNow: boolean; ownedAlready: boolean } | { ok: false; error: string };

/**
 * Take ownership of `appId` *before* any code is pushed.
 *
 * `INSERT … DO NOTHING` is atomic, so two sessions racing the same id cannot
 * both win; reading the row back tells us which one did. The old code inserted
 * with `OR IGNORE` *after* a successful deploy, so the loser silently got no
 * ownership row and an app invisible in their console (#29).
 */
async function claimApp(appId: string, appName: string, tc: ToolCall, ctx: ExecContext): Promise<Claim> {
  if (!ctx.env.DB || !ctx.ownerLogin) return { ok: true, createdNow: false, ownedAlready: false };

  const prior = await appRow(appId, ctx);
  if (prior && heldByOtherStore(prior, ctx)) {
    return { ok: false, error: `"${appId}" is already taken by another store. Deploy under a different ID.` };
  }
  if (prior && !ownsApp(prior, callerOf(ctx))) {
    return { ok: false, error: `"${appId}" already belongs to another account. Deploy under a different ID.` };
  }

  await ctx.env.DB.prepare(
    `INSERT INTO apps (id, owner_login, owner_id, created_at, category, type, oneliner, display_name, store, repo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
  )
    .bind(
      appId,
      ctx.ownerLogin,
      ctx.ownerId ?? null,
      Date.now(),
      // The same values /v1/publish validates and records, so the first-claim
      // row is never a placeholder that the later publish cannot correct.
      normalizePublishCategory(String(tc.input.category || "Utilities")),
      appTypeOf(tc),
      (tc.input.description as string) || appName,
      appName,
      ctx.config.store,
      // The same derived URL /v1/publish records (#546). Without it the row sat
      // with a null repo until a publish happened to repair it (#554).
      `https://github.com/${ctx.config.org}/${appId}`,
    )
    .run();

  // An id attributed to this login before its owner had signed in has no
  // owner_id yet: the verified session binds it.
  if (prior && !prior.owner_id && ctx.ownerId) {
    await ctx.env.DB.prepare(`UPDATE apps SET owner_id = ? WHERE id = ? AND owner_id IS NULL`).bind(ctx.ownerId, appId).run();
  }

  // Read back: if a concurrent session won the insert, the row is theirs.
  const after = await appRow(appId, ctx);
  if (!after || heldByOtherStore(after, ctx) || !ownsApp(after, callerOf(ctx))) {
    return { ok: false, error: `"${appId}" was claimed by another account moments ago. Deploy under a different ID.` };
  }
  return { ok: true, createdNow: !prior, ownedAlready: !!prior };
}

/** Undo a claim made moments ago by this call, so a failed deploy leaves no phantom app. */
async function releaseApp(appId: string, ctx: ExecContext): Promise<void> {
  if (!ctx.env.DB || !ctx.ownerLogin) return;
  try {
    await ctx.env.DB.prepare(`DELETE FROM apps WHERE id = ? AND owner_login = ? COLLATE NOCASE AND store = ?`)
      .bind(appId, ctx.ownerLogin, ctx.config.store)
      .run();
  } catch {
    /* best-effort rollback */
  }
}

async function executeDeploy(tc: ToolCall, ctx: ExecContext): Promise<string> {
  const requestedId = tc.input.id as string;
  const appName = tc.input.name as string;

  // Always check for duplicates before choosing the id: if the requested id is
  // taken, deploy under the next available `-N` variant instead of failing.
  // This runs unconditionally — the old `if (!ctx.appId)` guard skipped it on
  // any turn where a previous attempt had already set the session's appId, so
  // a retry after a failed deploy went straight into the colliding id (#29).
  // Redeploys still keep their id: `isAvailableTo` recognises apps we own.
  let appId: string;
  try {
    appId = await resolveAvailableId(requestedId, ctx);
  } catch (e) {
    return `Error: ${e instanceof Error ? e.message : String(e)}`;
  }

  // Record ownership before pushing anything, so a lost race fails loudly here
  // rather than silently producing an app its builder can never see.
  let claim: Claim;
  try {
    claim = await claimApp(appId, appName, tc, ctx);
  } catch (e) {
    return `Error: could not record ownership of "${appId}": ${e instanceof Error ? e.message : String(e)}`;
  }
  if (!claim.ok) {
    await ctx.onDeployStatus({ phase: "error", error: claim.error });
    return `Deploy FAILED: ${claim.error}`;
  }

  // Replace placeholders: APPNAME -> display name (or the id in package.json),
  // APPID -> the lowercase app id everywhere (used by the SDK: initApp({ appId: "APPID" })).
  applyPlaceholders(ctx.files, appId, appName);
  if (ctx.baselineFiles) applyPlaceholders(ctx.baselineFiles, appId, appName);

  // Provision BEFORE the first push: /v1/publish creates the repo, the hosting
  // route and the registry entry in one admin call (the same path MCP and the
  // CLI use). The first push triggers the app's deploy workflow at once, and
  // the deploy API refuses an app with no route, so pushing first raced its own
  // deploy and left unrouted or unlisted apps when this step failed afterwards.
  // A failure stops here with nothing pushed; the claim is kept when the repo
  // exists, so running deploy again for the same id resumes where this stopped.
  const publishError = await publishStoreListing(appId, appName, tc, ctx);
  if (publishError) {
    if (claim.createdNow && !(await repoExists(appId, ctx).catch(() => true))) {
      await releaseApp(appId, ctx);
    }
    const error = `Provisioning ${appId} failed, so nothing was pushed: ${publishError}`;
    await ctx.onDeployStatus({ phase: "error", error });
    return `Deploy FAILED: ${error}. Run deploy again to retry.`;
  }

  await ctx.onAppDeployed(appId, appName);

  // Track the LAST status, not just "live": a failed CI build is reported
  // through onStatus({phase:"error"}) while deployApp returns normally (#11).
  let finalStatus: DeployStatus | null = null;
  let codePushed = false;
  let thrown: string | null = null;
  await deployApp(
    {
      id: appId,
      name: appName,
      category: tc.input.category as string,
      icon: tc.input.icon as string,
      iconBg: tc.input.iconBg as string,
      description: tc.input.description as string,
    },
    ctx.files,
    ctx.env,
    ctx.config,
    async (status) => {
      await ctx.onDeployStatus(status);
      finalStatus = status;
      if (status.phase === "building") codePushed = true;
    },
    // /v1/publish just created (or confirmed) this repo for its owner.
    true,
    ctx.baselineFiles,
  ).catch((err) => {
    thrown = String(err);
  });

  const last = finalStatus as DeployStatus | null;
  // Failed before the code reached GitHub (repo creation, scaffold, push): the
  // app was never provisioned, so stop here.
  const provisioningError = thrown ?? (!codePushed && last?.phase === "error" ? last.error : null);
  if (provisioningError) {
    // Release a claim we took moments ago only if nothing was provisioned under
    // it — otherwise keep it, so the retry can reuse the repo it already made
    // and no one else can take the id out from under a half-built app.
    if (claim.createdNow && !(await repoExists(appId, ctx).catch(() => true))) {
      await releaseApp(appId, ctx);
    }
    if (thrown) await ctx.onDeployStatus({ phase: "error", error: thrown });
    return `Deploy FAILED: ${provisioningError}`;
  }
  advanceBaseline(ctx);
  const head = await fetchRepoHead(`${ctx.config.org}/${appId}`, ctx.config.agentName, ctx.env.GITHUB_TOKEN);
  if (head) ctx.onRepoHead?.(head);

  const renamed = appId !== requestedId ? ` (ID "${requestedId}" was taken — deployed as "${appId}")` : "";
  return deployOutcomeMessage(last, renamed);
}

/** The deploy tool's result for an app whose code was pushed, by CI outcome (#11). */
function deployOutcomeMessage(last: DeployStatus | null, renamed: string): string {
  const listing = " Store listing registered; it appears after the first successful deploy.";
  if (last?.phase === "error") return `Deploy FAILED${renamed}: the code was pushed but the build broke.\n${last.error}\n${FIX_HINT}`;
  if (last?.phase === "live") return `Deploy succeeded${renamed}. Live: ${last.appUrl}.${listing}`;
  return `Deploy pushed${renamed}. ${STILL_BUILDING}${listing}`;
}

/** "connected" only when the model said so; everything else is a standalone app. */
function appTypeOf(tc: ToolCall): "standalone" | "connected" {
  return tc.input.type === "connected" ? "connected" : "standalone";
}

/**
 * Create the repo, hosting route and registry entry through /v1/publish. Returns
 * the failure reason, or null when every step succeeded. `apps.repo` is derived
 * by the server (#546), so none is sent.
 */
async function publishStoreListing(appId: string, appName: string, tc: ToolCall, ctx: ExecContext): Promise<string | null> {
  if (!ctx.env.PLATFORM || !ctx.authHeader) return "platform publish binding unavailable";
  try {
    const description = String(tc.input.description || appName);
    const res = await ctx.env.PLATFORM.fetch("https://backend/v1/publish", {
      method: "POST",
      headers: {
        Authorization: ctx.authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: appId,
        displayName: appName,
        store: "apps",
        category: normalizePublishCategory(String(tc.input.category || "Utilities")),
        type: appTypeOf(tc),
        oneliner: description,
        description,
        demo: null,
      }),
    });
    if (res.ok) return null;
    return describePublishFailure(res.status, await res.text().catch(() => ""));
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** A readable reason from a failed /v1/publish response (failed steps, an error, or the raw body). */
function describePublishFailure(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: string; hint?: string; failedSteps?: { name?: string; detail?: string }[] };
    if (parsed.failedSteps?.length) {
      return parsed.failedSteps.map((step) => `${step.name ?? "step"}: ${step.detail ?? "failed"}`).join("; ");
    }
    if (parsed.error) return `${status} ${parsed.error}${parsed.hint ? ` (${parsed.hint})` : ""}`;
  } catch {
    // not JSON
  }
  return `${status} ${body.slice(0, 300)}`;
}

function normalizePublishCategory(category: string): string {
  const normalized = category.trim().toLowerCase();
  const map: Record<string, string> = {
    utilities: "Utilities",
    productivity: "Productivity",
    learning: "Learning",
    lifestyle: "Lifestyle",
    finance: "Finance",
    health: "Health & Fitness",
    "health & fitness": "Health & Fitness",
    creative: "Creative",
    social: "Social",
    discovery: "Discovery",
    strategy: "Strategy",
    "brain training": "Brain Training",
  };
  return map[normalized] || "Other (specify in description)";
}

/**
 * Once a push has landed, the repo holds exactly the session's files, so they
 * become the baseline (#38). Without this the baseline stayed at the import or
 * template: every later push resent everything pushed before, and a pushed
 * file the agent later deleted was never deleted from the repo (it wasn't in
 * the baseline, so the delta had no deletion for it).
 */
function advanceBaseline(ctx: ExecContext): void {
  if (!ctx.baselineFiles) return;
  ctx.baselineFiles.clear();
  for (const [path, content] of ctx.files) ctx.baselineFiles.set(path, content);
}

/** Replace APPNAME (display name; id in package.json) + APPID (the slug, everywhere). */
export function applyPlaceholders(files: Map<string, string>, appId: string, appName: string): void {
  const resolved = substituteAppName(Object.fromEntries(files), appId, appName);
  for (const [path, content] of Object.entries(resolved)) files.set(path, content);
}

/** Repair SDK identity after edits without reinterpreting already-rendered app labels. */
export function repairAppIdPlaceholders(files: Map<string, string>, appId: string): void {
  for (const [path, content] of files) {
    if (!content.includes("APPID")) continue;
    // Repair only the SDK identity value. Display labels may legitimately contain
    // the same literal token and must remain untouched on subsequent pushes.
    files.set(
      path,
      content.replace(/(\bappId\s*:\s*)(["'])APPID\2/g, (_match, prefix: string, quote: string) => `${prefix}${quote}${appId}${quote}`),
    );
  }
}

async function executePushUpdate(tc: ToolCall, ctx: ExecContext, id: string): Promise<string> {
  // Post-deploy edits may reintroduce the APPID placeholder (e.g. the SDK
  // initApp call). Resolve it against the deployed id before pushing.
  if (ctx.appId) repairAppIdPlaceholders(ctx.files, ctx.appId);
  if (ctx.appId && ctx.baselineFiles) repairAppIdPlaceholders(ctx.baselineFiles, ctx.appId);
  // The baseline is the repo as of `ctx.repoHead`. A delta against it replaces
  // whatever was pushed since, so any other head is refused untouched (#1048).
  const head = await fetchRepoHead(`${ctx.config.org}/${id}`, ctx.config.agentName, ctx.env.GITHUB_TOKEN);
  if (!ctx.repoHead || head !== ctx.repoHead) {
    return `${REPO_MOVED_PREFIX} (or its state could not be read), so the draft was not pushed over it. The draft is synced from the repo first.`;
  }
  await ctx.onDeployStatus({ phase: "pushing", progress: "Pushing update..." });
  const result = await pushUpdate(
    id,
    ctx.files,
    ctx.baselineFiles ?? new Map(),
    (tc.input.message as string) || "Update",
    ctx.env,
    ctx.config,
    ctx.repoHead,
  );
  if (!result.ok) {
    // The repo moved between the check and the push: nothing was pushed, and nothing is wrong with the build.
    if (result.message.includes(REPO_MOVED_PREFIX)) return result.message;
    await ctx.onDeployStatus({ phase: "error", error: result.message });
    return result.message;
  }
  advanceBaseline(ctx);
  if (result.commitSha) ctx.onRepoHead?.(result.commitSha);
  if (result.skipped) {
    // Nothing was pushed, so this is whatever the last build left: not "live"
    // on top of a failed run (#592).
    const last = await readDeployRun(id, ctx.env, ctx.config);
    if (last?.phase === "error") {
      await ctx.onDeployStatus(last);
      return `${result.message} The last build FAILED:\n${last.error}\n${FIX_HINT}`;
    }
    await ctx.onDeployStatus({ phase: "live", appUrl: `https://${id}.${ctx.config.domain}` });
    return result.message;
  }
  const final = await waitForGitHubDeploy(id, ctx.env, ctx.config, ctx.onDeployStatus, result.commitSha);
  if (final?.phase === "live") return `${result.message} Update deployed and LIVE at ${final.appUrl}.`;
  if (final?.phase === "error") return `Update pushed but the build FAILED:\n${final.error}\n${FIX_HINT}`;
  return `${result.message} ${STILL_BUILDING}`;
}

/**
 * Report the latest deploy run, and move the session to its terminal state when
 * it finished after the deploy/push_update stopped waiting, so the UI does not
 * stay on "building" (#11). Only a change is reported, so polling a failed
 * build does not log the same failure again.
 */
async function executeCheckDeployStatus(appId: string, ctx: ExecContext): Promise<string> {
  const status = await readDeployRun(appId, ctx.env, ctx.config);
  if (!status) return checkDeployStatus(appId, ctx.env, ctx.config);
  const current = ctx.deployStatus;
  const errorOf = (st: DeployStatus | null | undefined) => (st?.phase === "error" ? st.error : null);
  const changed = current?.phase !== status.phase || errorOf(current) !== errorOf(status);
  if (changed) await ctx.onDeployStatus(status);
  if (status.phase === "live") return `Latest deploy: live at ${status.appUrl}`;
  return `Latest deploy FAILED:\n${status.error}\n${FIX_HINT}`;
}

async function executeFetchUrl(tc: ToolCall, config: StoreConfig): Promise<string> {
  const url = tc.input.url as string;
  const method = String(tc.input.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return "Error: fetch_url only supports GET and HEAD.";
  // Parsed and DNS-resolved, not pattern-matched (#474). Redirects are never
  // followed (fetchUrl uses redirect: manual), so there is no second hop to check.
  if (
    /admin\.(freeappstore|freegamestore)|publish\.(freeappstore|freegamestore)|agent\.(freeappstore|freegamestore)|api\.(freeappstore|freegamestore)\.online\/v1\/(publish|apps|auth\/(exchange|me))/i.test(
      url,
    )
  ) {
    return "Error: cannot fetch internal platform URLs.";
  }
  const denied = await fetchUrlDenied(url);
  if (denied) return denied;
  return fetchUrl(url, method, config.agentName);
}

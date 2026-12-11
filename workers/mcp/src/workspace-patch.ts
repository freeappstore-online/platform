import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isSessionId } from "./lib.js";
import { audit, hasScope, jsonText, parseScopes, requirePermission, type SafetyContext, type TextResult, text } from "./safety.js";

export interface WorkspacePatchContext {
  apiBase: string;
  apiService?: Fetcher;
  agentBase: string;
  agentService?: Fetcher;
  userId?: string;
  token?: string;
  safety: SafetyContext;
}
export interface AgentFilesPatch {
  session_id: string;
  revision: string;
  files: Record<string, string | null>;
}
const error = (message: string): TextResult => ({ ...text(message), isError: true });
const DEVELOPMENT_SCOPES = ["read", "runtime", "write"] as const;
const ACCESS_GUIDE = "https://freeappstore.online/connect-ai#development";
const DEVELOPMENT_POLICY = { securitySchemes: [{ type: "oauth2", scopes: [...DEVELOPMENT_SCOPES] }] };
const readOnly = (context: WorkspacePatchContext) => context.safety.readOnly || context.safety.env.MCP_READ_ONLY === "1";

/** Ask for fresh consent, never broaden the token or dispatch source/model work. */
async function developmentGate(context: WorkspacePatchContext, tool: string): Promise<TextResult | null> {
  if (readOnly(context)) return requirePermission(context.safety, "runtime", tool);
  const missing = DEVELOPMENT_SCOPES.find((scope) => !hasScope(context.safety, scope));
  if (!missing && context.token && context.userId) return null;
  if (missing) await requirePermission(context.safety, missing, tool);
  const scopes = [...new Set([...parseScopes(context.safety.scopes), ...DEVELOPMENT_SCOPES])];
  return {
    ...error(
      "Approve FreeAppStore app development access to read, build and change the source of apps you own. " +
        "These scopes also allow later requested publishing and VibeCode builds using your key vault. " +
        "No source was read or changed, model run or deployment started by this request. " +
        `If no consent prompt appears, refresh the connector's tools and request app development access again. Setup: ${ACCESS_GUIDE}`,
    ),
    _meta: {
      "mcp/www_authenticate": [
        `Bearer resource_metadata="https://mcp.freeappstore.online/.well-known/oauth-protected-resource/mcp", error="insufficient_scope", error_description="Approve app development access", scope="${scopes.join(" ")}"`,
      ],
    },
  };
}

/** Consent/diagnostic only. Success authorizes no automatic follow-up operation. */
export async function requestAppDevelopmentAccess(context: WorkspacePatchContext): Promise<TextResult> {
  const denied = await developmentGate(context, "request_app_development_access");
  return (
    denied ??
    jsonText({
      signed_in: true,
      read_only: false,
      granted_scopes: parseScopes(context.safety.scopes),
      required_scopes: [...DEVELOPMENT_SCOPES],
      can_develop_apps: true,
      help: "Development access is approved. No source read, source change, model run or deployment was performed. Inspect the owned workspace and its current revision before any reviewed source patch.",
    })
  );
}

function patchSummary(value: unknown, files: AgentFilesPatch["files"]): { changedPaths: string[]; revision: string } | null {
  if (!value || typeof value !== "object") return null;
  const result = value as { changedPaths?: unknown; revision?: unknown };
  if (
    typeof result.revision !== "string" ||
    !/^[a-f0-9]{64}$/.test(result.revision) ||
    !Array.isArray(result.changedPaths) ||
    result.changedPaths.length > Object.keys(files).length ||
    result.changedPaths.some((path) => typeof path !== "string" || !Object.hasOwn(files, path))
  )
    return null;
  return { changedPaths: result.changedPaths, revision: result.revision };
}

/** Deterministic source write: no model, reset/import, repository push or deployment. */
export async function patchAgentFiles(context: WorkspacePatchContext, input: AgentFilesPatch): Promise<TextResult> {
  const denied = await developmentGate(context, "agent_patch_files");
  if (denied) return denied;
  const entries = input.files && typeof input.files === "object" && !Array.isArray(input.files) ? Object.entries(input.files) : [];
  if (
    !isSessionId(input.session_id) ||
    !/^[a-f0-9]{64}$/.test(input.revision) ||
    !entries.length ||
    entries.length > 50 ||
    entries.some(([, content]) => content !== null && typeof content !== "string")
  )
    return error("Provide a valid saved session id, revision and 1–50 source files.");
  const body = JSON.stringify({ expectedRevision: input.revision, files: input.files });
  if (new TextEncoder().encode(body).length > 512 * 1024)
    return error("Source patch is too large. Split the reviewed changes into smaller patches.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  let dispatched = false;
  try {
    const headers = { Authorization: `Bearer ${context.token}`, "Content-Type": "application/json" };
    const init: RequestInit = { method: "GET", headers, redirect: "manual", signal: controller.signal };
    // A write always requires an existing, authoritatively indexed session,
    // including namespaced MCP ids. Never create/bind a DO through a read.
    const ownerUrl = `${context.apiBase}/v1/agent/sessions/${encodeURIComponent(input.session_id)}`;
    const owner = context.apiService ? await context.apiService.fetch(ownerUrl, init) : await fetch(ownerUrl, init);
    if (!owner.ok) {
      await owner.body?.cancel();
      return error("Could not verify ownership of this saved workspace. No patch was sent.");
    }
    const record = (await owner.json()) as { session?: { id?: unknown } | null };
    if (record?.session?.id !== input.session_id)
      return error("No saved workspace is available to this account for that id. No patch was sent.");
    const url = `${context.agentBase}/session/${encodeURIComponent(input.session_id)}/workspace/files`;
    dispatched = true;
    const response = context.agentService
      ? await context.agentService.fetch(url, { ...init, method: "POST", body })
      : await fetch(url, { ...init, method: "POST", body });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 409)
        return error(
          "Patch rejected: the workspace changed or a build turn is pending. Read its current diagnostics/revision before retrying.",
        );
      if (response.status === 400 || response.status === 413)
        return error(
          "Patch rejected: use bounded source text and safe app source paths; credentials and deployment infrastructure cannot be patched.",
        );
      if ([401, 403, 404].includes(response.status))
        return error("The agent refused access to this saved workspace. No patch was confirmed.");
      return error("The source patch could not be confirmed. Read the workspace revision before retrying.");
    }
    const summary = patchSummary(await response.json(), input.files);
    if (!summary) throw new Error("invalid_response");
    await audit(context.safety, { tool: "agent_patch_files", action: "success", result: summary });
    return jsonText(summary);
  } catch {
    return error(
      dispatched
        ? "The source patch outcome is unknown. Read the workspace revision before retrying; no generation or deployment was started."
        : "Could not verify workspace ownership. No patch was sent.",
    );
  } finally {
    clearTimeout(timer);
  }
}

export function registerWorkspacePatchTool(server: McpServer, context: () => WorkspacePatchContext): void {
  if (!readOnly(context()))
    server.registerTool(
      "request_app_development_access",
      {
        title: "Request app development access",
        description:
          "Request explicit OAuth consent for read, runtime and write access to apps you own. These scopes allow source reads/changes, publishing and later requested VibeCode builds using your key vault. This tool only requests consent or reports the effective grant: it does not read source, edit a workspace, run a model or publish. It grants no device-data or destructive permission.",
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        _meta: DEVELOPMENT_POLICY,
        inputSchema: {},
      },
      async () => requestAppDevelopmentAccess(context()),
    );
  server.registerTool(
    "agent_patch_files",
    {
      title: "Patch a saved builder workspace",
      description:
        "Apply reviewed source edits to an existing idle workspace without AI generation or deployment. Read agent_diagnostics for its current revision first. Requires read, runtime and write scopes plus session ownership. Missing development scopes request fresh OAuth consent before dispatch; request_app_development_access can request consent without a source patch. Rejects stale revisions, pending turns, hidden/credential/deployment paths and oversized patches. Returns changed paths and new revision only.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      _meta: DEVELOPMENT_POLICY,
      inputSchema: {
        session_id: z.string().describe("Owned saved session id from the Console URL or agent_build"),
        revision: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .describe("Current workspace revision from agent_diagnostics"),
        files: z
          .record(z.string(), z.union([z.string(), z.null()]))
          .describe("Source path to full replacement text; null deletes that source file (at most 50 paths)"),
      },
    },
    (input) => patchAgentFiles(context(), input),
  );
}

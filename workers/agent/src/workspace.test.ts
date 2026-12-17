import { describe, expect, it } from "vitest";
import { MAX_TYPE_ERRORS, parsePreviewDiagnostics, previewFiles, workspaceRevision } from "./workspace";

describe("browser workspace source and diagnostics", () => {
  it("preserves real application source without sending credentials or build configuration", () => {
    const files = previewFiles({
      "web/src/App.tsx": "import { Shell } from '@freeappstore/sdk/ui';",
      "web/package.json": "{}",
      "web/public/icon.svg": "<svg/>",
      "fas.json": "{}",
      ".env": "SECRET=hidden",
      "web/.env.local": "SECRET=hidden",
      ".npmrc": "token=hidden",
      ".github/workflows/deploy.yml": "deploy",
      "web/key.pem": "private",
      "web/node_modules/package/index.js": "installed",
      "../outside": "bad",
      "web\\.env": "bad",
    });
    expect(Object.keys(files)).toEqual(["fas.json", "web/package.json", "web/public/icon.svg", "web/src/App.tsx"]);
  });

  it("gives identical snapshots the same revision and detects edits and deletions", async () => {
    const revision = await workspaceRevision({ b: "two", a: "one" });
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    expect(await workspaceRevision({ a: "one", b: "two" })).toBe(revision);
    expect(await workspaceRevision({ a: "one", b: "changed" })).not.toBe(revision);
    expect(await workspaceRevision({ a: "one" })).not.toBe(revision);
  });

  it("bounds client output, deduplicates and redacts common credential strings", () => {
    const revision = "a".repeat(64);
    expect(
      parsePreviewDiagnostics({ revision, errors: ["  Missing export  ", "Missing export", "Bearer private-token sk-abcdefghijklmn"] }),
    ).toEqual({
      revision,
      errors: ["Missing export", "Bearer [redacted] [redacted]"],
    });
    expect(parsePreviewDiagnostics({ revision, errors: [] })).toEqual({ revision, errors: [] });
    // Type errors (#1019): absent means not checked, empty means checked and clean.
    expect(parsePreviewDiagnostics({ revision, errors: [], typeErrors: [] })).toEqual({ revision, errors: [], typeErrors: [] });
    expect(
      parsePreviewDiagnostics({ revision, errors: [], typeErrors: ["a(1,2) TS1: x", "a(1,2) TS1: x", "Bearer private-token"] }),
    ).toEqual({
      revision,
      errors: [],
      typeErrors: ["a(1,2) TS1: x", "Bearer [redacted]"],
    });
    expect(parsePreviewDiagnostics({ revision, errors: [], typeErrors: Array(MAX_TYPE_ERRORS + 1).fill("x") })).toBeNull();
    expect(parsePreviewDiagnostics({ revision, errors: [], typeErrors: ["x".repeat(401)] })).toBeNull();
    expect(parsePreviewDiagnostics({ revision, errors: [], typeErrors: "bad" })).toBeNull();
    for (const value of [
      null,
      {},
      { revision, errors: [3] },
      { revision, errors: ["x".repeat(2001)] },
      { revision, errors: Array(6).fill("x") },
      { revision: "old", errors: [] },
    ]) {
      expect(parsePreviewDiagnostics(value)).toBeNull();
    }
  });
});

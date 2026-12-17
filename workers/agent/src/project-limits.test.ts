import { describe, expect, it } from "vitest";
import { getConfig } from "./config";
import { PROJECT_MAX_BYTES, PROJECT_MAX_FILE_BYTES, PROJECT_MAX_FILES, projectLimitError } from "./project-limits";
import { executeTool } from "./tools";

const config = getConfig("apps");
const write = (files: Map<string, string>, path: string, content: string) =>
  executeTool({ id: "1", name: "write_file", input: { path, content } }, files, config);

describe("project limits (#1032)", () => {
  it("allows writes inside every limit, including replacing a file", () => {
    const files = new Map([["web/src/a.ts", "x".repeat(PROJECT_MAX_FILE_BYTES)]]);
    expect(projectLimitError(files, "web/src/a.ts", "y".repeat(PROJECT_MAX_FILE_BYTES))).toBeNull();
    expect(projectLimitError(files, "web/src/b.ts", "small")).toBeNull();
  });

  it("refuses a single file over the per-file ceiling, naming it", () => {
    expect(projectLimitError(new Map(), "web/src/a.ts", "x".repeat(PROJECT_MAX_FILE_BYTES + 1))).toMatch(
      /^web\/src\/a\.ts is 513 KB; a single file can be at most 512 KB/,
    );
  });

  it("refuses a new file past the file-count cap but still lets existing files change", () => {
    const files = new Map(Array.from({ length: PROJECT_MAX_FILES }, (_, i) => [`web/src/f${i}.ts`, "x"] as const));
    expect(projectLimitError(files, "web/src/extra.ts", "x")).toMatch(/at most 200 are allowed/);
    expect(projectLimitError(files, "web/src/f0.ts", "changed")).toBeNull();
  });

  it("refuses a write that takes the project past the total size cap", () => {
    const chunk = "x".repeat(PROJECT_MAX_FILE_BYTES);
    const files = new Map(
      Array.from({ length: PROJECT_MAX_BYTES / PROJECT_MAX_FILE_BYTES }, (_, i) => [`web/src/f${i}.ts`, chunk] as const),
    );
    expect(projectLimitError(files, "web/src/more.ts", "x")).toMatch(/would make the project .* at most 5120 KB/);
    // Shrinking a file is fine even when the project is full.
    expect(projectLimitError(files, "web/src/f0.ts", "x")).toBeNull();
  });

  it("counts UTF-8 bytes, not characters", () => {
    const files = new Map<string, string>();
    expect(projectLimitError(files, "a.txt", "é".repeat(PROJECT_MAX_FILE_BYTES / 2 + 1))).not.toBeNull();
  });

  it("write_file and edit_file return the reason as a tool error and change nothing", async () => {
    const chunk = "x".repeat(PROJECT_MAX_FILE_BYTES / 4);
    const files = new Map(
      Array.from({ length: PROJECT_MAX_BYTES / (PROJECT_MAX_FILE_BYTES / 4) }, (_, i) => [`web/src/f${i}.ts`, chunk] as const),
    );
    files.set("web/src/f0.ts", `MARK${chunk}`);
    const result = await write(files, "web/src/more.ts", "x");
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/^Error: Writing web\/src\/more\.ts would make the project/);
    expect(files.has("web/src/more.ts")).toBe(false);
    const edit = await executeTool(
      { id: "2", name: "edit_file", input: { path: "web/src/f0.ts", edits: [{ old_text: "MARK", new_text: "MARKMARKMARK" }] } },
      files,
      config,
    );
    expect(edit.isError).toBe(true);
    expect(edit.content).toMatch(/at most 5120 KB.*No changes were made/);
    expect(files.get("web/src/f0.ts")).toBe(`MARK${chunk}`);
  });
});

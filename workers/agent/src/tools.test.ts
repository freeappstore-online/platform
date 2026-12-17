import { describe, expect, it } from "vitest";
import { getConfig } from "./config";
import { getTemplateFiles } from "./template";
import { executeTool, getToolDefinitions, INFRA_TOOLS } from "./tools";

const appsConfig = getConfig("apps");

describe("getToolDefinitions", () => {
  const appsTools = getToolDefinitions(appsConfig);

  it("apps tools include list_deployed_apps", () => {
    const names = appsTools.map((t) => t.name);
    expect(names).toContain("list_deployed_apps");
    expect(names).not.toContain("list_deployed_games");
  });

  it("apps deploy tool mentions app categories", () => {
    const deploy = appsTools.find((t) => t.name === "deploy")!;
    expect(deploy.parameters.properties.category.description).toContain("utilities");
    expect(deploy.parameters.properties.category.description).toContain("productivity");
  });

  it("apps tool descriptions say 'app'", () => {
    const deploy = appsTools.find((t) => t.name === "deploy")!;
    expect(deploy.description).toContain("app");
  });

  it("apps compliance check references FreeAppStore", () => {
    const check = appsTools.find((t) => t.name === "run_compliance_check")!;
    expect(check.description).toContain("FreeAppStore");
  });
});

describe("INFRA_TOOLS", () => {
  it("includes list_deployed_apps", () => {
    expect(INFRA_TOOLS.has("list_deployed_apps")).toBe(true);
  });

  it("includes core infra tools", () => {
    expect(INFRA_TOOLS.has("deploy")).toBe(true);
    expect(INFRA_TOOLS.has("push_update")).toBe(true);
    expect(INFRA_TOOLS.has("check_deploy_status")).toBe(true);
    expect(INFRA_TOOLS.has("fetch_url")).toBe(true);
    expect(INFRA_TOOLS.has("get_build_logs")).toBe(true);
    expect(INFRA_TOOLS.has("get_ci_results")).toBe(true);
    expect(INFRA_TOOLS.has("get_audit_results")).toBe(true);
  });

  it("does not include file tools", () => {
    expect(INFRA_TOOLS.has("write_file")).toBe(false);
    expect(INFRA_TOOLS.has("read_file")).toBe(false);
    expect(INFRA_TOOLS.has("search_files")).toBe(false);
  });
});

describe("executeTool — file tools", () => {
  it("write_file and read_file round-trip", async () => {
    const files = new Map<string, string>();
    const write = await executeTool({ id: "1", name: "write_file", input: { path: "test.txt", content: "hello" } }, files, appsConfig);
    expect(write.content).toContain("Wrote test.txt");
    const read = await executeTool({ id: "2", name: "read_file", input: { path: "test.txt" } }, files, appsConfig);
    expect(read.content).toBe("     1\thello");
  });

  describe("read_file paging", () => {
    const big = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const read = (input: Record<string, unknown>, content = big) =>
      executeTool({ id: "r", name: "read_file", input: { path: "a.ts", ...input } }, new Map([["a.ts", content]]), appsConfig);

    it("returns the first 2000 lines and says how to continue", async () => {
      const r = await read({});
      const lines = r.content.split("\n");
      expect(lines[0]).toBe("     1\tline 1");
      expect(lines[1999]).toBe("  2000\tline 2000");
      expect(lines[2000]).toBe("[lines 1-2000 of 2500; continue with offset 2001]");
      expect(lines).toHaveLength(2001);
    });

    it("reads a range with offset and limit and ends cleanly on the last page", async () => {
      expect((await read({ offset: 10, limit: 2 })).content).toBe(
        "    10\tline 10\n    11\tline 11\n[lines 10-11 of 2500; continue with offset 12]",
      );
      const tail = (await read({ offset: 2499 })).content;
      expect(tail).toBe("  2499\tline 2499\n  2500\tline 2500");
    });

    it("bounds a page by characters too", async () => {
      const wide = Array.from({ length: 1000 }, () => "x".repeat(200)).join("\n");
      const r = await read({}, wide);
      expect(r.content.length).toBeLessThan(81_000);
      expect(r.content).toMatch(/\[lines 1-\d+ of 1000; continue with offset \d+\]$/);
    });

    it("errors on a bad range and handles empty files", async () => {
      expect((await read({ offset: 3000 })).isError).toBe(true);
      expect((await read({ offset: 0 })).isError).toBe(true);
      expect((await read({ limit: "2" })).isError).toBe(true);
      expect((await read({}, "")).content).toContain("empty file");
    });
  });

  describe("edit_file", () => {
    const run = (files: Map<string, string>, input: Record<string, unknown>) =>
      executeTool({ id: "e", name: "edit_file", input }, files, appsConfig);

    it("replaces text, applying several edits in order", async () => {
      const files = new Map([["web/src/a.ts", "const a = 1;\nconst b = 2;\n"]]);
      const r = await run(files, {
        path: "web/src/a.ts",
        edits: [
          { old_text: "a = 1", new_text: "a = 10" },
          { old_text: "a = 10;\nconst b", new_text: "a = 10;\nconst c" },
        ],
      });
      expect(r.isError).toBeUndefined();
      expect(r.content).toContain("Edited web/src/a.ts (2 edits");
      expect(files.get("web/src/a.ts")).toBe("const a = 10;\nconst c = 2;\n");
    });

    it("treats $ in new_text literally", async () => {
      const files = new Map([["web/src/a.ts", "x"]]);
      await run(files, { path: "web/src/a.ts", edits: [{ old_text: "x", new_text: "$& $1" }] });
      expect(files.get("web/src/a.ts")).toBe("$& $1");
    });

    it("is all-or-nothing: not found, ambiguous, malformed", async () => {
      const files = new Map([["web/src/a.ts", "foo foo bar"]]);
      const missing = await run(files, {
        path: "web/src/a.ts",
        edits: [
          { old_text: "bar", new_text: "baz" },
          { old_text: "nope", new_text: "x" },
        ],
      });
      expect(missing.isError).toBe(true);
      expect(missing.content).toContain("edit 2");
      expect(missing.content).toContain("not found");
      const ambiguous = await run(files, { path: "web/src/a.ts", edits: [{ old_text: "foo", new_text: "x" }] });
      expect(ambiguous.isError).toBe(true);
      expect(ambiguous.content).toContain("occurs 2 times");
      for (const edits of [[], "x", [{ old_text: "", new_text: "x" }], [{ old_text: "foo" }]]) {
        expect((await run(files, { path: "web/src/a.ts", edits })).isError).toBe(true);
      }
      expect(files.get("web/src/a.ts")).toBe("foo foo bar");
    });

    it("later edits see earlier ones; an edit can make a later one ambiguous", async () => {
      const files = new Map([["web/src/a.ts", "foo bar"]]);
      const r = await run(files, {
        path: "web/src/a.ts",
        edits: [
          { old_text: "bar", new_text: "foo" },
          { old_text: "foo", new_text: "z" },
        ],
      });
      expect(r.isError).toBe(true);
      expect(files.get("web/src/a.ts")).toBe("foo bar");
    });

    it("rejects locked files, bad paths and missing files", async () => {
      const files = new Map([["package.json", "{}"]]);
      const edits = [{ old_text: "{}", new_text: "{ }" }];
      expect((await run(files, { path: "package.json", edits })).content).toContain("locked");
      expect((await run(files, { path: "../x", edits })).isError).toBe(true);
      expect((await run(files, { path: "web/src/none.ts", edits })).content).toContain("file not found");
      expect(files.get("package.json")).toBe("{}");
    });

    it("refuses a result over 200 KB", async () => {
      const files = new Map([["web/src/a.ts", "a"]]);
      const r = await run(files, { path: "web/src/a.ts", edits: [{ old_text: "a", new_text: "b".repeat(201 * 1024) }] });
      expect(r.isError).toBe(true);
      expect(r.content).toContain("Split it");
      expect(files.get("web/src/a.ts")).toBe("a");
    });
  });

  it("write_file refuses a file over 200 KB", async () => {
    const files = new Map<string, string>();
    const r = await executeTool(
      { id: "1", name: "write_file", input: { path: "web/src/big.ts", content: "x".repeat(201 * 1024) } },
      files,
      appsConfig,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain("200 KB");
    expect(files.size).toBe(0);
    const ok = await executeTool(
      { id: "2", name: "write_file", input: { path: "web/src/ok.ts", content: "x".repeat(200 * 1024) } },
      files,
      appsConfig,
    );
    expect(ok.isError).toBeUndefined();
  });

  it("rejects disguised locked paths and malformed arguments as tool errors (#598)", async () => {
    const files = new Map<string, string>([["package.json", "{}"]]);
    for (const path of [
      "./package.json",
      "web//package.json",
      "web/./vite.config.ts",
      "./.github/workflows/x.yml",
      "a/../package.json",
      "/etc/x",
    ]) {
      const write = await executeTool({ id: "1", name: "write_file", input: { path, content: "x" } }, files, appsConfig);
      expect(write.isError, path).toBe(true);
    }
    expect((await executeTool({ id: "2", name: "delete_file", input: { path: "./package.json" } }, files, appsConfig)).isError).toBe(true);
    expect((await executeTool({ id: "3", name: "write_file", input: { path: "web/src/a.ts" } }, files, appsConfig)).isError).toBe(true);
    expect((await executeTool({ id: "4", name: "write_file", input: { path: 7, content: "x" } }, files, appsConfig)).isError).toBe(true);
    expect([...files.keys()]).toEqual(["package.json"]);
  });

  it("read_file errors on missing file", async () => {
    const files = new Map<string, string>();
    const result = await executeTool({ id: "1", name: "read_file", input: { path: "nope.txt" } }, files, appsConfig);
    expect(result.isError).toBe(true);
  });

  it("delete_file removes file", async () => {
    const files = new Map([["a.txt", "content"]]);
    await executeTool({ id: "1", name: "delete_file", input: { path: "a.txt" } }, files, appsConfig);
    expect(files.has("a.txt")).toBe(false);
  });

  it("list_files returns sorted paths", async () => {
    const files = new Map([
      ["b.txt", ""],
      ["a.txt", ""],
    ]);
    const result = await executeTool({ id: "1", name: "list_files", input: {} }, files, appsConfig);
    expect(result.content).toBe("a.txt\nb.txt");
  });

  it("search_files finds matches", async () => {
    const files = new Map([["a.txt", "hello world\nfoo bar"]]);
    const result = await executeTool({ id: "1", name: "search_files", input: { pattern: "foo" } }, files, appsConfig);
    expect(result.content).toContain("a.txt:2:");
  });
});

describe("executeTool — register_api", () => {
  const reg = async (input: Record<string, unknown>, files = new Map<string, string>()) => ({
    files,
    result: await executeTool({ id: "1", name: "register_api", input }, files, appsConfig),
  });

  it("writes fas.json with a https:// URL-prefix pattern (not a glob)", async () => {
    const { files, result } = await reg({
      host: "api.openweathermap.org",
      secretName: "OPENWEATHER_KEY",
      injectKind: "query",
      injectName: "appid",
    });
    expect(result.isError).toBeFalsy();
    const manifest = JSON.parse(files.get("fas.json")!);
    expect(manifest.apis).toHaveLength(1);
    const api = manifest.apis[0];
    expect(api.pattern).toBe("https://api.openweathermap.org/");
    expect(api.pattern).not.toContain("*");
    expect(api).toMatchObject({ host: "api.openweathermap.org", secretName: "OPENWEATHER_KEY", injectKind: "query", injectName: "appid" });
  });

  it("strips scheme/path from host", async () => {
    const { files } = await reg({ host: "https://api.x.com/v1/foo", secretName: "X_KEY", injectKind: "bearer" });
    expect(JSON.parse(files.get("fas.json")!).apis[0].host).toBe("api.x.com");
  });

  it("rejects a non-UPPER_SNAKE_CASE secretName", async () => {
    const { result } = await reg({ host: "api.x.com", secretName: "weatherKey", injectKind: "query", injectName: "appid" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("UPPER_SNAKE_CASE");
  });

  it("requires injectName for query/header but not bearer", async () => {
    expect((await reg({ host: "a.com", secretName: "A_KEY", injectKind: "query" })).result.isError).toBe(true);
    expect((await reg({ host: "a.com", secretName: "A_KEY", injectKind: "bearer" })).result.isError).toBeFalsy();
  });

  it("rejects an unknown injectKind", async () => {
    expect((await reg({ host: "a.com", secretName: "A_KEY", injectKind: "cookie" })).result.isError).toBe(true);
  });

  it("merges + dedupes by host across calls", async () => {
    const files = new Map<string, string>();
    await executeTool(
      { id: "1", name: "register_api", input: { host: "a.com", secretName: "A_KEY", injectKind: "bearer" } },
      files,
      appsConfig,
    );
    await executeTool(
      { id: "2", name: "register_api", input: { host: "b.com", secretName: "B_KEY", injectKind: "query", injectName: "k" } },
      files,
      appsConfig,
    );
    await executeTool(
      { id: "3", name: "register_api", input: { host: "a.com", secretName: "A_KEY2", injectKind: "bearer" } },
      files,
      appsConfig,
    );
    const apis = JSON.parse(files.get("fas.json")!).apis;
    expect(apis).toHaveLength(2); // a.com replaced, b.com kept
    expect(apis.find((a: { host: string }) => a.host === "a.com").secretName).toBe("A_KEY2");
  });

  it("register_api is a file tool, not infra", () => {
    expect(INFRA_TOOLS.has("register_api")).toBe(false);
    expect(getToolDefinitions(appsConfig).some((t) => t.name === "register_api")).toBe(true);
  });
});

describe("locked infrastructure files", () => {
  const lockedPaths = [
    "package.json",
    "web/package.json",
    "pnpm-workspace.yaml",
    "web/vite.config.ts",
    "web/tsconfig.json",
    "web/tsconfig.app.json",
    "web/tsconfig.node.json",
    "web/src/main.tsx",
    ".gitignore",
    "LICENSE",
  ];

  for (const path of lockedPaths) {
    it(`write_file rejects ${path}`, async () => {
      const files = new Map(Object.entries(getTemplateFiles(appsConfig)));
      const result = await executeTool({ id: "1", name: "write_file", input: { path, content: "hacked" } }, files, appsConfig);
      expect(result.isError).toBe(true);
      expect(result.content).toContain("locked infrastructure file");
      // Original content must be unchanged
      expect(files.get(path)).not.toBe("hacked");
    });

    it(`delete_file rejects ${path}`, async () => {
      const files = new Map(Object.entries(getTemplateFiles(appsConfig)));
      const result = await executeTool({ id: "1", name: "delete_file", input: { path } }, files, appsConfig);
      expect(result.isError).toBe(true);
      expect(result.content).toContain("locked infrastructure file");
      expect(files.has(path)).toBe(true);
    });
  }

  it("read_file still works on locked files", async () => {
    const files = new Map(Object.entries(getTemplateFiles(appsConfig)));
    const result = await executeTool({ id: "1", name: "read_file", input: { path: "package.json" } }, files, appsConfig);
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("packageManager");
  });

  it("write_file allows non-locked paths", async () => {
    const files = new Map<string, string>();
    const result = await executeTool(
      { id: "1", name: "write_file", input: { path: "web/src/App.tsx", content: "export default () => <div/>" } },
      files,
      appsConfig,
    );
    expect(result.isError).toBeUndefined();
    expect(files.get("web/src/App.tsx")).toBe("export default () => <div/>");
  });

  it("write_file allows new component files", async () => {
    const files = new Map<string, string>();
    const result = await executeTool(
      { id: "1", name: "write_file", input: { path: "web/src/components/Sidebar.tsx", content: "export const Sidebar = () => null" } },
      files,
      appsConfig,
    );
    expect(result.isError).toBeUndefined();
  });
});

describe("run_compliance_check", () => {
  it("apps template passes apps compliance", async () => {
    const files = new Map(Object.entries(getTemplateFiles(appsConfig)));
    const result = await executeTool({ id: "1", name: "run_compliance_check", input: {} }, files, appsConfig);
    expect(result.content).toContain("PASS: MIT License");
    expect(result.content).toContain("PASS: CSS variables (--paper, --ink, --accent)");
    expect(result.content).toContain("PASS: Dark mode support");
    expect(result.content).toContain("PASS: FreeAppStore link");
    expect(result.content).toContain("PASS: pnpm workspace");
    expect(result.content).toContain("PASS: PWA manifest");
    // index.css applies Fraunces to headings (#90)
    expect(result.content).toContain("PASS: Brand fonts");
    expect(result.content).toContain("PASS: No payments (free tier)");
    expect(result.content).toContain("PASS: No ads");
    expect(result.content).toContain("14 pass, 0 fail");
  });
});

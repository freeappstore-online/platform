import { describe, expect, it } from "vitest";
import { buildProjectMap, exportedNames } from "./project-map";

describe("exportedNames", () => {
  it("finds declarations, default exports and export lists", () => {
    const src = [
      "export function useThing() {}",
      "export default function App() {}",
      "export const A = 1, B = 2;",
      "export interface Props {}",
      "export type Id = string;",
      "export async function load() {}",
      "export { x, y as z };",
      "export type { Q };",
      "export default Screen;",
      "  export const indented = 1;",
      "const notExported = 1;",
    ].join("\n");
    expect(exportedNames(src)).toEqual(["useThing", "App", "A", "Props", "Id", "load", "Screen", "x", "z", "Q"]);
  });
});

describe("buildProjectMap", () => {
  it("lists path, size and exports, code files first", () => {
    const map = buildProjectMap(
      new Map([
        ["package.json", "{}"],
        ["web/src/App.tsx", `export default function App() {}\n${"x".repeat(2000)}`],
      ]),
    );
    expect(map.split("\n")).toEqual(["web/src/App.tsx (2.0KB): App", "package.json (2B)"]);
  });

  it("stays within ~7 KB: drops export names, then files, with a pointer", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 400; i++)
      files[`web/src/file-${String(i).padStart(3, "0")}.ts`] = "export const a = 1, b = 2;\nexport function longerName() {}";
    const map = buildProjectMap(files);
    expect(map.length).toBeLessThanOrEqual(7100);
    const lines = map.split("\n");
    expect(lines[0]).toContain(": a, longerName");
    expect(lines.at(-1)).toMatch(/^… \d+ more files \(use list_files\)$/);
    expect(lines.length).toBeLessThan(401);
  });
});

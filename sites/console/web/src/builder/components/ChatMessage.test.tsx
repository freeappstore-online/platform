import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatMessage } from "./ChatMessage";

describe("ChatMessage", () => {
  it("renders assistant markdown and exposes speak and copy controls", () => {
    const html = renderToStaticMarkup(<ChatMessage role="assistant" content="**Hello**" canSpeak speaking />);
    expect(html).toContain("<strong>Hello</strong>");
    expect(html).toContain('aria-label="Stop speaking"');
    expect(html).toContain('aria-label="Copy this message"');
    expect(html).toContain("text-accent");
  });

  it("preserves literal user content and the contrast of actions on the accent bubble", () => {
    const html = renderToStaticMarkup(<ChatMessage role="user" content="**Hello**" canSpeak />);
    expect(html).toContain("**Hello**");
    expect(html).not.toContain("<strong>");
    expect(html).toContain("whitespace-pre-wrap");
    expect(html).toContain("bg-accent");
    expect(html).toContain("text-white/75");
  });

  it.each(["tool", "system"])("does not offer conversation actions for %s messages", (role) => {
    const html = renderToStaticMarkup(<ChatMessage role={role} content="Status" canSpeak />);
    expect(html).toContain("Status");
    expect(html).not.toContain("<button");
  });

  it("shows bounded search context and expandable locations without source snippets", () => {
    const html = renderToStaticMarkup(<ChatMessage role="tool" content="Old generic label" activity={{
      id: "s1", name: "search_files", phase: "completed", query: "PageHeader",
      searchResult: { matchCount: 12, fileCount: 2, references: [{ path: "web/src/App.tsx", line: 8 }], referencesLimited: true },
    }} />);
    expect(html).toContain("PageHeader");
    expect(html).toContain("12 matches in 2 files");
    expect(html).toContain("<details");
    expect(html).toContain("web/src/App.tsx");
    expect(html).toContain("Installed dependencies are not searched");
    expect(html).not.toContain("Old generic label");
    const missing = renderToStaticMarkup(<ChatMessage role="tool" content="Old label" activity={{ id: "old", name: "search_files", phase: "completed" }} />);
    expect(missing).toContain("result details unavailable");
    expect(missing).toContain("Not retained for this activity");
    expect(missing).not.toContain("0 matches");
    const sensitive = renderToStaticMarkup(<ChatMessage role="tool" content="ignored" activity={{ id: "s2", name: "search_files", phase: "completed", query: "sk-abcdefghijklmnop" }} />);
    expect(sensitive).toContain("query hidden");
    expect(sensitive).not.toContain("sk-abcdefghijklmnop");
  });

  it.each([
    ["running", "Waiting for the search result."],
    ["failed", "Search failed; no result was confirmed."],
    ["interrupted", "No search result was confirmed."],
  ] as const)("describes %s search results without inventing a count", (phase, detail) => {
    const html = renderToStaticMarkup(<ChatMessage role="tool" content="ignored" activity={{ id: "s1", name: "search_files", phase, query: "PageHeader" }} />);
    expect(html).toContain(detail);
    expect(html).not.toContain("0 matches");
    expect(html).toContain("min-h-10");
  });
});

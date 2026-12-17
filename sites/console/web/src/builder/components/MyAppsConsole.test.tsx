import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MyAppsConsole } from "./MyAppsConsole";

vi.mock("../hooks/useAppStatuses", () => ({ useAppStatuses: () => new Map() }));
vi.stubGlobal("localStorage", { getItem: () => null });

describe("MyAppsConsole", () => {
  it("renders an empty app list", () => {
    const html = renderToStaticMarkup(<MyAppsConsole projects={[]} loading={false} error={false} onRetry={() => {}} currentId={null} onSelect={() => {}} onNewChat={() => {}} onDelete={async () => {}} />);
    expect(html).toContain("Projects");
    expect(html).toContain("Build your first app");
    expect(html).not.toContain("style=");
  });
  it("renders a deployed current project", () => {
    const html = renderToStaticMarkup(<MyAppsConsole projects={[{ id: "one", name: "Demo", appId: "demo", deployed: true, createdAt: "", updatedAt: 0 }]} loading={false} error={false} onRetry={() => {}} currentId="one" onSelect={() => {}} onNewChat={() => {}} onDelete={async () => {}} />);
    expect(html).toContain("demo.freeappstore.online");
    expect(html).toContain("bg-success");
    expect(html).toContain("border-accent");
    expect(html).not.toContain("style=");
  });
  it("offers delete for a draft and offers cleanup only for stale unpublished ones (#1055)", () => {
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const projects = [
      { id: "fresh", name: "Fresh", deployed: false, createdAt: "", updatedAt: Date.now() },
      { id: "old", name: "Old draft", deployed: false, createdAt: "", updatedAt: old },
      { id: "live", name: "Live one", appId: "live", deployed: true, createdAt: "", updatedAt: old },
    ];
    const html = renderToStaticMarkup(<MyAppsConsole projects={projects} loading={false} error={false} onRetry={() => {}} currentId="fresh" onSelect={() => {}} onNewChat={() => {}} onDelete={async () => {}} />);
    expect(html).toContain('aria-label="Delete Old draft"');
    expect(html).toContain("Clean up 1 old draft");
  });
});

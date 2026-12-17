import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeleteProject, isPublished } from "./DeleteProject";

describe("DeleteProject (#1055)", () => {
  it("treats a project with an app id or a deploy as published", () => {
    expect(isPublished({ appId: "x", deployed: false })).toBe(true);
    expect(isPublished({ deployed: true })).toBe(true);
    expect(isPublished({ deployed: false })).toBe(false);
  });
  it("starts as a plain button, with no confirm showing", () => {
    const html = renderToStaticMarkup(<DeleteProject project={{ id: "a", name: "Draft", deployed: false, createdAt: "", updatedAt: 0 }} onDelete={async () => {}} />);
    expect(html).toContain('aria-label="Delete Draft"');
    expect(html).not.toContain("alertdialog");
  });
});

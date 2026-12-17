import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PromptTask } from "../../../../../../packages/cli/src/lib/prompt-tasks";
import type { Turn } from "../lib/conversation";
import { TaskThread } from "./PromptTurn";

const task = (result: string): PromptTask =>
  ({ id: "t1", prompt: "Fix it", status: "completed", startedAt: 1, completedAt: 2, result, activities: [], changedFiles: ["web/src/App.tsx"] }) as PromptTask;
const turn = (reply: string): Turn => ({
  key: "t1",
  items: [{ kind: "message", index: 1, message: { role: "assistant", content: reply } }],
});
const render = (reply: string, result: string) =>
  renderToStaticMarkup(<TaskThread turn={turn(reply)} task={task(result)} renderMessage={({ message }) => <p key="m">{message.content}</p>} />);

describe("TaskThread result", () => {
  it("renders the result as Markdown, not raw text", () => {
    const html = render("Done.", "## Fixes Applied\n- Added `TextSource`");
    expect(html).toContain("Fixes Applied");
    expect(html).not.toContain("## Fixes");
    expect(html).toContain("<code");
  });
  it("skips the result when it repeats the agent's final reply", () => {
    const html = render("All good.\n\n## Summary\n- one", "## Summary\n- one");
    expect(html.match(/Summary/g)?.length).toBe(1);
  });
});

describe("TaskThread follow-up (#1053)", () => {
  const thread = (status: PromptTask["status"], origin?: PromptTask["origin"]) =>
    renderToStaticMarkup(
      <TaskThread
        turn={turn("Done.")}
        task={{ ...task("Done."), status, ...(origin ? { origin } : {}) }}
        renderMessage={({ message }) => <p key="m">{message.content}</p>}
        onAnswer={() => {}}
      />,
    );
  it("offers a follow-up box on a finished task, not on a running task or a publish", () => {
    expect(thread("completed")).toContain('aria-label="Follow up on this task"');
    expect(thread("failed")).toContain('aria-label="Follow up on this task"');
    expect(thread("running")).not.toContain("Follow up on this task");
    expect(thread("completed", "publish")).not.toContain("Follow up on this task");
  });
});

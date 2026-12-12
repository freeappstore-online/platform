// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TaskHistory } from "./TaskHistory";

it("separates run outcomes, publish evidence, local queue and unknown legacy prompts", () => {
  const html = renderToStaticMarkup(
    <TaskHistory
      queuedCount={2}
      messages={[{ role: "user", content: "Old request" }]}
      tasks={[
        {
          id: "00000000-0000-0000-0000-000000000001",
          prompt: "Wrap text",
          status: "failed",
          startedAt: 100,
          completedAt: 200,
          reason: "Search stopped without progress",
          activities: [],
          changedFiles: [],
        },
        {
          id: "00000000-0000-0000-0000-000000000002",
          prompt: "Publish responsive fixes",
          status: "completed",
          startedAt: 200,
          completedAt: 300,
          deployment: "live",
          activities: [],
          changedFiles: ["web/src/App.tsx"],
        },
      ]}
    />,
  );
  expect(html).toContain("Unfinished");
  expect(html).toContain("Publishing: live");
  expect(html).toContain("no publishing result recorded for this prompt");
  expect(html).toContain("Queued prompts have not been sent yet");
  expect(html).toContain("completion and timing are unknown");
  expect(html).toContain("web/src/App.tsx");
  expect(html).not.toContain("verified");
});

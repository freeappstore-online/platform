import { describe, expect, it } from "vitest";
import { activityLabel, type ToolActivity } from "../../../../../../packages/cli/src/lib/agent-activity";
import type { ActivityMessage } from "./agent-progress";
import { condenseActivities, groupTurns } from "./conversation";

const act = (name: string, path?: string, phase: ToolActivity["phase"] = "completed"): ToolActivity => ({
  id: `${name}-${path ?? ""}-${phase}`,
  name,
  phase,
  ...(path ? { path } : {}),
});
const tool = (activity: ToolActivity): ActivityMessage => ({ role: "tool", content: "", activity });

describe("condenseActivities (#1020)", () => {
  it("joins consecutive reads into one line and keeps other actions in order", () => {
    expect(
      condenseActivities([
        act("read_file", "web/src/App.tsx"),
        act("list_files"),
        act("read_file", "web/src/screens/LibraryScreen.tsx"),
        act("read_file", "web/src/hooks/useTTS.ts"),
        act("read_file", "web/index.html"),
        act("write_file", "web/src/App.tsx"),
      ]),
    ).toBe("Read App.tsx · Listed project files · Read screens/LibraryScreen.tsx, hooks/useTTS.ts, web/index.html · Wrote App.tsx");
  });

  it("shows edit_file as Edited", () => {
    expect(condenseActivities([act("edit_file", "web/src/a.ts"), act("edit_file", "web/src/b.ts"), act("write_file", "web/src/c.ts")])).toBe(
      "Edited a.ts, b.ts · Wrote c.ts",
    );
    expect(activityLabel(act("edit_file", "web/src/a.ts", "failed"))).toBe("Could not edit web/src/a.ts");
  });

  it("does not merge an unfinished or failed action into a completed run", () => {
    expect(condenseActivities([act("write_file", "web/src/a.ts"), act("write_file", undefined, "preparing")])).toBe(
      "Wrote a.ts · Preparing a file change…",
    );
    expect(condenseActivities([act("read_file", "web/src/a.ts"), act("read_file", "web/src/b.ts", "failed")])).toBe(
      "Read a.ts · Could not read web/src/b.ts",
    );
  });
});

describe("groupTurns (#1020)", () => {
  it("starts a turn at each prompt and condenses each run of actions", () => {
    const turns = groupTurns([
      { role: "system", content: "Describe the app you want to build." },
      { role: "user", content: "build a reader", turnId: "t1" },
      { role: "assistant", content: "On it", turnId: "t1" },
      tool(act("read_file", "web/src/App.tsx")),
      tool(act("read_file", "web/index.html")),
      { role: "assistant", content: "Error: stalled", turnId: "t1" },
      { role: "user", content: "add a listening mode", turnId: "t2" },
      tool(act("write_file", "web/src/App.tsx", "failed")),
    ]);
    expect(turns.map((turn) => turn.key)).toEqual(["intro", "t1", "t2"]);
    expect(turns[1]!.prompt?.content).toBe("build a reader");
    expect(turns[1]!.items.map((item) => (item.kind === "message" ? item.message.content : item.text))).toEqual([
      "On it",
      "Read App.tsx, web/index.html",
      "Error: stalled",
    ]);
    expect(turns[2]!.items).toMatchObject([{ kind: "actions", failed: true }]);
  });

  it("keeps a search as its own message so its details stay expandable", () => {
    const search = tool(act("search_files"));
    const [turn] = groupTurns([{ role: "user", content: "find it", turnId: "t" }, tool(act("read_file", "a.ts")), search]);
    expect(turn!.items).toMatchObject([{ kind: "actions", text: "Read a.ts" }, { kind: "message", message: search }]);
  });
});

describe("groupTurns answers (#1043)", () => {
  it("puts an answer and what the agent did next into the task that asked, not a new turn", () => {
    const turns = groupTurns([
      { role: "user", content: "restyle it", turnId: "t1" },
      { role: "assistant", content: "Which colour?", turnId: "t1" },
      { role: "user", content: "add a timer", turnId: "t2" },
      { role: "assistant", content: "Done", turnId: "t2" },
      { role: "user", content: "Blue", turnId: "t1" },
      { role: "tool", content: "", activity: { ...act("write_file", "web/src/App.tsx"), turnId: "t1" } },
      { role: "assistant", content: "Blue it is.", turnId: "t1" },
    ]);
    expect(turns.map((turn) => turn.key)).toEqual(["t1", "t2"]);
    expect(turns[0]!.items.map((item) => (item.kind === "message" ? item.message.content : item.text))).toEqual([
      "Which colour?",
      "Blue",
      "Wrote App.tsx",
      "Blue it is.",
    ]);
    expect(turns[1]!.items).toHaveLength(1);
  });
});

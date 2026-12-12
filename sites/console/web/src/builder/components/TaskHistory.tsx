import { activityLabel } from "../../../../../../packages/cli/src/lib/agent-activity";
import type { PromptTask } from "../../../../../../packages/cli/src/lib/prompt-tasks";
import type { ActivityMessage } from "../lib/agent-progress";

const labels: Record<PromptTask["status"], string> = {
  running: "Running",
  completed: "Run finished",
  failed: "Unfinished",
  interrupted: "Interrupted",
};

function taskActivities(task: PromptTask, messages: ActivityMessage[]) {
  const activities = new Map(task.activities.map((activity) => [activity.id, activity]));
  if (task.status === "running") {
    for (const message of messages) {
      if (message.activity?.turnId === task.id) activities.set(message.activity.id, message.activity);
    }
  }
  return [...activities.values()].slice(-40);
}

export function TaskHistory({
  tasks,
  messages,
  queuedCount,
}: {
  tasks: PromptTask[];
  messages: ActivityMessage[];
  queuedCount: number;
}) {
  const ids = new Set(tasks.map((task) => task.id));
  const legacy = messages.filter((message) => message.role === "user" && (!message.turnId || !ids.has(message.turnId)));
  if (!tasks.length && !legacy.length && !queuedCount) return null;
  return (
    <details className="rounded-control-sm border border-line bg-panel p-2 text-xs" aria-label="Prompt task history">
      <summary className="cursor-pointer font-semibold">
        Task history · {tasks.length} recorded{queuedCount ? ` · ${queuedCount} queued on this device` : ""}
      </summary>
      <p className="text-muted my-2">
        Each submitted prompt has its own run. Run finished describes the agent stopping; checks and publishing are
        listed separately. The latest 50 runs are retained, with up to 40 tool actions and 50 changed files per run.
      </p>
      {queuedCount > 0 && (
        <p className="text-muted my-2">Queued prompts have not been sent yet. Edit or remove them below.</p>
      )}
      {[...tasks].reverse().map((task) => (
        <details key={task.id} className="border-t border-line py-2">
          <summary className="cursor-pointer break-words">
            <strong>{labels[task.status]}</strong> · {task.prompt}
          </summary>
          <p className="text-muted my-1">
            Started {new Date(task.startedAt).toLocaleString()}
            {task.completedAt !== undefined
              ? ` · ${Math.max(0, Math.round((task.completedAt - task.startedAt) / 1000))}s`
              : " · outcome pending"}
          </p>
          {task.truncated && (
            <p className="text-muted my-1">Some activity and file details were trimmed to keep this task record bounded.</p>
          )}
          {task.reason && <p className="whitespace-pre-wrap break-words my-1">{task.reason}</p>}
          {task.result && <p className="whitespace-pre-wrap break-words my-1">{task.result}</p>}
          <p className="text-muted my-1">
            Publishing: {task.deployment ?? "no publishing result recorded for this prompt"}
          </p>
          {task.checks?.length ? (
            <div className="my-1">
              <p>
                Compliance checks: {task.checks.filter((check) => check.status === "pass").length} passed,{" "}
                {task.checks.filter((check) => check.status === "fail").length} failed
              </p>
              <ul className="list-disc pl-4">
                {task.checks
                  .filter((check) => check.status === "fail")
                  .map((check) => (
                    <li key={check.name}>{check.name} · failed</li>
                  ))}
              </ul>
            </div>
          ) : (
            <p className="text-muted my-1">No compliance results recorded.</p>
          )}
          {task.changedFiles.length > 0 && (
            <p className="break-words my-1">Changed files: {task.changedFiles.join(", ")}</p>
          )}
          {(task.activities.length > 0 || messages.some((message) => message.activity?.turnId === task.id)) && (
            <ul className="list-disc pl-4 my-1">
              {taskActivities(task, messages).map((activity) => (
                <li key={activity.id}>
                  {activityLabel(activity)} · {activity.phase}
                </li>
              ))}
            </ul>
          )}
          {task.activities.length === 0 && !messages.some((message) => message.activity?.turnId === task.id) && (
            <p className="text-muted my-1">No tool outcomes recorded.</p>
          )}
        </details>
      ))}
      {legacy.length > 0 && (
        <details className="border-t border-line py-2">
          <summary className="cursor-pointer">{legacy.length} historical prompts · outcomes not recorded</summary>
          <p className="text-muted my-1">
            These prompts have no retained task record. Their completion and timing are unknown.
          </p>
          <ul className="list-disc pl-4">
            {legacy.map((message, index) => (
              <li className="break-words" key={index}>
                {message.content}
              </li>
            ))}
          </ul>
        </details>
      )}
    </details>
  );
}

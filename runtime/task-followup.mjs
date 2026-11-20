import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { followupId, followupSource, followupType, taskNumber } from "../shared/task-identity.mjs";
import { workflowRunId } from "../shared/workflow-retry.mjs";

export async function workspaceIdentity(cwd) {
  const directory = path.normalize(await realpath(cwd).catch(() => cwd));
  return createHash("sha256").update(process.platform === "win32" ? directory.toLowerCase() : directory).digest("hex").slice(0, 32);
}

export function followupFile(home, id) {
  if (!followupId.test(id || "")) throw new Error("续接编号无效");
  return path.join(home, "desk", "task-followups", `${id}.json`);
}

export async function readFollowup(home, id) {
  const entry = JSON.parse(await readFile(followupFile(home, id), "utf8"));
  if (entry.id !== id || !taskNumber(entry.taskId) || typeof entry.text !== "string" ||
      (entry.retryOf !== undefined && (typeof entry.retryOf !== "string" || !workflowRunId.test(entry.retryOf) ||
        typeof entry.retryCheckpointId !== "string" || !workflowRunId.test(entry.retryCheckpointId))))
    throw new Error("续接记录无效");
  return entry;
}

export async function workflowFollowup(home, cwd, events) {
  const event = events.find(item => item.source === followupSource);
  if (!event) return null;
  const entry = await readFollowup(home, event.detail);
  const workspaceId = await workspaceIdentity(cwd);
  if (entry.workspaceId !== workspaceId || event.type !== followupType(workspaceId) ||
      event.subject !== entry.id || !/^[a-zA-Z0-9_-]{1,80}$/.test(entry.contextId || ""))
    throw new Error("续接的工作区或任务上下文已变化");
  return entry;
}

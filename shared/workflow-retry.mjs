import { taskNumber, taskOf } from "./task-identity.mjs";
import { workflowNodeAtPath } from "./workflow-modules.mjs";
import { agentFailureText } from "./agent-failure.mjs";

export const workflowRunId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/;

export function retryCheckpoint(run) {
  if (run?.status !== "failed" || run.testId || !taskNumber(taskOf(run)) || !run.source ||
      !workflowRunId.test(run.checkpointId || "") || !Array.isArray(run.next)) return null;
  const nodes = (run.workflow?.nodes || []).filter(node =>
    run.next.includes(node.id) && run.nodes?.[node.id]?.status === "failed");
  if (!nodes.length) return null;
  const thread = run.checkpointThread || run.id;
  return workflowRunId.test(thread || "") ? { id: run.checkpointId, thread, nodes: nodes.map(node => node.id) } : null;
}

export function checkpointResume(run, checkpointId) {
  if (!run || run.testId || !taskNumber(taskOf(run)) || !workflowRunId.test(checkpointId || "")) return null;
  const thread = run.checkpointThread || run.id;
  return workflowRunId.test(thread || "") ? { id: checkpointId, thread, nodes: [], trimLatest: true } : null;
}

export function workflowFailure(run, canRetry = false) {
  if (run?.status !== "failed") return undefined;
  const failed = Object.entries(run.nodes || {}).filter(([id, state]) => state.status === "failed" && workflowNodeAtPath(run.workflow, id));
  const leaves = failed.filter(([id]) => !failed.some(([child]) => child.startsWith(`${id}/`)));
  const errors = leaves.map(([, state]) => state.error).filter(Boolean);
  const raw = String(errors[0] || run.error || "");
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const detail = (lines[0]?.startsWith("Traceback") ? lines.at(-1) : lines[0]) || "请在 Autoloop 运行记录查看详情。";
  let reason = detail.replace(/\bBearer\s+\S+/gi, "Bearer [已隐藏]")
    .replace(/\b(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, "$1=[已隐藏]");
  if (run.cwd) reason = reason.replaceAll(run.cwd, "工作区");
  reason = agentFailureText(reason);
  return {
    nodes: leaves.map(([id]) => workflowNodeAtPath(run.workflow, id).name),
    reason: Array.from(reason).slice(0, 450).join(""),
    ...(canRetry && { retryRunId: run.id }),
  };
}

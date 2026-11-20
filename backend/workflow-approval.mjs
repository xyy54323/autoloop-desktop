import { approvalSession } from "../shared/approval-card.mjs";
import { workflowApprovalIdentity } from "../shared/workflow-approval.mjs";

export async function pendingWorkflowApproval(platform, card) {
  const session = approvalSession(card);
  if (!session) return null;
  const run = await platform.runRecord(session).catch(() => null);
  if (run?.status !== "waiting" || !run.interrupt ||
      workflowApprovalIdentity(session, run.interrupt.id).about !== card.about ||
      !run.workflow?.nodes.some(node => node.type === "approval" && node.id === run.interrupt.node)) return null;
  return run;
}

export function workflowApprovalText(run, fallback) {
  const text = run?.interrupt?.text;
  const output = run?.state?.output;
  // Older saved approvals only kept the preview in the interrupt.
  if (!run?.interrupt?.textComplete && typeof text === "string" && text.length >= 4000 &&
      typeof output === "string" && output.startsWith(text)) return output;
  return text || fallback;
}

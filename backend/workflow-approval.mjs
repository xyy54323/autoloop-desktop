import { approvalSession } from "../shared/approval-card.mjs";
import { workflowApprovalIdentity } from "../shared/workflow-approval.mjs";
import { workflowNodeAtPath } from "../shared/workflow-modules.mjs";

export function waitingSession(card) {
  if (card?.kind !== "ask") return null;
  return approvalSession(card) || /^workflow-route:([a-zA-Z0-9][a-zA-Z0-9_-]{0,80})$/.exec(card.about)?.[1];
}

export function matchesWaitingCard(run, session, card) {
  if (run?.status !== "waiting" || (run.id && run.id !== session)) return false;
  if (!run.interrupt) return run.workflowId === "auto" && !run.workflow && card.about === `workflow-route:${session}`;
  return workflowApprovalIdentity(session, run.interrupt.id).about === card.about &&
    workflowNodeAtPath(run.workflow, run.interrupt.node)?.type === "approval";
}

export async function pendingWorkflowApproval(platform, card) {
  const session = approvalSession(card);
  if (!session) return null;
  const run = await platform.runRecord(session).catch(() => null);
  return matchesWaitingCard(run, session, card) ? run : null;
}

export function workflowApprovalText(run, fallback) {
  const text = run?.interrupt?.text;
  const output = run?.state?.output;
  // Older saved approvals only kept the preview in the interrupt.
  if (!run?.interrupt?.textComplete && typeof text === "string" && text.length >= 4000 &&
      typeof output === "string" && output.startsWith(text)) return output;
  return text || fallback;
}

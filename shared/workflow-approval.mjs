import { createHash } from "node:crypto";

export function workflowApprovalIdentity(session, interruptId) {
  const key = `flow-${createHash("sha256").update(`${session}:${interruptId}`).digest("hex").slice(0, 48)}`;
  return { key, about: `workflow-approval:${session}:${key}` };
}

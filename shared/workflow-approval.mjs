import { createHash } from "node:crypto";

export function workflowApprovalIdentity(session, interruptId) {
  const key = `flow-${createHash("sha256").update(`${session}:${interruptId}`).digest("hex").slice(0, 48)}`;
  return { key, about: `workflow-approval:${session}:${key}` };
}

export function approvalSession(card) {
  return card.kind === "ask" && /^workflow-approval:([a-zA-Z0-9][a-zA-Z0-9_-]{0,80}):flow-[a-f0-9]{48}$/.exec(card.about)?.[1];
}

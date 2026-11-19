export const approvalCommentLimit = 1000;

export function approvalSession(card) {
  return card.kind === "ask" && /^workflow-approval:([a-zA-Z0-9][a-zA-Z0-9_-]{0,80}):flow-[a-f0-9]{48}$/.exec(card.about)?.[1];
}

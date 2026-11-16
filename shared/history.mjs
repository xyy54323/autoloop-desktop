export const nativeFinished = run => ["done", "nothing", "cancelled"].includes(run?.state);
export const workflowFinished = run => ["done", "failed", "cancelled"].includes(run?.state);
export const historyKey = run => `${run.id}:${run.createdAt}`;
const identified = run => typeof run?.createdAt === "string" && Boolean(run.createdAt);

export function canDeleteNative(run, state, flows = []) {
  return identified(run) && nativeFinished(run)
    && !(state?.cards || []).some(card => card.rule === run.rule)
    && !flows.some(flow => flow.autoloopRun === run.id && (!identified(flow) || !workflowFinished(flow)));
}

export function canDeleteWorkflow(run, state) {
  if (!state || !identified(run) || !workflowFinished(run)) return false;
  const parent = state?.runs?.find(item => item.id === run.autoloopRun);
  return !parent || canDeleteNative(parent, state);
}

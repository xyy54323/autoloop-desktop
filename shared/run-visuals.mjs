export const pausedScheduleLabel = "调度已暂停 · 本轮继续执行";

export function workflowDisplayStatus(run) {
  const status = run?.display?.status ?? run?.status ?? run?.state;
  if (status === "done" && (run.incomplete === true || run.state?.workflow_outcome === "incomplete")) return "incomplete";
  return status;
}

// A scheduler turn can end before its workflow has a successful result.
export function historyRun(native, flow) {
  if (native.state !== "done" || !flow) return native;
  const status = workflowDisplayStatus(flow);
  if (status === "failed") return { ...native, state: status, error: flow.error, summary: flow.error || native.summary };
  if (["incomplete", "cancelled", "waiting"].includes(status))
    return { ...native, state: status, summary: flow.summary || native.summary };
  return native;
}

export function runVisuals(run) {
  const nodes = new Map(Object.entries(run?.nodes || {}));
  const edges = new Set((run?.edges || []).map(edge => `${edge.source}:${edge.target}`));
  for (const event of run?.events || []) {
    const previous = nodes.get(event.node) || {};
    if (event.type === "node_start") nodes.set(event.node, { ...previous, status: "running", input: event.input, startedAt: event.at, output: undefined, error: undefined });
    if (event.type === "node_end") nodes.set(event.node, { ...previous, status: "completed", output: event.update, durationMs: event.durationMs });
    if (event.type === "node_waiting") nodes.set(event.node, { ...previous, status: "waiting" });
    if (event.type === "node_error") nodes.set(event.node, { ...previous, status: "failed", error: event.error, durationMs: event.durationMs });
    if (event.type === "edge_taken") edges.add(`${event.source}:${event.target}`);
  }
  for (const [id, value] of nodes) {
    const status = run.display?.status ?? run.status;
    if (value.status === "waiting" && status === "cancelled") nodes.set(id, { ...value, status: "stopped" });
    if (value.status !== "running") continue;
    if (status === "paused") nodes.set(id, { ...value, status: "paused" });
    if (["cancelled", "queued"].includes(status)) nodes.set(id, { ...value, status: "stopped" });
    if (status === "failed") nodes.set(id, { ...value, status: "failed", error: run.display?.error ?? run.error });
  }
  return { nodes, edges };
}

import { externalEvents } from "./task-events.mjs";
import { feishuSource } from "./feishu.mjs";
import { followupSource } from "./task-identity.mjs";
import { workflowDisplayStatus } from "./run-visuals.mjs";

function displayEvents(native, flow) {
  const events = externalEvents(native?.events?.length ? native.events : flow?.events);
  return events.map(event => {
    if (event.source === followupSource) return { ...event, message: event.summary?.replace(/\s+/g, " ").trim() };
    if (event.source !== feishuSource) return event;
    const summary = event.summary?.trim();
    const legacySummary = summary === "飞书私聊消息" || summary === "飞书消息" ||
      summary === `飞书任务 · ${native?.rule?.replace(/^飞书 · /, "")}`;
    const saved = flow?.events?.find(entry => entry.source === event.source && entry.type === event.type && entry.subject === event.subject);
    const message = (!legacySummary && summary) || event.message || saved?.message;
    return { ...event, message: message?.replace(/\s+/g, " ").trim() };
  });
}

export function dispatchOf(run) {
  if (["agent", "manual", "direct"].includes(run.dispatch?.mode)) return { mode: run.dispatch.mode, agentId: run.dispatch.agentId, agentName: run.dispatch.agentName };
  if (run.testId) return { mode: "direct" };
  if (run.routeReason && run.router?.mode === "agent") return { mode: "agent", agentId: run.router.agentId, agentName: run.agents?.find(agent => agent.id === run.router.agentId)?.name };
  return { mode: "unknown" };
}

export function overviewRows(db, nativeRuns) {
  const nativeById = new Map(nativeRuns.map(run => [run.id, run]));
  const pausedRules = new Set((db.state?.lines || []).filter(line => line.paused).map(line => line.name));
  const linked = new Set();
  const rows = (db.platform?.runs || []).map(flow => {
    const native = nativeById.get(flow.autoloopRun);
    if (native) linked.add(native.id);
    const status = flow.display?.status ?? (flow.error ? "failed" : workflowDisplayStatus(flow));
    return { key: `flow:${flow.id}`, task: flow.taskName || native?.rule || (flow.autoloopRun ? `运行 #${flow.autoloopRun}` : "工作流运行"), native, flow, status,
      schedulePaused: Boolean(flow.display?.schedulePaused),
      createdAt: flow.createdAt, dispatch: flow.dispatch || { mode: "unknown" },
      events: displayEvents(native, flow),
      workflowName: flow.workflowId === "auto" ? "待分配" : flow.hasWorkflow === false ? "尚未启动" : flow.name,
      summary: flow.display?.error || flow.error || flow.summary || "等待输出",
      canOpenWorkflow: db.platform.workflows.some(item => item.id === flow.workflowId),
    };
  });
  for (const native of nativeRuns) {
    if (linked.has(native.id)) continue;
    const agent = db.agents.find(agent => agent.id === native.agent);
    const bridge = agent?.use === "desk-flow";
    const schedulePaused = pausedRules.has(native.rule);
    const pausedStatus = schedulePaused ? { claimed: "running", queued: "paused" }[native.state] : undefined;
    const status = pausedStatus ?? (native.error ? "failed" : ({ claimed: "running", queued: "queued", unknown: "unknown", nothing: "done" }[native.state] || native.state));
    const continued = native.events?.some(event => event.source === followupSource);
    rows.push({ key: `native:${native.id}`, task: continued ? "继续原任务" : native.rule, native, createdAt: native.createdAt, status, schedulePaused, events: displayEvents(native),
      dispatch: bridge ? { mode: "pending" } : { mode: "direct-agent", agentId: native.agent, agentName: agent?.name || native.agent },
      workflowName: bridge ? "尚未启动" : "未使用工作流", summary: native.error || native.summary || "等待输出",
    });
  }
  const names = new Map((db.tasks || []).filter(task => task.displayName).map(task => [task.name, task.displayName]));
  for (const row of rows) if (names.has(row.task)) row.taskLabel = names.get(row.task);
  return rows.sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.key.localeCompare(a.key));
}

export function currentOverviewRows(rows) {
  const seen = new Set();
  return rows.filter(row => {
    const key = row.native?.rule || row.flow?.workflowId || row.task;
    if (["queued", "routing", "running", "waiting", "paused", "unknown"].includes(row.status)) { seen.add(key); return true; }
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}

export function overviewGraph(rows) {
  const nodes = new Map(), edges = new Map();
  const hasEvents = rows.some(row => row.events?.length);
  const labels = [...(hasEvents ? ["事件"] : []), "任务", "调度", "工作流", "输出"];
  const positions = hasEvents ? [40, 330, 620, 920, 1240] : [40, 330, 630, 950];
  const offset = hasEvents ? 1 : 0;
  const rank = { failed: 10, running: 9, routing: 8, waiting: 7, paused: 6, queued: 5, unknown: 4, incomplete: 3, cancelled: 2, done: 1 };
  function addNode(key, layer, label, type, row, status) {
    const node = nodes.get(key) || { id: key, layer, label, type, rows: [], status: "idle" };
    node.rows.push(row);
    if ((rank[status] || 0) > (rank[node.status] || 0)) node.status = status;
    nodes.set(key, node); return node;
  }
  function connect(source, target, row, live = false) {
    const key = `${source.id}\0${target.id}`;
    const edge = edges.get(key) || { source: source.id, target: target.id, live: false, rows: [] };
    if (!edge.rows.includes(row.key)) edge.rows.push(row.key);
    edge.live ||= live;
    edges.set(key, edge);
  }
  for (const row of rows) {
    const mode = row.dispatch.mode;
    const dispatchName = mode === "agent" ? row.dispatch.agentName || row.dispatch.agentId || "调度 Agent 未记录"
      : mode === "manual" ? "人工选择" : mode === "direct" ? "指定工作流"
      : mode === "direct-agent" ? row.dispatch.agentName || "直接执行" : mode === "pending" ? "等待调度" : "分配方式未记录";
    const task = addNode(`task:${row.task}`, offset, row.taskLabel || row.task, "task", row, "done");
    for (const event of row.events || []) {
      const feishu = event.source === feishuSource;
      const continued = event.source === followupSource;
      const source = event.sourceName || (feishu ? "飞书" : continued ? "任务续接" : event.source === "local" ? "本机" : event.source);
      const key = `event:${event.source}:${event.type}${feishu || continued ? `:${event.subject || row.key}` : ""}`;
      const label = feishu ? event.message || "飞书消息" : continued ? event.message || "补充要求" : event.type;
      const node = addNode(key, 0, label, "event", row, "done");
      node.source = source;
      connect(node, task, row);
    }
    const routing = row.status === "routing" || row.status === "waiting" && row.flow?.workflowId === "auto";
    const allocationFailed = row.status === "failed" && row.flow?.hasWorkflow === false;
    const dispatchPending = row.status === "queued" || (row.status === "paused" && !row.flow?.hasWorkflow);
    const dispatch = addNode(`dispatch:${mode}:${row.dispatch.agentId || ""}:${dispatchName}`, offset + 1, dispatchName, "dispatch", row, mode === "direct-agent" ? row.status : allocationFailed ? "failed" : routing || dispatchPending ? row.status : "done");
    const chain = [task, dispatch];
    chain.push(addNode(`workflow:${row.flow?.workflowId || mode}:${row.workflowName}`, offset + 2, row.workflowName, "workflow", row, mode === "direct-agent" ? "idle" : allocationFailed || routing || row.status === "queued" ? "queued" : row.status));
    const output = addNode(`output:${row.key}`, offset + 3, row.status === "done" ? "执行结果" : ({ incomplete: "未完成", failed: "执行失败", waiting: "等待确认", paused: "等待恢复", cancelled: "已停止" }[row.status] || "等待输出"), "output", row, ["done", "incomplete", "failed", "cancelled"].includes(row.status) ? row.status : "idle");
    chain.push(output);
    for (let index = 0; index < chain.length - 1; index++) {
      const source = chain[index], target = chain[index + 1];
      connect(source, target, row, target.type === "dispatch" && routing || ["dispatch", "workflow"].includes(source.type) && row.status === "running");
    }
  }
  const layers = labels.map((_, layer) => [...nodes.values()].filter(node => node.layer === layer));
  const height = Math.max(420, ...layers.map(layer => layer.length * 126 + 100));
  for (const layer of layers) layer.forEach((node, index) => Object.assign(node, { x: positions[node.layer], y: 70 + (height - 100) * (index + .5) / layer.length - 43, width: node.type === "output" ? 220 : 210, height: 86 }));
  return { nodes: [...nodes.values()], edges: [...edges.values()], columns: labels.map((label, index) => ({ label, x: positions[index] })), width: positions.at(-1) + 260, height };
}

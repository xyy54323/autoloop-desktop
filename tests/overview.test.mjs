import test from "node:test";
import assert from "node:assert/strict";
import { dispatchOf, overviewRows, overviewGraph, currentOverviewRows } from "../shared/overview.mjs";
import { taskSchedule, taskTarget } from "../shared/task-summary.mjs";
import { feishuSource } from "../shared/feishu.mjs";
import { followupSource, followupType } from "../shared/task-identity.mjs";
import { historyRun, runVisuals, workflowDisplayStatus } from "../shared/run-visuals.mjs";

test("a completed turn can have an incomplete result without changing the original record", () => {
  const native = { id: 8, state: "done", rule: "task" };
  const flow = { id: "partial", workflowId: "flow", autoloopRun: 8, state: "done",
    name: "流程", incomplete: true, summary: "还有两项缺少数据" };
  const rows = overviewRows({ platform: { workflows: [], runs: [flow] } }, [native]);
  assert.equal(rows[0].status, "incomplete");
  const graph = overviewGraph(rows);
  for (const type of ["output", "workflow"])
    assert.equal(graph.nodes.find(node => node.type === type).status, "incomplete");
  assert.equal(graph.nodes.find(node => node.type === "output").label, "未完成");
  assert.equal(rows[0].summary, flow.summary);
  assert.equal(workflowDisplayStatus({ status: "done", state: { workflow_outcome: "incomplete" } }), "incomplete");
  assert.equal(workflowDisplayStatus({ ...flow, display: { status: "failed" } }), "failed");
  assert.equal(historyRun(native, flow).state, "incomplete");
  assert.equal(historyRun(native, { ...flow, state: "waiting" }).state, "waiting");
  assert.equal(historyRun(native, { ...flow, state: "cancelled" }).state, "cancelled");
  assert.equal(historyRun({ ...native, state: "failed" }, flow).state, "failed");
  assert.equal(native.state, "done");
  assert.equal(flow.state, "done");
  assert.equal(runVisuals({ status: "cancelled", events: [{ type: "node_waiting", node: "review" }] })
    .nodes.get("review").status, "stopped");
});

test("overview joins native runs with workflow snapshots and preserves the actual routing Agent and workflow name", () => {
  const native = { id: 10, rule: "日报", agent: "bridge", state: "done", createdAt: "2026-11-17T01:00:00Z" };
  const flow = { id: "flow", autoloopRun: 10, workflowId: "daily", name: "执行时的日报流程", state: "done", createdAt: native.createdAt, summary: "结果", dispatch: { mode: "agent", agentName: "执行时的调度器", agentId: "old" } };
  const db = { tasks: [{ name: "日报" }], agents: [{ id: "bridge", use: "desk-flow" }], platform: { router: { mode: "agent", agentId: "new" }, workflows: [{ id: "daily", draft: { name: "后来改名" } }], runs: [flow] } };
  const rows = overviewRows(db, [native]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].task, "日报");
  assert.equal(rows[0].workflowName, flow.name);
  assert.equal(rows[0].dispatch.agentName, "执行时的调度器");
  db.platform.runs = [];
  const queued = overviewRows(db, [{ ...native, state: "queued" }])[0];
  assert.equal(queued.dispatch.mode, "pending");
  assert.equal(queued.workflowName, "尚未启动");
  db.platform.runs = [{ ...flow, workflowId: "auto", state: "waiting" }];
  assert.equal(overviewRows(db, [native])[0].workflowName, "待分配");
  assert.equal(overviewRows(db, [])[0].task, "运行 #10");
});

test("legacy dispatch records stay unknown unless a real routing result was saved; summary projection omits credentials", () => {
  assert.equal(dispatchOf({ router: { mode: "agent", agentId: "a" } }).mode, "unknown");
  assert.deepEqual(dispatchOf({ dispatch: { mode: "direct", secret: "never-return" } }), { mode: "direct", agentId: undefined, agentName: undefined });
  assert.equal(dispatchOf({ testId: "test" }).mode, "direct");
  assert.equal(dispatchOf({ routeReason: "actual selection", router: { mode: "agent", agentId: "a" }, agents: [{ id: "a", name: "Codex" }] }).agentName, "Codex");
});

test("overview uses scheduler pause status and keeps animation only while a worker has the run", () => {
  const native = { id: 10, rule: "日报", state: "queued", error: "等待重试" };
  const flow = { id: "flow", autoloopRun: 10, workflowId: "daily", name: "日报流程", state: "running", hasWorkflow: true };
  const db = { state: { lines: [{ name: native.rule, paused: { reason: "暂停" } }] }, agents: [], platform: { workflows: [], runs: [flow] } };
  flow.display = { status: "paused", error: native.error };
  const [paused] = overviewRows(db, [native]);
  const graph = overviewGraph([paused]);
  assert.equal(paused.status, "paused");
  assert.equal(graph.nodes.find(node => node.type === "workflow").status, "paused");
  assert.equal(graph.nodes.find(node => node.type === "output").label, "等待恢复");
  assert(graph.edges.every(edge => !edge.live));
  assert.equal(overviewRows({ ...db, platform: { ...db.platform, runs: [] } }, [native])[0].status, "paused");

  native.state = "claimed";
  flow.display = { status: "running", schedulePaused: true };
  const [running] = overviewRows(db, [native]);
  assert.equal(running.schedulePaused, true);
  assert.equal(running.status, "running");
  assert(overviewGraph([running]).edges.some(edge => edge.live));
});

test("task list shows readable schedules and distinguishes planned direct, manual, and Agent routing", () => {
  assert.equal(taskSchedule({ when: { cron: "30 9 * * 1" } }), "每周一 09:30");
  assert.equal(taskSchedule({ when: { cron: "0 9 * * *" } }), "每天 09:00");
  assert.equal(taskSchedule({ schedule: "manual" }), "手动运行");
  const platform = { router: { mode: "agent", agentId: "a" }, agents: [{ id: "a", name: "Codex" }], workflows: [{ id: "w", published: { name: "天气查询" } }] };
  assert.equal(taskTarget({ workflowId: "auto" }, platform), "自动分配 · Codex");
  platform.router.mode = "ask";
  assert.equal(taskTarget({ workflowId: "auto" }, platform), "人工选择工作流");
  assert.equal(taskTarget({ workflowId: "w" }, platform), "天气查询");
});

test("overview is a branching node graph with shared dispatcher, distinct workflows and per-run outputs", () => {
  const base = { task: "任务 A", native: { rule: "任务 A" }, key: "a", status: "running", dispatch: { mode: "agent", agentId: "codex", agentName: "Codex" }, flow: { workflowId: "w1" }, workflowName: "天气查询", summary: "结果" };
  const second = { ...base, key: "b", task: "任务 B", native: { rule: "任务 B" }, flow: { workflowId: "w2" }, workflowName: "整理笔记", status: "done" };
  const graph = overviewGraph([base, second]);
  assert.equal(graph.nodes.filter(node => node.type === "dispatch").length, 1);
  assert.equal(graph.nodes.filter(node => node.type === "task").length, 2);
  assert.equal(graph.nodes.filter(node => node.type === "workflow").length, 2);
  assert.equal(graph.nodes.filter(node => node.type === "output").length, 2);
  assert.equal(graph.edges.length, 6);
  assert(graph.edges.some(edge => edge.live));
  assert.equal(graph.nodes.find(node => node.label === "天气查询").status, "running");
  assert.equal(currentOverviewRows([base, { ...base, key: "old", status: "done" }]).length, 1);
  const failed = overviewGraph([{ ...base, status: "failed", flow: { workflowId: "auto", hasWorkflow: false } }]);
  assert.equal(failed.nodes.find(node => node.type === "dispatch").status, "failed");
  assert.equal(failed.nodes.find(node => node.type === "workflow").status, "queued");
});

test("the overview links received events to the task and hides synthetic scheduler events", () => {
  const events = [{ source: "local", type: "note.created" }, { source: "local", type: "run.manual" }];
  const native = { id: 42, rule: "笔记任务", agent: "bridge", state: "queued", events };
  const db = { agents: [{ id: "bridge", use: "desk-flow" }], platform: { workflows: [], runs: [] } };
  const graph = overviewGraph(overviewRows(db, [native]));
  assert.deepEqual(graph.columns.map(column => column.label), ["事件", "任务", "调度", "工作流", "输出"]);
  assert.equal(graph.nodes.filter(node => node.type === "event").length, 1);
  assert(graph.edges.some(edge => edge.source === "event:local:note.created" && edge.target === "task:笔记任务"));
  assert.equal(overviewGraph(overviewRows(db, [{ ...native, events: events.slice(1) }])).columns[0].label, "任务");
  assert.equal(taskSchedule({ when: { source: "local", types: ["note.created"] } }), "事件 · note.created");
  assert.equal(taskSchedule({ when: { source: "local", types: ["desk.1234abcd"] } }), "手动运行");
});

test("Feishu event nodes show received text, recover legacy text and distinguish messages in the same workspace", () => {
  const type = "workspace.122f11db-cc82-4721-8d08-d01cf7d95015";
  const native = (id, summary) => ({
    id, rule: "飞书 · 测试", state: "queued", events: [{ source: feishuSource, type, subject: `subject-${id}`, summary }],
  });
  const runs = [native(1, "飞书任务 · 测试"), native(2, "现在\n天气怎么样"), native(3)];
  const flow = {
    id: "old", autoloopRun: 1, state: "done", workflowId: "w", name: "天气查询",
    events: [{ ...runs[0].events[0], summary: undefined, message: "查询当前天气情况" }],
  };
  const db = { agents: [], platform: { workflows: [], runs: [flow] } };
  const nodes = overviewGraph(overviewRows(db, runs)).nodes.filter(node => node.type === "event");
  assert.deepEqual(new Set(nodes.map(node => node.label)), new Set(["飞书消息", "现在 天气怎么样", "查询当前天气情况"]));
  assert(nodes.every(node => node.source === "飞书"));
});

test("overview renders continuation instructions and the original task name", () => {
  const db = { agents: [], platform: { workflows: [], runs: [{
    id: "continued", autoloopRun: 2, taskId: 1, taskName: "日报任务", workflowId: "w", name: "日报流程", state: "running",
  }] } };
  const run = { id: 2, rule: "desk-followup-generated", events: [{
    source: followupSource, type: followupType("a".repeat(32)), subject: "b".repeat(40), summary: "补充日报来源",
  }] };
  const graph = overviewGraph(overviewRows(db, [run]));
  assert.equal(graph.nodes.find(node => node.type === "event").label, "补充日报来源");
  assert.equal(graph.nodes.find(node => node.type === "task").label, "日报任务");
});

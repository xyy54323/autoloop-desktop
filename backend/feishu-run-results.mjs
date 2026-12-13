import path from "node:path";
import { feishuSource, feishuWorkspace } from "../shared/feishu.mjs";
import { followupId, followupSource } from "../shared/task-identity.mjs";
import { unavailableFollowupWorkflow } from "../shared/workflow-status.mjs";

const terminal = new Set(["done", "nothing", "failed", "cancelled"]);
const active = new Set(["routing", "running", "waiting"]);
const reconcileWindow = 24 * 60 * 60 * 1000;

function recentRun(run, now) {
  const stamp = Date.parse(run.finished_at || run.finishedAt || run.updated_at || run.updatedAt ||
    run.created_at || run.createdAt || "");
  return Number.isFinite(stamp) && now >= stamp && now - stamp <= reconcileWindow;
}

export function taskRunResult(run, flow) {
  if (!terminal.has(run?.state)) return null;
  if (run.state === "cancelled" && ["running", "routing"].includes(flow?.state)) return null;
  if (run.state === "cancelled" || flow?.state === "cancelled")
    return { stopped: true, summary: "任务已停止。" };
  if (run.state === "failed")
    return { summary: flow ? "工作流执行失败，请在 Autoloop 查看详情。" : "任务执行失败，请在 Autoloop 查看详情。" };
  if (flow && !["done", "failed"].includes(flow.state)) return null;
  if (flow?.state === "failed")
    return { summary: flow.summary === unavailableFollowupWorkflow
      ? unavailableFollowupWorkflow : "工作流执行失败，请在 Autoloop 查看详情。" };
  if (flow?.incomplete)
    return { incomplete: true, summary: flow.summary || "工作流已结束，仍有未完成的内容。" };
  return {
    success: !flow || flow.state === "done",
    summary: (run.summary !== null && (flow?.summary || run.summary)) || "任务已结束，可以在 Autoloop 查看详情。",
  };
}

async function runPage(desk, before) {
  const page = await desk.request(`/v1/state?before=${before}`);
  if (!Array.isArray(page.runs) || page.runs.some(run => !Number.isSafeInteger(run.id) || run.id >= before) ||
      (page.hasMore && (!Number.isSafeInteger(page.nextBefore) || page.nextBefore >= before || page.nextBefore < 1)))
    throw new Error("运行记录分页异常。");
  return page;
}

export async function scanDesktopResults({ desk, state, previous, flows }) {
  let page = state;
  const byId = new Map((state.runs || []).map(run => [run.id, run]));
  const cursor = Math.max(0, ...byId.keys());
  const pending = new Set(previous?.pending || []);
  const delivered = { ...(previous?.delivered || {}) };
  const live = [];
  const ready = [];

  if (previous) {
    while (page.hasMore && page.nextBefore > previous.cursor + 1) {
      page = await runPage(desk, page.nextBefore);
      for (const run of page.runs) byId.set(run.id, run);
    }
    for (const run of byId.values()) if (run.id > previous.cursor) pending.add(run.id);
  } else {
    for (const run of byId.values()) if (!terminal.has(run.state)) pending.add(run.id);
  }

  const now = Date.now();
  const firstBaseline = !previous || !Object.hasOwn(previous, "delivered");
  // Establish a notification baseline on first use or migration, then reconcile only recent failures below.
  if (firstBaseline) {
    for (const run of byId.values()) {
      if (terminal.has(run.state)) delivered[String(run.id)] = now;
    }
  }
  const recentTerminal = [...byId.values()]
    .filter(run => terminal.has(run.state) && !pending.has(run.id) && recentRun(run, now));
  let byRun = new Map();
  if (pending.size || recentTerminal.length) {
    const workflows = flows ?? (await desk.platform.snapshot({ all: true, state })).runs;
    for (const flow of workflows) {
      const origin = flow.originAutoloopRun ?? flow.autoloopRun;
      if (!origin) continue;
      byRun.set(origin, flow);
      if (flow.autoloopRun) byRun.set(flow.autoloopRun, flow);
      if (firstBaseline && !terminal.has(flow.state)) pending.add(origin);
    }
  }
  // Runs that ended while Feishu was offline or after the bot was rebound never entered pending.
  const missed = recentTerminal
    .filter(run => firstBaseline
      ? run.state === "failed" || byRun.get(run.id)?.state === "failed"
      : !delivered[String(run.id)])
    .sort((left, right) => right.id - left.id)
    .slice(0, firstBaseline ? 3 : 10);
  for (const run of missed) {
    pending.add(run.id);
    delete delivered[String(run.id)];
  }

  if (!pending.size) return { cursor: Math.max(cursor, previous?.cursor || 0), pending: [], live, ready, delivered };

  const { rules } = await desk.configuration();
  const byRule = new Map(rules.rules.map(rule => [rule.name, rule]));
  const directoryKey = cwd => process.platform === "win32" ? path.normalize(cwd).toLowerCase() : path.normalize(cwd);
  const workspaceNames = new Map(rules.rules.map(feishuWorkspace).filter(workspace => workspace?.cwd)
    .map(workspace => [directoryKey(workspace.cwd), workspace.name]));
  async function getRun(id) {
    if (byId.has(id)) return byId.get(id);
    for (const run of (await runPage(desk, id + 1)).runs) byId.set(run.id, run);
    return byId.get(id);
  }

  const handledOrigins = new Set();
  for (const id of [...pending].sort((left, right) => left - right)) {
    const flow = byRun.get(id);
    // Approval resumes can get a new scheduler number. Their result belongs to the original run.
    if (flow?.originAutoloopRun && flow.originAutoloopRun !== id &&
        (pending.has(flow.originAutoloopRun) || handledOrigins.has(flow.originAutoloopRun))) {
      pending.delete(id);
      delivered[String(id)] = now;
      continue;
    }
    handledOrigins.add(id);
    const original = await getRun(id);
    if (!original) {
      pending.delete(id);
      delivered[String(id)] = now;
      continue;
    }
    const rule = byRule.get(original.rule);
    const agent = rules.agents[original.agent ?? rule?.to];
    const events = original.events || [];
    const fromFeishu = events.some(event => event.source === feishuSource && event.type !== "run.manual");
    const testEvent = events.some(event => event.source === "local" && event.subject?.startsWith("test:") && event.summary === "本机测试事件");
    const testRule = agent?.use === "desk-flow" && agent.command?.includes("--test-id");
    // A test rule may be queued before the workflow writes its first run record.
    if (testRule && !flow && !terminal.has(original.state)) continue;
    if (!original.rule || fromFeishu || testEvent || (testRule && !flow)) {
      pending.delete(id);
      delivered[String(id)] = now;
      continue;
    }
    const current = flow?.autoloopRun && flow.autoloopRun !== id ? await getRun(flow.autoloopRun) : original;
    const result = taskRunResult(current, flow);
    if (!result && !(flow?.hasWorkflow && active.has(flow.state))) continue;
    const record = flow && await desk.platform.runRecord(flow.id).catch(() => null);
    if (flow && !record) continue;
    if (record?.events?.some(event => event.source === feishuSource && event.type !== "run.manual")) {
      pending.delete(id);
      delivered[String(id)] = now;
      continue;
    }
    // A queued or failed resume may not yet have updated the saved workflow's scheduler number.
    if (!flow && agent?.use === "desk-flow" && events.some(event => event.type === "card.answered")) {
      pending.delete(id);
      delivered[String(id)] = now;
      continue;
    }
    const followup = events.find(event => event.source === followupSource && followupId.test(event.subject || ""));
    const cwd = record?.cwd || rule?.cwd;
    // Test approvals have their own cards. Keep the original run pending until its final result.
    const testing = Boolean(record?.testId || flow?.test);
    if (testing && !result) continue;
    if (testing && (result.success || result.incomplete)) {
      // The runtime falls back to a dump of the full state when output is empty.
      const output = record.state?.output;
      result.summary = typeof output === "string" && output.trim() ? output :
        result.incomplete ? "测试已结束，仍有未完成的内容。" : "测试已完成，工作流没有返回正文。";
    }
    const run = {
      id, task: testing ? "工作流测试" : record?.taskName || original.rule, flow, record, testing,
      followupId: record?.followupId || followup?.subject, cwd,
      workspace: cwd ? workspaceNames.get(directoryKey(cwd)) || path.basename(path.resolve(cwd)) : undefined,
      native: current,
    };
    if (result) ready.push({ ...run, ...result });
    else live.push(run);
  }
  return {
    cursor: Math.max(cursor, previous?.cursor || 0), pending: [...pending].sort((a, b) => a - b), live, ready, delivered,
  };
}

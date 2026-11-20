import { feishuSource } from "../shared/feishu.mjs";
import { followupId, followupSource } from "../shared/task-identity.mjs";

const terminal = new Set(["done", "nothing", "failed", "cancelled"]);

export function taskRunResult(run, flow) {
  if (!terminal.has(run?.state)) return null;
  if (run.state === "cancelled" && ["running", "routing"].includes(flow?.state)) return null;
  if (run.state === "cancelled" || flow?.state === "cancelled")
    return { stopped: true, summary: "任务已停止。" };
  if (flow && !["done", "failed"].includes(flow.state)) return null;
  if (run.state === "failed" || flow?.state === "failed")
    return { summary: flow ? "工作流执行失败，请在 Autoloop 查看详情。" : "任务执行失败，请在 Autoloop 查看详情。" };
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

  if (previous && !pending.size) return { cursor: Math.max(cursor, previous.cursor), pending: [], ready };
  const workflows = flows ?? (await desk.platform.snapshot({ all: true, state })).runs;
  const byRun = new Map();
  for (const flow of workflows) {
    const origin = flow.originAutoloopRun ?? flow.autoloopRun;
    if (!origin) continue;
    byRun.set(origin, flow);
    if (flow.autoloopRun) byRun.set(flow.autoloopRun, flow);
    if (!previous && !terminal.has(flow.state)) pending.add(origin);
  }

  if (!pending.size) return { cursor, pending: [], ready };
  const { rules } = await desk.configuration();
  const byRule = new Map(rules.rules.map(rule => [rule.name, rule]));
  async function getRun(id) {
    if (byId.has(id)) return byId.get(id);
    for (const run of (await runPage(desk, id + 1)).runs) byId.set(run.id, run);
    return byId.get(id);
  }

  for (const id of pending) {
    const flow = byRun.get(id);
    // Approval resumes can get a new scheduler number. Their result belongs to the original run.
    if (flow?.originAutoloopRun && flow.originAutoloopRun !== id) {
      pending.delete(id);
      continue;
    }
    const original = await getRun(id);
    if (!original) {
      pending.delete(id);
      continue;
    }
    const rule = byRule.get(original.rule);
    const agent = rules.agents[original.agent ?? rule?.to];
    const events = original.events || [];
    const fromFeishu = events.some(event => event.source === feishuSource && event.type !== "run.manual");
    const testEvent = events.some(event => event.source === "local" && event.subject?.startsWith("test:") && event.summary === "本机测试事件");
    if (!original.rule || fromFeishu || testEvent || (agent?.use === "desk-flow" && agent.command?.includes("--test-id"))) {
      pending.delete(id);
      continue;
    }
    const current = flow?.autoloopRun && flow.autoloopRun !== id ? await getRun(flow.autoloopRun) : original;
    const result = taskRunResult(current, flow);
    if (!result) continue;
    const record = flow && await desk.platform.runRecord(flow.id).catch(() => null);
    if (flow && !record) continue;
    if (record?.testId || record?.events?.some(event => event.source === feishuSource && event.type !== "run.manual")) {
      pending.delete(id);
      continue;
    }
    // A queued or failed resume may not yet have updated the saved workflow's scheduler number.
    if (!flow && agent?.use === "desk-flow" && events.some(event => event.type === "card.answered")) {
      pending.delete(id);
      continue;
    }
    const followup = events.find(event => event.source === followupSource && followupId.test(event.subject || ""));
    ready.push({ id, task: record?.taskName || original.rule, flow, record, followupId: record?.followupId || followup?.subject, cwd: record?.cwd || rule?.cwd, ...result });
  }
  return { cursor: Math.max(cursor, previous?.cursor || 0), pending: [...pending].sort((a, b) => a - b), ready };
}

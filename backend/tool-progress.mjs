const states = {
  routing: "正在分配工作流", queued: "排队中", claimed: "执行中", running: "执行中",
  waiting: "待审核", done: "流程已结束", nothing: "流程已结束", failed: "执行失败", cancelled: "已停止", unknown: "执行状态待确认",
};

function brief(value, limit = 240) {
  return Array.from(String(value ?? "").trim()).slice(0, limit).join("");
}

function elapsed(start, end) {
  const seconds = Math.floor(((Date.parse(end) || Date.now()) - Date.parse(start)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

export function progressLine({ run, title, number, state, startedAt, endedAt, summary }) {
  const label = brief(title || run?.workflow?.name || "任务", 64);
  const status = states[state || run?.status] || "状态待确认";
  const nodeIds = run?.activeNodes?.length ? run.activeNodes : run?.node ? [run.node] : [];
  const nodes = run?.workflow?.nodes || [];
  const names = nodeIds.map(id => nodes.find(node => node.id === id)?.name).filter(Boolean);
  const node = ["执行中", "待审核"].includes(status) && names.length ? brief(names.join("、"), 72) : "";
  const duration = elapsed(startedAt || run?.createdAt, endedAt);
  const info = [number ? `任务 #${number}` : "", label, status, node, duration && `用时 ${duration}`].filter(Boolean).join(" · ");
  const result = ["流程已结束", "执行失败", "已停止"].includes(status) ? brief(summary || run?.error || run?.summary) : "";
  return result ? `${info}\n${result}` : info;
}

export function progressCommand(text) {
  const msg = text.trim().replace(/[。！？!?]+$/u, "")
    .replace(/^(?:(?:请|帮我|请问|现在|当前|这个任务|这个流程)\s*)*/u, "");
  const id = msg.match(/(?:#\s*|任务\s*)(\d+)(?:\s*号)?/u)?.[1];
  const question = msg.replace(/(?:任务\s*)?#?\s*\d+(?:\s*号)?/u, "").trim();
  if (!/^(?:(?:看|查|查询|告诉我)(?:一下|下)?(?:现在|当前|目前)?(?:的)?\s*(?:任务|工作流|执行|运行)?(?:的)?\s*(?:进度|执行状态|运行状态)|(?:任务|工作流|执行|运行)?\s*(?:进度|做到哪(?:里|一[步项])?了?|进展(?:如何|怎么样)?|跑到哪(?:里|一[步项])?了?|还在(?:跑|运行|执行)(?:吗|么)?|(?:跑|执行|完成)(?:完了|完)?(?:没有|了吗|了么|了吗)|现在(?:是在)?做什么))$/u.test(question))
    return null;
  if (!id) return {};
  const number = Number(id);
  return Number.isSafeInteger(number) && number > 0 ? { number } : null;
}

async function runRecord(desk, flow) {
  return flow ? desk.platform.runRecord(flow.id).catch(() => null) : null;
}

export async function recentTaskProgress(desk) {
  const { runs } = await desk.platform.snapshot({ all: true });
  const flow = runs.find(item => ["running", "waiting", "routing"].includes(item.state)) ?? runs[0];
  if (!flow) return "暂无工作流运行记录。";
  const run = await runRecord(desk, flow);
  return progressLine({ run, state: flow.state, number: flow.originAutoloopRun ?? flow.autoloopRun, title: flow.name,
    startedAt: flow.createdAt, endedAt: ["done", "failed", "cancelled"].includes(flow.state) ? flow.updatedAt : null });
}

export async function feishuTaskProgress({ desk, deliveries, sourceKey, number, replyTo }) {
  const tasks = deliveries.filter(item => item.workflow && !item.response);
  const quoted = replyTo && tasks.find(item => item.cardId === replyTo || item.id === replyTo);
  const named = number && tasks.find(item => item.eventId === number);
  const active = tasks.filter(item => !item.doneAt).reverse();
  const candidates = named ? [named] : number ? [] : quoted ? [quoted] : active.length ? active.slice(0, 5) : tasks.slice(-1);
  if (!candidates.length) return number ? `当前私聊没有任务 #${number} 的记录。` : "当前私聊暂无派发任务。";
  const { runs } = await desk.platform.snapshot({ all: true });
  const lines = await Promise.all(candidates.map(async item => {
    const outcome = item.eventId ? await desk.request(`/v1/events/${item.eventId}`, undefined, { sourceKey }).catch(() => null) : null;
    const native = outcome?.runs?.at(-1);
    const flow = runs.find(run => (run.originAutoloopRun ?? run.autoloopRun) === native?.run && native?.run);
    const state = flow?.state || native?.state || (item.doneAt ?
      ({ "失败": "failed", "已停止": "cancelled" }[item.cardStatus] || "done") :
      outcome?.routed?.length === 0 ? "failed" : "queued");
    const run = await runRecord(desk, flow);
    const ended = item.doneAt ? new Date(item.doneAt).toISOString()
      : ["done", "failed", "cancelled"].includes(state) ? flow?.updatedAt : null;
    return progressLine({ run, number: item.eventId, title: item.workflow.name, state,
      startedAt: flow?.createdAt || new Date(item.at).toISOString(),
      endedAt: ended,
      summary: item.cardSummary || flow?.error || flow?.summary || native?.summary });
  }));
  const idle = !number && !quoted && !active.length ? "当前没有运行中或待审核的任务。\n最近一轮\n" : "";
  return idle + lines.join("\n\n");
}

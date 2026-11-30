import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { replaceFile } from "../shared/atomic-file.mjs";
import { historyKey, nativeFinished, workflowFinished, canDeleteNative, canDeleteWorkflow } from "../shared/history.mjs";
import { historyFiles, removeHistoryFiles } from "./history-files.mjs";

export class History {
  constructor(desk) {
    this.desk = desk;
    this.file = path.join(desk.home, "desk/history.json");
    this.pending = Promise.resolve();
  }
  async read() {
    let raw;
    try { raw = await readFile(this.file, "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; raw = '{"version":1,"native":[],"workflow":[]}'; }
    const data = JSON.parse(raw);
    const purgedNative = data.purgedNative ?? [];
    if (data.version !== 1 || ![data.native, data.workflow, purgedNative].every(list => Array.isArray(list) && list.every(item => typeof item === "string"))) throw new Error("历史清理配置无效，请检查 desk/history.json");
    return { ...data, purgedNative, revision: createHash("sha256").update(raw).digest("hex") };
  }
  present(state, platform, history) {
    const native = new Set(history.native), workflow = new Set(history.workflow);
    const flows = platform.runs || [];
    const purged = new Set(history.purgedNative);
    const resultHistory = { ...history, hasHiddenFiles: state ? history.native.some(key => !purged.has(key)) ||
      flows.some(run => workflow.has(historyKey(run)) && canDeleteWorkflow(run, state)) : false };
    const shownFlows = flows.map(run => ({ ...run, canDelete: canDeleteWorkflow(run, state) && !flows.some(sibling => sibling.autoloopRun && sibling.autoloopRun === run.autoloopRun && !canDeleteWorkflow(sibling, state)) }));
    return {
      state: state ? { ...state, runs: state.runs.map(run => ({ ...run, canDelete: canDeleteNative(run, state, flows) })).filter(run => !native.has(historyKey(run)) || !nativeFinished(run)) } : null,
      platform: { ...platform, online: Boolean(state), history: resultHistory, runs: shownFlows.filter(run => !workflow.has(historyKey(run)) || !workflowFinished(run)).slice(0, 100) },
      history: resultHistory,
    };
  }
  async collect() {
    const first = await this.desk.request("/v1/state");
    const runs = new Map(first.runs.map(run => [run.id, run]));
    let page = first, before = Infinity, pages = 0;
    while (page.hasMore) {
      const next = page.nextBefore;
      if (!Number.isSafeInteger(next) || next < 1 || next >= before || ++pages > 10000) throw new Error("运行记录分页异常，尚未清理任何记录");
      before = next;
      page = await this.desk.request(`/v1/state?before=${next}`);
      for (const run of page.runs) if (!runs.has(run.id)) runs.set(run.id, run);
    }
    return { ...first, runs: [...runs.values()] };
  }
  async plan(input, clear) {
    if (!input || (clear ? input.workflowId !== undefined && (typeof input.workflowId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/.test(input.workflowId)) : !["native", "workflow"].includes(input.kind))) throw new Error("历史操作参数无效");
    if (!clear && (typeof input.createdAt !== "string" || (input.kind === "native" ? !Number.isSafeInteger(input.id) || input.id < 1 : typeof input.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/.test(input.id)))) throw new Error("运行记录编号无效");
    const history = await this.read();
    const state = await this.collect();
    const platform = await this.desk.platform.snapshot({ all: true, state });
    const flows = platform.runs;
    const selected = { native: new Set(), workflow: new Set() };
    const purgedNative = new Set(history.purgedNative);
    const addNative = run => {
      if (!canDeleteNative(run, state, flows)) return false;
      if (!purgedNative.has(historyKey(run))) selected.native.add(historyKey(run));
      for (const flow of flows.filter(flow => flow.autoloopRun === run.id)) selected.workflow.add(historyKey(flow));
      return true;
    };
    const addWorkflow = run => {
      if (!canDeleteWorkflow(run, state)) return false;
      const parent = state.runs.find(item => item.id === run.autoloopRun);
      if (parent && !canDeleteNative(parent, state, flows)) return false;
      if (flows.some(flow => flow.autoloopRun && flow.autoloopRun === run.autoloopRun && !canDeleteWorkflow(flow, state))) return false;
      selected.workflow.add(historyKey(run));
      return true;
    };
    if (clear) {
      if (!input.workflowId) for (const run of state.runs) addNative(run);
      for (const run of flows) if (!input.workflowId || run.workflowId === input.workflowId) addWorkflow(run);
    } else {
      const run = (input.kind === "native" ? state.runs : flows).find(run => run.id === input.id && run.createdAt === input.createdAt);
      if (!run) throw new Error("运行记录不存在或已更新，请刷新列表");
      if (!(input.kind === "native" ? addNative(run) : addWorkflow(run))) throw new Error("运行中、排队中或待确认的记录不能删除");
    }
    for (const run of state.runs) {
      if (purgedNative.has(historyKey(run)) || selected.native.has(historyKey(run))) continue;
      const linked = flows.filter(flow => flow.autoloopRun === run.id);
      if (linked.length && linked.every(flow => selected.workflow.has(historyKey(flow))) && canDeleteNative(run, state, flows))
        selected.native.add(historyKey(run));
    }
    const plan = await historyFiles(this.desk, { state, platform, selected });
    const token = createHash("sha256").update(JSON.stringify([
      [...selected.native].sort(), [...selected.workflow].sort(), [...plan.blocked].sort(),
      plan.files.map(file => [file.key, file.dir, file.bytes]).sort(),
      plan.codex.sessions.map(session => [session.id, session.bytes]).sort(),
    ])).digest("hex");
    const nativeKeys = new Map(state.runs.map(run => [run.id, historyKey(run)]));
    const parentKeys = new Map(flows.map(run => [historyKey(run), nativeKeys.get(run.autoloopRun)]));
    return { history, selected, plan, token, parentKeys };
  }

  async preview(input) {
    const { selected, plan, token } = await this.plan(input, input?.clear === true);
    return {
      token,
      count: selected.native.size + selected.workflow.size,
      folders: plan.files.length,
      sessions: plan.codex.sessions.length,
      bytes: plan.files.reduce((total, file) => total + file.bytes, 0) +
        plan.codex.sessions.reduce((total, session) => total + session.bytes, 0),
    };
  }

  mutate(input, clear = false) {
    const operation = this.pending.then(() => this.desk.taskFollowups.queue(async () => {
      const { history, selected, plan, token, parentKeys } = await this.plan(input, clear);
      if (input.token !== undefined && input.token !== token) throw new Error("清理范围已变化，请重新确认");
      if ((await this.read()).revision !== history.revision) throw new Error("历史记录已被其他窗口更新，请重试");
      const result = await removeHistoryFiles(plan);
      for (const key of selected.workflow) {
        if (!result.failed.has(key)) continue;
        const parent = parentKeys.get(key);
        if (parent && selected.native.has(parent)) result.failed.add(parent);
      }
      const live = await this.read();
      const removed = {
        native: [...selected.native].filter(key => !result.failed.has(key) && !live.native.includes(key)),
        workflow: [...selected.workflow].filter(key => !result.failed.has(key) && !live.workflow.includes(key)),
      };
      const purgedNative = [...new Set([...live.purgedNative, ...[...selected.native].filter(key => !result.failed.has(key))])];
      const { failed, ...cleanup } = result;
      cleanup.failed = failed.size;
      if (!removed.native.length && !removed.workflow.length && purgedNative.length === live.purgedNative.length)
        return { history: live, removed, cleanup };
      const content = JSON.stringify({ version: 1, native: [...live.native, ...removed.native],
        workflow: [...live.workflow, ...removed.workflow], purgedNative }, null, 2) + "\n";
      if (content.length > 16000000) throw new Error("历史清理配置过大");
      await mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
        await replaceFile(temporary, this.file, { beforeReplace: async () => { if ((await this.read()).revision !== live.revision) throw new Error("历史记录已被其他窗口更新，请重试"); } });
      } finally { await unlink(temporary).catch(() => {}); }
      return { history: await this.read(), removed, cleanup };
    }));
    this.pending = operation.catch(() => {});
    return operation;
  }
}

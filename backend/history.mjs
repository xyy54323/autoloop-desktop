import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { replaceFile } from "../shared/atomic-file.mjs";
import { historyKey, nativeFinished, workflowFinished, canDeleteNative, canDeleteWorkflow } from "../shared/history.mjs";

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
    if (data.version !== 1 || ![data.native, data.workflow].every(list => Array.isArray(list) && list.every(item => typeof item === "string"))) throw new Error("历史清理配置无效，请检查 desk/history.json");
    return { ...data, revision: createHash("sha256").update(raw).digest("hex") };
  }
  present(state, platform, history) {
    const native = new Set(history.native), workflow = new Set(history.workflow);
    const flows = platform.runs || [];
    const shownFlows = flows.map(run => ({ ...run, canDelete: canDeleteWorkflow(run, state) && !flows.some(sibling => sibling.autoloopRun && sibling.autoloopRun === run.autoloopRun && !canDeleteWorkflow(sibling, state)) }));
    return {
      state: state ? { ...state, runs: state.runs.map(run => ({ ...run, canDelete: canDeleteNative(run, state, flows) })).filter(run => !native.has(historyKey(run)) || !nativeFinished(run)) } : null,
      platform: { ...platform, online: Boolean(state), history, runs: shownFlows.filter(run => !workflow.has(historyKey(run)) || !workflowFinished(run)).slice(0, 100) },
      history,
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
  mutate(input, clear = false) {
    const operation = this.pending.then(async () => {
      if (!input || (clear ? input.workflowId !== undefined && (typeof input.workflowId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/.test(input.workflowId)) : !["native", "workflow"].includes(input.kind))) throw new Error("历史操作参数无效");
      if (!clear && (typeof input.createdAt !== "string" || (input.kind === "native" ? !Number.isSafeInteger(input.id) || input.id < 1 : typeof input.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/.test(input.id)))) throw new Error("运行记录编号无效");
      const history = await this.read();
      const state = await this.collect();
      const platform = await this.desk.platform.snapshot({ all: true, state });
      const flows = platform.runs;
      const native = new Set(history.native), workflow = new Set(history.workflow);
      const selected = { native: new Set(), workflow: new Set() };
      const addNative = run => {
        if (!canDeleteNative(run, state, flows)) return false;
        selected.native.add(historyKey(run));
        for (const flow of flows.filter(flow => flow.autoloopRun === run.id)) selected.workflow.add(historyKey(flow));
        return true;
      };
      const addWorkflow = run => {
        if (!canDeleteWorkflow(run, state)) return false;
        const parent = state.runs.find(item => item.id === run.autoloopRun);
        if (parent && !addNative(parent)) return false;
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
      const removed = { native: [...selected.native].filter(key => !native.has(key)), workflow: [...selected.workflow].filter(key => !workflow.has(key)) };
      removed.native.forEach(key => native.add(key)); removed.workflow.forEach(key => workflow.add(key));
      if (!removed.native.length && !removed.workflow.length) return { history, removed };
      const content = JSON.stringify({ version: 1, native: [...native], workflow: [...workflow] }, null, 2) + "\n";
      if (content.length > 16000000) throw new Error("历史清理配置过大");
      await mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
        await replaceFile(temporary, this.file, { beforeReplace: async () => { if ((await this.read()).revision !== history.revision) throw new Error("历史记录已被其他窗口更新，请重试"); } });
      } finally { await unlink(temporary).catch(() => {}); }
      return { history: await this.read(), removed };
    });
    this.pending = operation.catch(() => {});
    return operation;
  }
}

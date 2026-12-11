import { isWorkflowEnabled } from "../shared/workflow-status.mjs";
import { knownTool, validToolList } from "../shared/tools.mjs";
import { dispatchOf } from "../shared/overview.mjs";
import { feishuSource, feishuDispatchPrefix } from "../shared/feishu.mjs";
import { taskOf } from "../shared/task-identity.mjs";
import { workspaceAccess } from "../shared/workspace-access.mjs";
import { retryCheckpoint } from "../shared/workflow-retry.mjs";
import { readFile, writeFile, mkdir, unlink, readdir, stat, open, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { detectAgents, inspectProgram } from "./external-agents.mjs";
import { initialPlatform } from "./builtin-workflows.mjs";
import { agentStatus, canCallAgent, isConnectedAgent } from "../shared/agents.mjs";
import { replaceFile } from "../shared/atomic-file.mjs";
import { validateWorkflow, generateWorkflowCode, withApprovalComments } from "../shared/workflows.mjs";
import { migrateWorkflowLibrary, workflowGroup, workflowGroups, workflowLibraryChildren, workflowLibraryItem, workflowLibraryMoveError } from "../shared/workflow-library.mjs";
import { resolveWorkflowModules } from "../shared/workflow-modules.mjs";
import { backupConfiguration } from "./config-backups.mjs";
import { readAgentTraces } from "./agent-traces.mjs";
import { experimentDesignId, experimentPlanFile } from "../shared/experiment-design.mjs";
import { experimentDesignWorkflow, prepareExperimentInputs, researchDesignInputs } from "./experiment-design.mjs";
import { experimentExecutionFiles, experimentExecutionFolder, experimentExecutionId } from "../shared/experiment-execution.mjs";
const exec = promisify(execFile);
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const digest = value => createHash("sha256").update(value).digest("hex");
const validId = id => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/.test(id);
const nextLibraryOrder = (data, parentId) => (workflowLibraryChildren(data, parentId).at(-1)?.item.libraryOrder ?? -1) + 1;
const pendingWorkflow = status => status === "running" || status === "routing";

function schedulerDisplay(id, status, runs, pausedRules) {
  if (!pendingWorkflow(status)) return undefined;
  const run = runs.get(id);
  if (run?.state === "claimed" && pausedRules.has(run.rule)) return { status, schedulePaused: true };
  if (run?.state === "queued")
    return { status: pausedRules.has(run.rule) ? "paused" : "queued", error: run.error || "" };
  if (run?.state === "failed") return { status: "failed", error: run.error || "" };
  if (run?.state === "cancelled") return { status: "cancelled", error: "" };
}

function schedulerLookup(state) {
  return [
    new Map((state?.runs || []).map(run => [run.id, run])),
    new Set((state?.lines || []).filter(line => line.paused).map(line => line.name)),
  ];
}

function moduleReferences(workflow) {
  if (!Array.isArray(workflow?.nodes)) return [];
  return new Set(workflow.nodes.filter(node => node.type === "module" && node.moduleId).map(node => node.moduleId));
}

function publishVersion(workflow, previous) {
  const { publishedAt: _current, ...definition } = workflow.modulePorts ? withApprovalComments(workflow) : workflow;
  const { publishedAt, ...oldDefinition } = previous || {};
  if (publishedAt && isDeepStrictEqual(definition, oldDefinition)) return previous;
  const next = Math.max(Date.now(), (Date.parse(publishedAt) || 0) + 1);
  return { ...definition, publishedAt: new Date(next).toISOString() };
}

export class Platform {
  runSummaries = new Map();
  constructor(desk, python) { this.desk = desk; this.directory = path.join(desk.home, "desk"); this.file = path.join(this.directory, "platform.json"); this.pending = Promise.resolve(); this.python = process.env.AUTOLOOP_DESK_PYTHON || python || (existsSync("F:/env/agent-autoloop/Scripts/python.exe") ? "F:/env/agent-autoloop/Scripts/python.exe" : "python"); }
  async read() {
    let raw;
    try { raw = await readFile(this.file, "utf8"); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      const { rules } = await this.desk.configuration();
      raw = JSON.stringify(initialPlatform(rules));
    }
    return { ...migrateWorkflowLibrary(JSON.parse(raw)), revision: digest(raw) };
  }
  update(revision, change) {
    const operation = this.pending.then(async () => {
      const data = await this.read();
      if (revision && data.revision !== revision) throw new Error("设置已更新，请刷新后重试");
      const expected = data.revision;
      await change(data);
      delete data.revision;
      const content = JSON.stringify(data, null, 2) + "\n";
      if (digest(content) === expected) return this.snapshot();
      if (content.length > 4000000) throw new Error("配置过大");
      await mkdir(this.directory, { recursive: true });
      const temporary = path.join(this.directory, `.platform-${randomUUID()}.json`);
      await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
      try {
        if ((await this.read()).revision !== expected) throw new Error("设置被其他窗口修改，请刷新后重试");
        if (existsSync(this.file)) await backupConfiguration(path.join(this.directory, "backups"), await readFile(this.file));
        await replaceFile(temporary, this.file, { beforeReplace: async () => { if ((await this.read()).revision !== expected) throw new Error("设置被其他窗口修改，请刷新后重试"); } });
      } finally { await unlink(temporary).catch(() => {}); }
      return this.snapshot();
    });
    this.pending = operation.catch(() => {}); return operation;
  }
  async snapshot({ all = false, state } = {}) {
    const data = await this.read();
    const directory = path.join(this.directory, "runs");
    const scheduler = schedulerLookup(state);
    const displayRow = row => {
      const display = schedulerDisplay(row.autoloopRun, row.state, ...scheduler);
      return display ? { ...row, display } : row;
    };
    const runs = [];
    const ids = new Set((await readdir(directory).catch(() => [])).filter(validId));
    for (const id of this.runSummaries.keys()) {
      if (!ids.has(id)) this.runSummaries.delete(id);
    }
    for (const id of ids) {
      try {
        const file = path.join(directory, id, "run.json");
        const { ino, size, mtimeNs, ctimeNs } = await stat(file, { bigint: true });
        const stamp = `${ino}:${size}:${mtimeNs}:${ctimeNs}`;
        const cached = this.runSummaries.get(id);
        if (cached?.stamp === stamp && schedulerDisplay(cached.row.autoloopRun, cached.row.state, ...scheduler)?.status !== "cancelled") {
          runs.push(displayRow(cached.row));
          continue;
        }
        const raw = await readFile(file, "utf8");
        let run = JSON.parse(raw);
        const actual = scheduler[0].get(run.autoloopRun);
        if (actual?.state === "cancelled" && pendingWorkflow(run.status)) {
          Object.assign(run, { status: "cancelled", summary: "已停止", updatedAt: actual.finishedAt || new Date().toISOString() });
          const temporary = `${file}.${randomUUID()}.tmp`;
          let newer;
          try {
            await writeFile(temporary, JSON.stringify(run), { flag: "wx", mode: 0o600 });
            await replaceFile(temporary, file, { beforeReplace: async () => {
              const current = await readFile(file, "utf8");
              if (current === raw) return;
              newer = JSON.parse(current);
              throw new Error("运行记录已更新");
            } });
          } catch (error) {
            if (!newer) throw error;
            run = newer;
          } finally { await unlink(temporary).catch(() => {}); }
        }
        const events = run.events?.map(({ source, sourceName, type, subject, detail }) => {
          if (source !== feishuSource) return { source, sourceName, type };
          let message = typeof detail === "string" ? detail : "";
          if (message.startsWith(feishuDispatchPrefix)) {
            try { message = JSON.parse(message.slice(feishuDispatchPrefix.length))?.text || ""; }
            catch { message = ""; }
          }
          return { source, sourceName, type, subject, message: typeof message === "string" ? Array.from(message.trim()).slice(0, 200).join("") : "" };
        });
        const row = { id, workflowId: run.workflowId, name: run.workflow?.name || "分配工作流", state: run.status, createdAt: run.createdAt, updatedAt: run.updatedAt, summary: run.summary || "", error: run.error || "", node: run.node || "", autoloopRun: run.autoloopRun, originAutoloopRun: run.originAutoloopRun, dispatch: dispatchOf(run), hasWorkflow: Boolean(run.workflow), events, taskId: taskOf(run), taskName: run.taskName, workspaceId: run.workspaceId, test: Boolean(run.testId),
          ...(retryCheckpoint(run) && { canRetry: true }) };
        this.runSummaries.set(id, { stamp, row });
        runs.push(displayRow(row));
      } catch {
        // A run directory may be created before its first atomic record.
        this.runSummaries.delete(id);
      }
    }
    return { ...data, agents: data.agents.map(agent => ({ ...agent, ...agentStatus(agent) })), runs: runs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, all ? undefined : 100) };
  }
  scan() {
    return this.update(null, async data => {
      const agents = await detectAgents({ saved: data.agents, node: this.desk.node });
      await Promise.all(agents.map(async agent => {
        if (agent.model) agent.model = await this.checkedAgentModel(agent.id, agent.model, agent.model);
      }));
      data.agents = agents;
    });
  }
  async checkedAgentModel(id, model, previous) {
    if (!model) return "";
    const { models, hasConfiguration, error } = await this.desk.agentModels({ id });
    if (models.some(entry => entry.id === model)) return model;
    return error || !hasConfiguration || models.some(entry => entry.id === previous) ? previous || "" : "";
  }
  reorderAgents(input) {
    return this.update(input.revision, data => {
      if (!Array.isArray(input.ids) || input.ids.length !== data.agents.length || new Set(input.ids).size !== data.agents.length || input.ids.some(id => !data.agents.some(agent => agent.id === id))) throw new Error("Agent 排序列表无效");
      data.agents = input.ids.map(id => data.agents.find(agent => agent.id === id));
    });
  }
  saveExternal(input) {
    return this.update(input.revision, async data => {
      const agent = data.agents.find(entry => entry.id === input.id);
      if (!agent) throw new Error("未知 Agent");
      if (input.access !== undefined && !["read", "edit"].includes(input.access)) throw new Error("请选择只读或工作目录可写权限");
      const timeout = Number(input.timeout);
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 180) throw new Error("超时应为 1–180 分钟");
      if (typeof input.model !== "string" || input.model.length > 200) throw new Error("模型名称无效");
      if (input.program !== agent.program) {
        if (typeof input.program !== "string" || !path.isAbsolute(input.program)) throw new Error("请使用绝对路径");
        const inspected = await inspectProgram(agent.id, input.program, { node: this.desk.node });
        const exists = (await stat(input.program).catch(() => null))?.isFile();
        Object.assign(agent, inspected, { program: input.program, discovered: Boolean(agent.discovered || exists), source: "manual", sourceLabel: "手动指定" });
        if (exists) agent.evidence = [...(agent.evidence || []).filter(item => item.kind !== "manual"), { kind: "manual", path: input.program, label: "手动指定入口" }];
      }
      if (input.enabled && (!canCallAgent(agent) || !agent.launch)) throw new Error("启动入口尚不可调用，请先重新检测或指定可用 CLI");
      const model = await this.checkedAgentModel(agent.id, input.model.trim(), agent.model);
      Object.assign(agent, { enabled: Boolean(input.enabled), access: input.access ?? agent.access, timeout, model });
    });
  }
  saveRouter(input) {
    return this.update(input.revision, data => {
      if (!["ask", "agent"].includes(input.mode)) throw new Error("调度方式无效");
      if (input.mode === "agent" && !data.agents.some(agent => agent.id === input.agentId && isConnectedAgent(agent))) throw new Error("请选择已接入的外部 Agent");
      if (typeof input.instruction !== "string" || input.instruction.length > 20000) throw new Error("调度说明无效");
      const tools = input.tools ?? data.router.tools;
      if (tools !== undefined && !validToolList(tools)) throw new Error("调度工具配置无效");
      data.router = { mode: input.mode, agentId: input.agentId || "", instruction: input.instruction, tools };
    });
  }
  saveTool(input) {
    return this.update(input.revision, data => {
      if (!knownTool(input.id) || typeof input.enabled !== "boolean") throw new Error("工具配置无效");
      data.tools = { ...data.tools, [input.id]: input.enabled };
    });
  }
  saveWorkflow(input) {
    return this.update(input.revision, async data => {
      const before = data.workflows.slice();
      const workflow = structuredClone(input.workflow);
      if (!validId(workflow?.id) || typeof workflow.name !== "string" || workflow.name.length > 120) throw new Error("工作流名称或 ID 无效");
      delete workflow.modules;
      if (JSON.stringify(workflow).length > 1000000) throw new Error("工作流过大");
      const index = data.workflows.findIndex(entry => entry.id === workflow.id);
      const previous = data.workflows[index];
      const resolved = resolveWorkflowModules(workflow, data.workflows);
      if (JSON.stringify(resolved).length > 1000000) throw new Error("工作流及模块快照过大");
      const errors = validateWorkflow(resolved, data.agents);
      if (input.publish && errors.length) throw new Error(errors.join("\n"));
      let ready = false;
      if ((input.publish || isWorkflowEnabled(previous)) && !errors.length) {
        try {
          this.checkName(data, workflow.id, workflow.name);
          if (input.publish || !previous?.published || generateWorkflowCode(resolved) !== generateWorkflowCode(previous.published)) await this.checkWorkflow(resolved, data.agents);
          ready = true;
        } catch (error) {
          if (input.publish) throw error;
          errors.push(error.message);
        }
      }
      const published = ready ? publishVersion(resolved, previous?.published) : previous?.published || null;
      const entry = { id: workflow.id, draft: workflow, enabled: input.publish ? true : isWorkflowEnabled(previous), published, errors, updatedAt: new Date().toISOString() };
      if (previous?.workflowPackage) entry.workflowPackage = previous.workflowPackage;
      if (!ready && previous?.moduleSyncErrors) entry.moduleSyncErrors = previous.moduleSyncErrors;
      const defaultFolder = workflowGroup(workflow);
      entry.folderId = previous?.folderId ?? (data.workflowFolders.some(folder => folder.id === defaultFolder) ? defaultFolder : "");
      entry.libraryOrder = previous?.libraryOrder ?? nextLibraryOrder(data, entry.folderId);
      if (index < 0) data.workflows.push(entry); else data.workflows[index] = entry;
      if (published !== previous?.published && published) await this.syncPublishedModules(data, before, entry.id);
    });
  }
  async syncPublishedModules(data, before, sourceId) {
    const entries = new Map(data.workflows.map(entry => [entry.id, entry]));
    const changed = new Map([[sourceId, true]]);
    const refresh = async id => {
      if (changed.has(id)) return changed.get(id);
      changed.set(id, false);
      const entry = entries.get(id);
      if (!entry?.published) return false;
      let dependencyChanged = false;
      for (const childId of moduleReferences(entry.published)) {
        if (await refresh(childId)) dependencyChanged = true;
      }
      if (!dependencyChanged) return false;

      const workflows = [...entries.values()];
      const candidate = resolveWorkflowModules(entry.published, workflows);
      const errors = validateWorkflow(candidate, data.agents);
      if (JSON.stringify(candidate).length > 1000000) errors.push("工作流及模块快照过大");
      if (!errors.length && generateWorkflowCode(candidate) !== generateWorkflowCode(entry.published)) {
        try { await this.checkWorkflow(candidate, data.agents); }
        catch (error) { errors.push(error.message); }
      }

      const updated = { ...entry };
      if (errors.length) updated.moduleSyncErrors = errors;
      else {
        updated.published = publishVersion(candidate, entry.published);
        delete updated.moduleSyncErrors;
      }
      entries.set(id, updated);
      const publishedChanged = updated.published !== entry.published;
      changed.set(id, publishedChanged);
      return publishedChanged;
    };
    for (const id of entries.keys()) await refresh(id);

    const workflows = [...entries.values()];
    data.workflows = workflows.map(entry => {
      if (entry.id === sourceId || ![...moduleReferences(entry.draft)].some(id => changed.get(id))) return entry;
      const beforeErrors = new Set(validateWorkflow(resolveWorkflowModules(entry.draft, before), data.agents));
      const errors = validateWorkflow(resolveWorkflowModules(entry.draft, workflows), data.agents);
      for (const error of entry.errors || []) if (!beforeErrors.has(error)) errors.push(error);
      return { ...entry, errors: [...new Set(errors)] };
    });
  }
  organizeWorkflows(input) {
    return this.update(input.revision, data => {
      const folders = data.workflowFolders;
      if (input.action === "move" || input.action === "move-folder") {
        const kind = input.action === "move-folder" ? "folder" : "workflow";
        const source = { kind, id: input.id };
        const parentKey = kind === "folder" ? "parentId" : "folderId";
        const folderId = input[parentKey] || "";
        const { anchor, placement } = input;
        const error = workflowLibraryMoveError(data, source, { folderId, anchor, placement });
        if (error) throw new Error(error);
        const item = workflowLibraryItem(data, source);
        if (!anchor && item[parentKey] === folderId) return;
        const siblings = workflowLibraryChildren(data, folderId).map(({ item }) => item).filter(sibling => sibling !== item);
        const index = anchor ? siblings.indexOf(workflowLibraryItem(data, anchor)) + (placement === "after" ? 1 : 0) : siblings.length;
        siblings.splice(index, 0, item);
        item[parentKey] = folderId;
        siblings.forEach((sibling, order) => { sibling.libraryOrder = order; });
        return;
      }
      const folder = input.action !== "create" && folders.find(item => item.id === input.id);
      if (input.action === "delete") {
        if (!folder) throw new Error("文件夹不存在");
        if (folders.some(item => item.parentId === folder.id) || data.workflows.some(item => item.folderId === folder.id))
          throw new Error("请先移出文件夹内的工作流和子文件夹");
        data.workflowFolders = folders.filter(item => item.id !== folder.id);
        return;
      }
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name || name.length > 60) throw new Error("文件夹名称需为 1–60 个字符");
      if (input.action === "rename" && !folder) throw new Error("文件夹不存在");
      if (!["create", "rename"].includes(input.action)) throw new Error("未知文件夹操作");
      const parentId = folder ? folder.parentId : input.parentId || (Object.hasOwn(workflowGroups, input.group) ? input.group : "");
      if (parentId && !folders.some(item => item.id === parentId)) throw new Error("目标文件夹不存在，请刷新列表");
      if (folders.some(item => item !== folder && item.parentId === parentId && item.name.toLowerCase() === name.toLowerCase()))
        throw new Error("此处已有同名文件夹");
      if (folder) folder.name = name;
      else folders.push({ id: randomUUID(), name, parentId, libraryOrder: nextLibraryOrder(data, parentId) });
    });
  }
  checkName(data, id, name) {
    if (typeof name !== "string" || !name.trim() || name.length > 120) throw new Error("名称需为 1–120 个字符");
    if (data.workflows.some(item => item.id !== id && [item.draft.name, item.published?.name].some(value => value?.trim().toLowerCase() === name.trim().toLowerCase()))) throw new Error("工作流名称已存在");
  }
  renameWorkflow(input) {
    return this.update(input.revision, async data => {
      const index = data.workflows.findIndex(item => item.id === input.id);
      const entry = data.workflows[index];
      if (!entry) throw new Error("工作流不存在");
      this.checkName(data, input.id, input.name);
      const before = data.workflows.slice();
      const name = input.name.trim();
      const published = entry.published ? publishVersion({ ...entry.published, name }, entry.published) : null;
      data.workflows[index] = { ...entry, draft: { ...entry.draft, name }, published, updatedAt: new Date().toISOString() };
      if (published && published !== entry.published) await this.syncPublishedModules(data, before, entry.id);
    });
  }
  async setWorkflowEnabled(input) {
    if (typeof input.enabled !== "boolean") throw new Error("启用状态无效");
    if (!input.enabled) return this.update(input.revision, data => {
      const entry = data.workflows.find(item => item.id === input.id);
      if (!entry) throw new Error("工作流不存在");
      entry.enabled = false; entry.updatedAt = new Date().toISOString();
    });
    const data = await this.read();
    const entry = data.workflows.find(item => item.id === input.id);
    if (!entry) throw new Error("工作流不存在");
    return this.saveWorkflow({ revision: input.revision || data.revision, workflow: entry.draft, publish: true });
  }
  async checkWorkflow(workflow, agents) {
    const errors = validateWorkflow(workflow, agents);
    if (errors.length) throw new Error(errors.join("\n"));
    await mkdir(this.directory, { recursive: true });
    const checkFile = path.join(this.directory, `.check-${randomUUID()}.py`);
    try { await writeFile(checkFile, generateWorkflowCode(workflow), { mode: 0o600 }); await exec(this.python, ["-B", "-c", "import sys; from pathlib import Path; from langgraph.graph import StateGraph; compile(Path(sys.argv[1]).read_text(encoding='utf-8'), 'workflow.py', 'exec')", checkFile], { timeout: 15000, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } }); }
    catch (error) { throw new Error(`Python 代码检查失败：${error.stderr || error.message}`); }
    finally { await unlink(checkFile).catch(() => {}); }
  }
  async readTest(id, workflowId) {
    if (!validId(id)) throw new Error("测试编号无效");
    const test = JSON.parse(await readFile(path.join(this.directory, "tests", `${id}.json`), "utf8"));
    if (test.id !== id || test.workflow.id !== workflowId) throw new Error("测试快照与工作流不一致");
    return test;
  }
  async workflowDeletionPreview({ id }) {
    const { rules, revision } = await this.desk.configuration();
    const tasks = rules.rules.filter(rule => this.workflowOf(rule, rules.agents) === id && !this.isTestRule(rule, rules.agents));
    return { taskRevision: revision, tasks: tasks.map(rule => rule.displayName || rule.name) };
  }

  async deleteWorkflow(input) {
    const changedPauses = [];
    const reason = "工作流已删除，请重新选择工作流";
    const control = (name, action, body = {}) => this.desk.request(`/v1/rules/${encodeURIComponent(name)}/${action}`, body);
    try {
      return await this.update(input.revision, async data => {
        if (!validId(input.id) || !data.workflows.some(entry => entry.id === input.id)) throw new Error("工作流不存在，请刷新列表");
        const parents = data.workflows.filter(entry => entry.id !== input.id &&
          [entry.draft, entry.published].some(workflow => workflow?.nodes?.some(node => node.type === "module" && node.moduleId === input.id)));
        if (parents.length) throw new Error(`工作流仍被模块引用：${parents.map(entry => entry.draft.name).slice(0, 3).join("、")}`);
        const { rules, revision } = await this.desk.configuration();
        const linked = rules.rules.filter(rule => this.workflowOf(rule, rules.agents) === input.id);
        const references = linked.filter(rule => !this.isTestRule(rule, rules.agents));
        if (references.length && input.taskRevision !== revision)
          throw new Error(`工作流仍被任务引用：${references.map(rule => rule.displayName || rule.name).slice(0, 3).join("、")}。请刷新并确认暂停这些任务。`);
        if ((await this.snapshot({ all: true })).runs.some(run => run.workflowId === input.id && ["running", "waiting", "routing"].includes(run.state))) throw new Error("工作流仍在运行或等待确认");
        const tests = new Set(linked.filter(rule => this.isTestRule(rule, rules.agents)).map(rule => rule.name));
        if (linked.length) {
          const names = new Set(linked.map(rule => rule.name));
          const assertIdle = state => {
            if (state.runs.some(run => names.has(run.rule) && ["queued", "claimed", "unknown"].includes(run.state)) ||
                state.cards.some(card => names.has(card.rule)))
              throw new Error(references.length ? "引用此工作流的任务仍在运行或等待确认" : "测试仍在运行或等待确认");
          };
          const state = await this.desk.request("/v1/state");
          assertIdle(state);
          const lines = new Map(state.lines.map(line => [line.name, line]));
          for (const rule of references) {
            const line = lines.get(rule.name);
            if (!line) throw new Error("调度服务尚未载入引用任务，请稍后重试");
            const previous = line.paused;
            if (previous && !previous.until) continue;
            const result = await control(rule.name, "pause", { reason });
            if (result.changed) changedPauses.push({ name: rule.name, previous });
          }
          if (changedPauses.length) assertIdle(await this.desk.request("/v1/state"));
          if ((await this.desk.configuration()).revision !== revision)
            throw new Error("任务配置已更新，请重新确认删除");
        }
        if (tests.size) {
          await this.desk.mutate(revision, stored => {
            const agents = new Set(stored.rules.filter(rule => tests.has(rule.name)).map(rule => rule.to));
            stored.rules = stored.rules.filter(rule => !tests.has(rule.name));
            for (const id of agents) if (!stored.rules.some(rule => rule.to === id)) delete stored.agents[id];
          });
        }
        data.workflows = data.workflows.filter(entry => entry.id !== input.id);
      });
    } catch (error) {
      if (changedPauses.length && (await this.read()).workflows.some(entry => entry.id === input.id)) {
        const state = await this.desk.request("/v1/state").catch(() => null);
        const restored = await Promise.allSettled(changedPauses.map(async ({ name, previous }) => {
          if (!state) throw new Error("调度服务不可用");
          const paused = state.lines.find(line => line.name === name)?.paused;
          if (paused?.reason !== reason || paused.until) return;
          if (previous && Date.parse(previous.until) > Date.now())
            await control(name, "pause", { reason: previous.reason, until: previous.until });
          else await control(name, "resume");
        }));
        if (restored.some(result => result.status === "rejected"))
          throw new Error(error.message + "。部分任务暂停状态恢复失败，请在任务页检查。", { cause: error });
      }
      throw error;
    }
  }
  isTestRule(rule, agents) { const agent = agents[rule.to]; return agent?.use === "desk-flow" && Boolean(agent.command?.includes("--workflow") && agent.command?.includes("--test-id")); }
  workflowOf(rule, agents) { const command = agents[rule.to]?.command || []; const position = command.indexOf("--workflow"); return position < 0 ? null : command[position + 1]; }
  stateOf(rule, agents) { const command = agents[rule?.to]?.command || []; const index = command.indexOf("--state"); try { return index < 0 ? {} : JSON.parse(command[index + 1]); } catch { return {}; } }
  workspaceAccessOf(rule, agents) {
    const agent = agents[rule?.to];
    const index = agent?.use === "desk-flow" ? agent.command?.indexOf("--workspace-access") : -1;
    return index >= 0 ? workspaceAccess(agent.command[index + 1]) : undefined;
  }
  async ensureBridge() {
    const dir = path.join(this.desk.home, "plugins/desk-flow"); await mkdir(dir, { recursive: true });
    const source = `export default { command: turn => [...turn.command, "--context", turn.contextFile, "--session", turn.resume ?? turn.session, "--cwd", turn.cwd, "--prompt", turn.prompt], read(stdout, code, stderr) { let session, final; for(const line of stdout.split("\\n")){ try { const event=JSON.parse(line); if(event.type==="session") session=event.sessionId; if(event.type==="final") final=event; } catch {} } const known = session ? {session, started:true} : {}; if(final) return {...known, finished:true, ...(final.error ? {error:final.error} : {text:final.text}), ...(final.usage ? {usage:final.usage} : {})}; if(code!==null) return {...known,error:stderr.trim().slice(-3000)||"工作流执行未返回结果"}; return known; } };\n`;
    await writeFile(path.join(dir, "agent.ts"), source, "utf8");
  }
  bridgeAgent(workflowId, worker, instruction, initialState = {}, testId = null, access) {
    const command = [this.desk.node, path.join(project, "runtime/runner.mjs"), "--home", this.desk.home,
      "--core", this.desk.root, "--python", this.python, "--workflow", workflowId, "--input", instruction,
      "--state", JSON.stringify(initialState), ...(testId ? ["--test-id", testId] : []),
      ...(access ? ["--workspace-access", access] : [])];
    return { name: workflowId === "auto" ? "工作流调度器" : "LangGraph 工作流", use: "desk-flow", worker, access: "read", timeout: 180, command };
  }
  async relocateBridge(previousHome = this.desk.home) {
    const { rules, revision } = await this.desk.configuration();
    const prefix = this.bridgeAgent("auto", "", "").command.slice(0, 8);
    const managed = Object.entries(rules.agents).filter(([id, agent]) => {
      const command = agent.command;
      return (id.startsWith("desk-task-") || id.startsWith("desk-followup-")) && agent.use === "desk-flow" &&
        command?.[2] === "--home" && [this.desk.home, previousHome].includes(command[3]) &&
        command[4] === "--core" && command[6] === "--python" && command[8] === "--workflow" &&
        prefix.some((value, index) => value !== command[index]);
    });
    if (!managed.length) return;
    await this.ensureBridge();
    await this.desk.mutate(revision, draft => {
      for (const [id, agent] of managed) draft.agents[id].command = [...prefix, ...agent.command.slice(8)];
    });
  }
  async runWorkflow(input, { runName } = {}) {
    const data = await this.read();
    const entry = data.workflows.find(workflow => workflow.id === input.id);
    const testing = input.test === true;
    if (!entry || (!testing && !isWorkflowEnabled(entry))) throw new Error("请先启用工作流");
    const workflow = testing ? resolveWorkflowModules(entry.draft, data.workflows) : entry.published;
    const executing = input.id === experimentExecutionId;
    const cwd = executing ? input.cwd : input.cwd || workflow.cwd;
    if (!path.isAbsolute(cwd || "") || !(await stat(cwd).catch(() => null))?.isDirectory()) throw new Error("请选择工作目录");
    let initialState = input.initialState || {};
    if (executing) {
      const name = typeof initialState.plan_file === "string" && initialState.plan_file.trim();
      if (!name || !/\.(md|markdown)$/i.test(name)) throw new Error("请选择 Markdown 格式的实验方案文件。");
      const plan = await realpath(path.resolve(cwd, name)).catch(() => null);
      if (!plan || !(await stat(plan).catch(() => null))?.isFile()) throw new Error("实验方案文件不存在。");
      initialState = { plan_file: plan, plan_sha256: digest(await readFile(plan)) };
    }
    let testId;
    if (testing) {
      await this.checkWorkflow(workflow, data.agents);
      testId = randomUUID();
      await mkdir(path.join(this.directory, "tests"), { recursive: true });
      await writeFile(path.join(this.directory, "tests", `${testId}.json`), JSON.stringify({ id: testId, workflow, agents: data.agents, router: data.router }), { flag: "wx", mode: 0o600 });
    }
    const { rules, revision } = await this.desk.configuration();
    const agent = Object.entries(rules.agents).find(([, agent]) => agent.worker)?.[0];
    const name = runName || `${testing ? "测试" : "工作流"} · ${workflow.name} · ${input.id.slice(0, 6)}`;
    const existing = testing ? rules.rules.find(rule => this.workflowOf(rule, rules.agents) === input.id && rules.agents[rule.to]?.command?.includes("--test-id")) : rules.rules.find(rule => rule.name === name);
    await this.desk.saveTask({ revision, originalName: existing?.name, name, agent, cwd, prompt: input.input || "运行此工作流", initialState, schedule: "manual", resume: false, workflowId: input.id, ...(testId && { testId }) });
    return this.desk.taskAction({ name, action: "run" });
  }
  async experimentDesignInputs({ id }) {
    const run = await this.runRecord(id);
    return { workspace: run.cwd, ideas: researchDesignInputs(run) };
  }
  async startExperimentDesign(input) {
    const run = await this.runRecord(input.id);
    const report = await this.resultFile({ id: input.id, name: "研究结论.md" });
    const initialState = await prepareExperimentInputs(run, report, input);
    const data = await this.read();
    if (!data.workflows.some(entry => entry.id === experimentDesignId)) {
      const candidates = data.agents.filter(isConnectedAgent);
      const preferredId = run.workflow?.nodes?.find(node => node.type === "agent")?.agentId;
      const agent = candidates.find(item => item.id === preferredId) || candidates.find(item => item.id === "codex") || candidates[0];
      if (!agent) throw new Error("请先接入一个可用 Agent。");
      const workflow = experimentDesignWorkflow(agent.id);
      await this.checkWorkflow(workflow, data.agents);
      await this.update(null, current => {
        if (current.workflows.some(entry => entry.id === experimentDesignId)) return;
        current.workflows.push({ id: experimentDesignId, draft: workflow, published: publishVersion(workflow),
          enabled: true, errors: [], updatedAt: workflow.createdAt });
      });
    }
    const runName = "实验设计 · " + input.id.slice(0, 6) + " · " + randomUUID().slice(0, 8);
    return this.runWorkflow({
      id: experimentDesignId, cwd: run.cwd, input: "根据已确认的研究材料设计实验方案。", initialState,
    }, { runName });
  }
  async code(input) { const data = await this.read(); const entry = data.workflows.find(workflow => workflow.id === input.id); if (!entry) throw new Error("工作流不存在"); return generateWorkflowCode(resolveWorkflowModules(entry.draft, data.workflows)); }
  async runRecord(id) {
    if (!validId(id)) throw new Error("运行编号无效");
    return JSON.parse(await readFile(path.join(this.directory, "runs", id, "run.json"), "utf8"));
  }
  async resultFile({ id, name }) {
    const run = await this.runRecord(id);
    const experiment = run.workflowId === experimentDesignId;
    const execution = run.workflowId === experimentExecutionId;
    const folder = execution ? experimentExecutionFolder : experiment ? "实验设计" : "文献研究";
    const allowed = execution ? experimentExecutionFiles :
      experiment ? [experimentPlanFile] : ["研究结论.md", "逐篇论文分析.md", "新颖性核查.md", "论文与译稿清单.md"];
    if (run.status !== "done" || !allowed.includes(name) || !Array.isArray(run.state?.report_files) ||
        !run.state.report_files.includes(name) || !path.isAbsolute(run.cwd || ""))
      throw new Error("找不到这份运行结果文件。");
    const fallbackWorkspace = path.join(this.directory, "paper-analysis-workspace");
    const cwd = await realpath(run.cwd);
    const base = !execution && !experiment && cwd === await realpath(fallbackWorkspace).catch(() => null) ? path.dirname(this.directory) : cwd;
    const expected = path.join(await realpath(base), folder, id, name);
    const file = await realpath(expected).catch(() => null);
    if (!file || file !== expected || !(await stat(file)).isFile())
      throw new Error("结果文件已移走或不可访问。");
    return file;
  }
  async runDetail(input) {
    const run = await this.runRecord(input.id);
    const scheduler = pendingWorkflow(run.status) && run.autoloopRun
      ? this.desk.request("/v1/state").catch(() => null)
      : null;
    const dir = path.join(this.directory, "runs", input.id);
    let source = "";
    const handle = await open(path.join(dir, "events.jsonl"), "r").catch(() => null);
    if (handle) { try { const { size } = await handle.stat(); const buffer = Buffer.alloc(Math.min(size, 1000000)); const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length)); source = buffer.subarray(0, bytesRead).toString("utf8"); } finally { await handle.close(); } }
    const events = source.trim().split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean).slice(-300);
    const traces = await readAgentTraces(dir);
    const display = schedulerDisplay(run.autoloopRun, run.status, ...schedulerLookup(await scheduler));
    return { ...run, events, traces, ...(display && { display }) };
  }
  async checkpoints(input) {
    if (!validId(input.id) || (input.before !== undefined && !validId(input.before))) throw new Error("检查点编号无效");
    const directory = path.join(this.directory, "runs", input.id);
    const { stdout } = await exec(this.python, ["-B", path.join(project, "runtime/read_checkpoints.py"), directory, input.before || ""], { windowsHide: true, timeout: 15000, maxBuffer: 16000000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    return JSON.parse(stdout);
  }
  async runtimeStatus() {
    try { const { stdout } = await exec(this.python, ["-B", "-c", "import importlib.metadata; print(importlib.metadata.version('langgraph'))"], { windowsHide: true, timeout: 15000 }); return { available: true, version: stdout.trim(), python: this.python }; }
    catch { return { available: false, version: "", python: this.python }; }
  }
}

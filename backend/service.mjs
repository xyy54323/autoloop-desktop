import { isWorkflowEnabled } from "../shared/workflow-status.mjs";
import {
  readFile,
  writeFile,
  mkdir,
  unlink,
  stat,
  readdir,
  open,
} from "node:fs/promises";
import { projectTool } from "./runtime-paths.mjs";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import path from "node:path";
import { approvalCommentLimit } from "../shared/approval-card.mjs";
import { fileURLToPath } from "node:url";
import { scheduleCron } from "../shared/schedule.mjs";
import { eventTrigger, eventType, matchesEventType, sameEventTrigger, taskEventWhen } from "../shared/task-events.mjs";
import { feishuEvent, feishuSource, feishuWorkspace, feishuWorkspaceEvent, feishuWorkspaceId, feishuWorkspaceTitle } from "../shared/feishu.mjs";
import { Platform } from "./platform.mjs";
import { TaskFollowups } from "./task-followups.mjs";
import { followupSource, followupRule } from "../shared/task-identity.mjs";
import { workspaceAccess } from "../shared/workspace-access.mjs";
import { readAgentModels } from "./agent-models.mjs";
import { History } from "./history.mjs";
import { pendingWorkflowApproval, waitingSession, workflowApprovalText } from "./workflow-approval.mjs";
import { backupConfiguration } from "./config-backups.mjs";
import { replaceFile } from "../shared/atomic-file.mjs";
import { listWorkspaces, removeLocalWorkspace, saveLocalWorkspace, workspaceDirectory } from "./workspaces.mjs";
import { listReferenceConversations, ruleConversation, validConversationReference } from "../runtime/reference-conversations.mjs";

const exec = promisify(execFile);
const hash = (text) => createHash("sha256").update(text).digest("hex");
const active = (run) => ["queued", "claimed", "unknown"].includes(run.state);
const text = (value, label, limit = 50000) => {
  if (typeof value !== "string" || !value.trim() || value.length > limit)
    throw new Error(`${label}不能为空，且不能超过 ${limit} 字。`);
  return value.trim();
};
const integer = (value, label, max = 180) => {
  const result = Number(value);
  if (!Number.isInteger(result) || result < 1 || result > max)
    throw new Error(`${label}应为 1–${max} 的整数。`);
  return result;
};
const runId = (value) => integer(value, "记录编号", Number.MAX_SAFE_INTEGER);

async function tailFile(file, limit = 512000) {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(limit, size));
    const { bytesRead } = await handle.read(
      buffer,
      0,
      buffer.length,
      Math.max(0, size - limit),
    );
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

export class DeskService {
  constructor(options = {}) {
    this.home = options.home ?? path.join(homedir(), ".agent-autoloop");
    this.root = options.root ?? path.join(this.home, "app");
    this.node = options.node ?? (process.versions.electron
      ? projectTool("env/node/node.exe", "node") : process.execPath);
    this.fetch = options.fetch ?? globalThis.fetch;
    this.validator =
      options.validate ??
      ((file) =>
        exec(
          this.node,
          [
            path.join(
              path.dirname(fileURLToPath(import.meta.url)),
              "validate-rules.mjs",
            ),
            file,
            this.root,
          ],
          { windowsHide: true, timeout: 15000 },
        ).catch((error) => {
          throw new Error(error.stderr?.trim() || "配置校验失败。");
        }));
    this.pending = Promise.resolve();
    this.platform = new Platform(this, options.python);
    this.taskFollowups = new TaskFollowups(this);
    this.history = new History(this);
  }

  async configuration() {
    const raw = await readFile(path.join(this.home, "rules.json"), "utf8");
    return { rules: JSON.parse(raw), revision: hash(raw), raw };
  }

  async request(route, body, { source, sourceKey } = {}) {
    // The credential stays in the main process; the renderer receives only application data.
    const config = JSON.parse(
      await readFile(path.join(this.home, "config.json"), "utf8"),
    );
    const address = new URL(config.url);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(address.hostname) ||
      address.protocol !== "http:"
    )
      throw new Error("只连接本机 Autoloop 服务。");
    const token = sourceKey ?? (source === undefined ? config.owner : config.source?.name === source && config.source.key);
    if (!token) throw new Error("本机没有这个事件来源的密钥。");
    const response = await this.fetch(new URL(route, address), {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    const data = await response.json();
    if (!response.ok)
      throw new Error(
        typeof data.error === "string"
          ? data.error
          : data.error?.message || `服务返回 ${response.status}`,
      );
    return data;
  }

  async editStatus(input) {
    const { rules, revision } = await this.configuration();
    if (input.kind === "task") {
      const rule = rules.rules.find(rule => rule.name === input.name);
      return { revision, target: rule ? this.taskSettings(rule, rules.agents) : null };
    }
    if (input.kind === "agent") {
      const agent = rules.agents[input.id];
      const config = JSON.parse(await readFile(path.join(this.home, "config.json"), "utf8"));
      return { revision, target: agent ? { id: input.id, name: agent.name, use: agent.use, access: agent.access ?? "edit", timeout: agent.timeout ?? 180, maxActive: agent.maxActive ?? config.worker?.capacity ?? 2 } : null };
    }
    throw new Error("编辑类型无效");
  }

  async snapshot(before) {
    const { rules, revision } = await this.configuration();
    const localConfig = JSON.parse(
      await readFile(path.join(this.home, "config.json"), "utf8"),
    );
    const capacity = localConfig.worker?.capacity ?? 2;
    let state = null;
    let connectionError = null;
    try {
      state = await this.request(
        `/v1/state${before ? `?before=${runId(before)}` : ""}`,
      );
    } catch (error) {
      connectionError =
        error.cause?.code === "ECONNREFUSED" ? "调度服务未启动" : error.message;
    }
    if (state?.cards?.length) {
      const cards = await Promise.all(state.cards.map(async card => ({
        ...card, text: workflowApprovalText(await pendingWorkflowApproval(this.platform, card), card.text),
      })));
      state = { ...state, cards };
    }
    const platform = await this.platform.snapshot({ all: true, state });
    const history = await this.history.read();
    let visible = this.history.present(state, platform, history);
    let cursor = before || Infinity;
    while (visible.state?.hasMore && !visible.state.runs.length) {
      const next = visible.state.nextBefore;
      if (!Number.isSafeInteger(next) || next < 1 || next >= cursor) throw new Error("运行记录分页异常");
      cursor = next;
      const page = await this.request(`/v1/state?before=${next}`);
      visible = this.history.present({ ...state, runs: page.runs, hasMore: page.hasMore, nextBefore: page.nextBefore }, platform, history);
    }
    return {
      revision,
      tasks: rules.rules.filter(rule => !this.platform.isTestRule(rule, rules.agents) && !feishuWorkspace(rule) && !followupRule(rule)).map(rule => this.taskSettings(rule, rules.agents)),
      agents: Object.entries(rules.agents).map(([id, agent]) => ({
        id,
        name: agent.name,
        use: agent.use,
        access: agent.access ?? "edit",
        timeout: agent.timeout ?? 180,
        maxActive: agent.maxActive ?? capacity,
      })),
      timezone: rules.timezone ?? "Asia/Shanghai",
      eventSources: Object.entries({ local: { name: "本机测试" }, ...rules.sources })
        .filter(([id]) => id !== "schedule" && id !== followupSource)
        .map(([id, source]) => ({ id, name: id === "local" ? "本机测试" : source.name || id })),
      testEventSource: localConfig.source?.key ? localConfig.source.name : null,
      state: visible.state,
      history: visible.history,
      connectionError,
      platform: visible.platform,
    };
  }

  taskSettings(rule, agents) {
    const access = this.platform.workspaceAccessOf(rule, agents);
    const referenceConversation = ruleConversation(rule, agents);
    return { ...rule, workflowId: this.platform.workflowOf(rule, agents), ...(access && { workspaceAccess: access }),
      ...(referenceConversation && { referenceConversation }) };
  }

  mutate(revision, change) {
    const operation = this.pending.then(async () => {
      const current = await this.configuration();
      if (revision !== current.revision)
        throw new Error("配置已在其他窗口更新，请刷新后再保存。");
      await change(current.rules);
      const content = JSON.stringify(current.rules, null, 2) + "\n";
      const draft = path.join(this.home, `.rules-${randomUUID()}.json`);
      try {
        await writeFile(draft, content, { flag: "wx", mode: 0o600 });
        await this.validator(draft);
        // Recheck after validation so a slower validator cannot overwrite an external edit.
        if ((await this.configuration()).revision !== revision)
          throw new Error("配置已被修改，请刷新后重试。");
        await backupConfiguration(path.join(this.home, "backups", "desk"), current.raw);
        await replaceFile(draft, path.join(this.home, "rules.json"), { beforeReplace: async () => { if ((await this.configuration()).revision !== revision) throw new Error("配置已被修改，请刷新后重试。"); } });
      } finally {
        await unlink(draft).catch(() => {});
      }
      return this.snapshot();
    });
    this.pending = operation.catch(() => {});
    return operation;
  }

  saveTask(input, { workspace } = {}) {
    return this.mutate(input.revision, async (rules) => {
      const name = text(input.name, "任务名称", 100);
      const existing = rules.rules.find(
        (rule) => rule.name === input.originalName,
      );
      if (input.originalName && !existing)
        throw new Error("任务已被删除，请刷新。");
      if (rules.rules.some(rule => rule !== existing && ((rule.displayName || rule.name) === name || workspace && rule.name === name)))
        throw new Error("任务名称已存在。");
      // Pauses, active runs and schedules all refer to the original rule name.
      let ruleName = workspace ? name : existing?.name || name;
      if (!existing && !workspace && rules.rules.some(rule => rule.name === ruleName))
        ruleName = `desk-task-${randomUUID()}`;
      const named = { ...existing, name: ruleName };
      if (name === ruleName) delete named.displayName;
      else named.displayName = name;
      if (input.renameOnly && existing && !workspace) {
        rules.rules[rules.rules.indexOf(existing)] = named;
        return;
      }
      if (!input.workflowId && !Object.hasOwn(rules.agents, input.agent))
        throw new Error("请选择有效的智能体。");
      const folder = text(input.cwd, "工作目录", 2000);
      const cwd =
        folder.startsWith("~/") || folder.startsWith("~\\")
          ? path.join(homedir(), folder.slice(2))
          : folder;
      if (
        !path.isAbsolute(cwd) ||
        !(await stat(cwd).catch(() => null))?.isDirectory()
      )
        throw new Error("工作目录不存在，请选择已有文件夹。");
      const prompt = text(input.prompt, "任务内容");
      if (input.workspaceAccess !== undefined && !workspaceAccess(input.workspaceAccess))
        throw new Error("请选择有效的工作区权限。");
      const reference = input.referenceConversation ?? (existing?.cwd === cwd ? ruleConversation(existing, rules.agents) : "");
      if (reference !== "" && (!input.workflowId || input.testId || !validConversationReference(reference)))
        throw new Error("请选择有效的参考对话。");
      let to = input.agent;
      if (input.workflowId) {
        const platform = await this.platform.read();
        if (input.testId) {
          if (input.workflowId === "auto" || input.schedule !== "manual" || input.resume) throw new Error("测试只能手动执行指定流程");
          await this.platform.readTest(input.testId, input.workflowId);
        } else if (input.workflowId !== "auto" && !platform.workflows.some(entry => entry.id === input.workflowId && isWorkflowEnabled(entry))) throw new Error("请选择已启用的工作流");
        if (!workspace && input.workflowId === "auto" && !platform.workflows.some(isWorkflowEnabled)) throw new Error("请先创建并启用至少一个工作流");
        await this.platform.ensureBridge();
        const worker = rules.agents[input.agent]?.worker || await this.localWorker();
        to = `desk-task-${hash(workspace || ruleName).slice(0, 16)}`;
        const initialState = input.initialState || (existing && this.platform.workflowOf(existing, rules.agents) === input.workflowId ? this.platform.stateOf(existing, rules.agents) : {});
        if (!input.initialState) delete initialState.input;
        const access = input.workspaceAccess ?? this.platform.workspaceAccessOf(existing, rules.agents);
        rules.agents[to] = this.platform.bridgeAgent(input.workflowId, worker, prompt, initialState, input.testId, access);
        if (reference) rules.agents[to].command.push("--reference-conversation", reference);
      }
      let when;
      const previousTrigger = eventTrigger(existing?.when);
      if (input.schedule === "event") {
        if (input.eventSource === followupSource) throw new Error("这个事件来源由系统管理。");
        if (!input.workflowId && !previousTrigger) throw new Error("请选择事件要启动的工作流。");
        const unchanged = previousTrigger?.source === input.eventSource
          && previousTrigger?.types.join(", ") === input.eventTypes;
        when = input.eventSource === feishuSource
          ? { source: feishuSource, types: [workspace ? feishuWorkspaceEvent(workspace) : feishuEvent] }
          : unchanged ? existing.when : taskEventWhen(input);
        if (when.source !== "local" && !Object.hasOwn(rules.sources, when.source)) throw new Error("这个事件来源尚未接入。");
      } else {
        const cron = scheduleCron(input);
        when = cron === null
          ? !input.testId && existing?.when?.source && !previousTrigger
            ? existing.when
            : { source: "local", types: [`desk.${randomUUID().slice(0, 8)}`] }
          : { cron };
      }
      const value = {
        ...named,
        when,
        to,
        cwd,
        prompt,
        resume: input.workflowId ? false : Boolean(input.resume),
      };
      // Feishu messages each carry their own subject and must have separate replies.
      if (when.source === feishuSource && !value.parallel) value.parallel = 1;
      if (when.source === "local" && !rules.sources.local)
        rules.sources.local = { name: "本机" };
      if (existing) rules.rules[rules.rules.indexOf(existing)] = value;
      else rules.rules.push(value);
    });
  }

  async localWorker() {
    const config = JSON.parse(await readFile(path.join(this.home, "config.json"), "utf8"));
    if (!config.worker?.name) throw new Error("没有本机接单程序");
    return config.worker.name;
  }

  async feishuWorkspaces() {
    const { rules } = await this.configuration();
    return rules.rules.flatMap(rule => {
      const workspace = feishuWorkspace(rule);
      if (!workspace) return [];
      const access = this.platform.workspaceAccessOf(rule, rules.agents);
      return [{ ...workspace, ...(access && { workspaceAccess: access }) }];
    });
  }

  listWorkspaces() { return listWorkspaces(this); }
  saveLocalWorkspace(input) { return saveLocalWorkspace(this, input); }
  removeLocalWorkspace(input) { return removeLocalWorkspace(this, input); }
  async workspaceFolder({ id, feishu }) {
    const { workspaces } = await this.listWorkspaces();
    const entry = workspaces.find(item => item.id === id && item.feishu === feishu);
    if (!entry) throw new Error("工作区已移除，请刷新。");
    return workspaceDirectory(entry.cwd);
  }

  async saveFeishuWorkspace(input) {
    const { rules, revision } = await this.configuration();
    const entries = rules.rules.map(feishuWorkspace).filter(Boolean);
    const existing = entries.find(item => item.id === input.id);
    if (input.id && !existing) throw new Error("工作区已删除，请刷新。");
    if (input.expected && (input.expected.name !== existing?.name || input.expected.cwd !== existing?.cwd))
      throw new Error("工作区已变化，请刷新后重试。");
    if (!existing && entries.length >= 20) throw new Error("飞书最多配置 20 个工作区。");
    const name = text(input.name, "工作区名称", 40);
    if (/[\r\n]/.test(name)) throw new Error("工作区名称须为一行。");
    if (existing && (existing.name !== name || existing.cwd !== input.cwd)) await this.checkTaskIdle(existing.ruleName);
    await this.saveTask({
      revision, originalName: existing?.ruleName, name: feishuWorkspaceTitle + name, cwd: input.cwd,
      prompt: "处理用户从飞书发来的任务。", workflowId: "auto", schedule: "event",
      eventSource: feishuSource, workspaceAccess: input.workspaceAccess,
    }, { workspace: existing?.id || randomUUID() });
    return this.feishuWorkspaces();
  }

  async deleteFeishuWorkspace(input) {
    if (!feishuWorkspaceId.test(input.id || "")) throw new Error("工作区编号无效。");
    const { rules, revision } = await this.configuration();
    const target = rules.rules.find(rule => feishuWorkspace(rule)?.id === input.id);
    if (!target) throw new Error("工作区已删除，请刷新。");
    if (input.expected && (input.expected.name !== feishuWorkspace(target).name || input.expected.cwd !== target.cwd))
      throw new Error("工作区已变化，请刷新后重试。");
    await this.mutate(revision, async draft => {
      await this.checkTaskIdle(target.name);
      draft.rules = draft.rules.filter(rule => rule.name !== target.name);
      if (!draft.rules.some(rule => rule.to === target.to)) delete draft.agents[target.to];
    });
    return this.feishuWorkspaces();
  }

  continueTask({ taskId, text, requestId }) {
    if (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/.test(requestId)) throw new Error("续接请求编号无效");
    return this.taskFollowups.enqueue({ id: hash(`desktop:${requestId}`).slice(0, 40), taskId, text });
  }

  retryWorkflow({ id, checkpointId, latest }) {
    return this.taskFollowups.enqueueRetry({ runId: id, checkpointId, latest });
  }

  createFeishuSourceKey() {
    return this.createDesktopSourceKey(feishuSource);
  }

  async createDesktopSourceKey(source) {
    if (![feishuSource, followupSource].includes(source)) throw new Error("本机事件来源无效");
    try {
      const { stdout } = await exec(this.node, [path.join(this.root, "bin/agent-autoloop.ts"), "key", "new", "source", source], {
        env: { ...process.env, AGENT_AUTOLOOP_HOME: this.home, ELECTRON_RUN_AS_NODE: "1" },
        windowsHide: true, timeout: 10000, maxBuffer: 8192,
      });
      const key = stdout.trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("invalid source key");
      return key;
    } catch {
      throw new Error("无法创建本机事件密钥，请检查调度服务。");
    }
  }

  async sendTestEvent(input) {
    const detail = typeof input?.detail === "string" ? input.detail.trim() : "";
    if (!detail || [...detail].length > 4000) throw new Error("请输入 1–4000 字的测试内容。");
    const { rules, revision } = await this.configuration();
    if (input.revision && input.revision !== revision) throw new Error("任务配置已更新，请重新打开任务后再测试。");
    const rule = rules.rules.find(item => item.name === input.name);
    const trigger = eventTrigger(rule?.when);
    if (!trigger || trigger.source !== "local" || trigger.types.length !== 1 || !eventType.test(trigger.types[0]))
      throw new Error("测试事件需要选择「本机测试」和一个具体事件类型。");
    const target = this.platform.workflowOf(rule, rules.agents);
    if (!target) throw new Error("请选择事件要启动的工作流。");
    const platform = await this.platform.read();
    if (!platform.workflows.some(entry => isWorkflowEnabled(entry) && (target === "auto" || entry.id === target)))
      throw new Error("请先启用事件要启动的工作流。");
    const [type] = trigger.types;
    for (let attempt = 0; attempt < 12; attempt++) {
      const { lines } = await this.request("/v1/state");
      const line = lines.find(item => item.name === rule.name);
      if (sameEventTrigger(line, trigger) && line.agent === rule.to) {
        if (line.paused) throw new Error("任务已暂停，请先恢复。");
        const other = lines.find(item => item.name !== rule.name && item.source === trigger.source && !item.paused && matchesEventType(item.types, type));
        if (other || rules.rules.some(item => item !== rule && item.when?.source === trigger.source && matchesEventType(item.when.types, type)))
          throw new Error("这个测试事件也会匹配其他任务，请使用单独的事件类型。");
        if ((await this.configuration()).revision !== revision) throw new Error("任务配置已更新，请重试。");
        const id = randomUUID();
        const result = await this.request("/v1/events", { id, type, subject: `test:${id}`, summary: "本机测试事件", detail }, { source: trigger.source });
        return { event: result.event, routed: result.routed || [], paused: result.paused || [] };
      }
      if (attempt < 11) await new Promise(resolve => setTimeout(resolve, 350));
    }
    throw new Error("调度服务尚未载入事件规则，请稍后重试。");
  }

  async checkTaskIdle(name) {
    const state = await this.request("/v1/state");
    if (state.runs.some(run => run.rule === name && active(run)) || state.cards.some(card => card.rule === name))
      throw new Error("请先停止任务，并处理待确认事项。");
  }

  deleteTask(input) {
    return this.mutate(input.revision, async (rules) => {
      await this.checkTaskIdle(input.name);
      if (!rules.rules.some((rule) => rule.name === input.name))
        throw new Error("任务不存在。");
      rules.rules = rules.rules.filter((rule) => rule.name !== input.name);
    });
  }

  saveAgent(input) {
    return this.mutate(input.revision, (rules) => {
      const existing = input.id && rules.agents[input.id];
      if (input.id && !existing) throw new Error("智能体不存在，请刷新。");
      const template =
        existing ??
        Object.values(rules.agents).find((agent) => agent.use === "dsh");
      if (!template || template.use !== "dsh")
        throw new Error("当前仅支持 DeepSeek Harness。");
      if (!["read", "edit"].includes(input.access))
        throw new Error("请选择只读或工作目录可写权限。");
      const name = text(input.name, "智能体名称", 100);
      if (
        Object.entries(rules.agents).some(
          ([id, agent]) => id !== input.id && agent.name === name,
        )
      )
        throw new Error("智能体名称已存在。");
      const id = input.id || `dsh-${randomUUID().slice(0, 8)}`;
      rules.agents[id] = {
        ...template,
        name,
        access: input.access,
        timeout: integer(input.timeout, "超时分钟"),
        maxActive: integer(input.maxActive, "并发数", 8),
      };
    });
  }

  deleteAgent(input) {
    return this.mutate(input.revision, async (rules) => {
      if (!Object.hasOwn(rules.agents, input.id))
        throw new Error("智能体不存在。");
      if (Object.keys(rules.agents).length < 2)
        throw new Error("至少保留一个智能体。");
      if (rules.rules.some((rule) => rule.to === input.id))
        throw new Error("请先修改使用该智能体的任务。");
      if (
        (await this.request("/v1/state")).runs.some(
          (run) => run.agent === input.id && active(run),
        )
      )
        throw new Error("该智能体还有未结束的任务。");
      delete rules.agents[input.id];
    });
  }

  async taskAction(input, { testId } = {}) {
    if (!["run", "pause", "resume"].includes(input.action))
      throw new Error("未知操作。");
    const { rules } = await this.configuration();
    const rule = rules.rules.find(candidate => {
      if (!testId) return candidate.name === input.name;
      const command = rules.agents[candidate.to]?.command;
      return this.platform.isTestRule(candidate, rules.agents) && command[command.indexOf("--test-id") + 1] === testId;
    });
    if (!rule)
      throw new Error("任务不存在。");
    const workflowId = this.platform.workflowOf(rule, rules.agents);
    if (input.action !== "pause" && workflowId && workflowId !== "auto" && !this.platform.isTestRule(rule, rules.agents)) {
      const { workflows } = await this.platform.read();
      if (!workflows.some(entry => entry.id === workflowId)) throw new Error("工作流已删除，请先为任务重新选择工作流。");
    }
    // Wait for the scheduler's config watcher to see a newly saved task.
    for (let attempt = 0; attempt < 12; attempt++) {
      const state = await this.request("/v1/state");
      // Test templates keep their internal name. Wait for the new snapshot's trigger as well.
      if (state.lines.some(line => line.name === rule.name &&
        (!testId || sameEventTrigger(line, rule.when)))) break;
      if (attempt === 11)
        throw new Error("调度服务尚未载入此任务，请稍后重试。");
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (input.action === "run") {
      const state = await this.request("/v1/state");
      const stale = state.runs.filter(
        (run) =>
          run.rule === rule.name &&
          (active(run) || (run.error && !["done", "cancelled"].includes(run.state))),
      );
      for (const run of stale) {
        await this.request(`/v1/runs/${run.id}/cancel`, {});
      }
    }
    return this.request(
      `/v1/rules/${encodeURIComponent(rule.name)}/${input.action}`,
      {},
    );
  }

  answer(input) {
    const id = runId(input.id);
    if (
      input.choice !== undefined &&
      (!Number.isInteger(input.choice) || input.choice < 0)
    )
      throw new Error("选项无效。");
    return this.request(
      `/v1/cards/${id}/answer`,
      input.choice === undefined
        ? { text: text(input.text, "回答", 10000) }
        : { choice: input.choice, ...(input.text !== undefined && { text: text(input.text, "审核意见", approvalCommentLimit) }) },
    );
  }

  async resolve(input) {
    const id = runId(input.id);
    const reason = text(input.reason, "处理说明", 10000);
    // The scheduler's recent-card window may not contain an older card after closing it.
    const state = await this.request("/v1/state").catch(() => null);
    const card = state?.cards?.find(item => item.id === id);
    const result = await this.request(`/v1/cards/${id}/resolve`, { reason });
    if (result?.changed && waitingSession(card)) {
      await this.platform.snapshot({ state: { recentCards: [{ ...card, state: "closed", closedAt: new Date().toISOString() }] } });
    }
    return result;
  }
  stop(input) {
    return this.request(`/v1/runs/${runId(input.id)}/cancel`, {});
  }

  async runDetails(input) {
    const id = runId(input.id);
    const timeline = await this.request(`/v1/runs/${id}/why`);
    const folder = path.join(this.home, "worker", "runs");
    const dirs = (await readdir(folder).catch(() => [])).filter((name) =>
      new RegExp(`^${id}-[0-9]+$`).test(name),
    );
    const attempts = [];
    for (const dir of dirs
      .sort((a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]))
      .slice(-3)) {
      const logs = (await readdir(path.join(folder, dir))).filter((name) =>
        /^(stdout|stderr)-\d+\.log$/.test(name),
      );
      const output = [];
      for (const file of logs.sort().slice(-6)) {
        const source = await tailFile(path.join(folder, dir, file));
        if (file.startsWith("stderr")) {
          if (source.trim()) output.push(source.slice(-12000));
          continue;
        }
        for (const line of source.split("\n")) {
          try {
            const event = JSON.parse(line);
            if (event?.type === "final" && typeof event.text === "string")
              output.push(event.text.slice(-30000));
            if (event?.type === "error" && typeof event.message === "string")
              output.push(event.message);
          } catch {
            /* DSH event lines can be incomplete while a run is active. */
          }
        }
      }
      attempts.push({ name: dir, output: output.join("\n\n") });
    }
    return { timeline, attempts };
  }

  async slim(revision) {
    return this.mutate(revision, async (rules) => {
      const state = await this.request("/v1/state");
      if (state.runs.some(active) || state.cards.length)
        throw new Error("请先完成或停止当前任务。");
      rules.rules = rules.rules.filter(
        (rule) =>
          !(
            rule.name === "试一下" &&
            rule.when?.source === "local" &&
            rule.when.types?.includes("try.*") &&
            rule.prompt?.startsWith("这是 agent-autoloop try 的试跑")
          ),
      );
      for (const agent of Object.values(rules.agents))
        if (agent.use === "dsh" && agent.timeout === 2) agent.timeout = 30;
    });
  }

  async getPlatform() {
    let state = null;
    try { state = await this.request("/v1/state"); } catch { /* Offline graphs remain readable. */ }
    const platform = await this.platform.snapshot({ all: true, state });
    return this.history.present(state, platform, await this.history.read()).platform;
  }
  deleteHistory(input) { return this.history.mutate(input); }
  clearHistory(input = {}) { return this.history.mutate(input, true); }
  historyCleanupPreview(input) { return this.history.preview(input); }
  scanAgents() { return this.platform.scan(); }
  async referenceConversations(input) {
    const { agents } = await this.platform.read();
    return listReferenceConversations(input?.cwd, { agents });
  }
  agentModels(input) { return readAgentModels(input?.id); }
  reorderAgents(input) { return this.platform.reorderAgents(input); }
  saveExternal(input) { return this.platform.saveExternal(input); }
  saveRouter(input) { return this.platform.saveRouter(input); }
  saveTool(input) { return this.platform.saveTool(input); }
  renameWorkflow(input) { return this.platform.renameWorkflow(input); }
  organizeWorkflows(input) { return this.platform.organizeWorkflows(input); }
  setWorkflowEnabled(input) { return this.platform.setWorkflowEnabled(input); }
  saveWorkflow(input) { return this.platform.saveWorkflow(input); }
  deleteWorkflow(input) { return this.platform.deleteWorkflow(input); }
  workflowDeletionPreview(input) { return this.platform.workflowDeletionPreview(input); }
  workflowCode(input) { return this.platform.code(input); }
  runWorkflow(input) { return this.platform.runWorkflow(input); }
  workflowCheckpoints(input) { return this.platform.checkpoints(input); }
  workflowRun(input) { return this.platform.runDetail(input); }
  runtimeStatus() { return this.platform.runtimeStatus(); }
}

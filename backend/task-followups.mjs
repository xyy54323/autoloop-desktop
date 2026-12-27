import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { replaceFile } from "../shared/atomic-file.mjs";
import { matchesEventType } from "../shared/task-events.mjs";
import { followupId, followupSource, followupType, taskNumber, taskOf } from "../shared/task-identity.mjs";
import { followupFile, readFollowup, workspaceIdentity } from "../runtime/task-followup.mjs";
import { workspaceAccess } from "../shared/workspace-access.mjs";
import { retryCheckpoint, workflowRunId } from "../shared/workflow-retry.mjs";
import { checkpointResumeError } from "../shared/checkpoints.mjs";
import { isWorkflowEnabled, unavailableFollowupWorkflow } from "../shared/workflow-status.mjs";

const nativeActive = new Set(["queued", "claimed", "unknown"]);
const nativeFinished = new Set(["done", "nothing", "failed", "cancelled"]);
const workflowActive = new Set(["routing", "running", "waiting"]);
const compact = value => Array.from(String(value || "")).slice(0, 4000).join("");
const commands = new Set(["input", "output", "messages", "events", "approval_comments"]);

export class TaskFollowups {
  constructor(desk) {
    this.desk = desk;
    this.root = path.join(desk.home, "desk", "task-followups");
    this.keyFile = path.join(desk.home, "desk", "task-followup.key");
    this.operations = Promise.resolve();
    this.lastQueuedAt = 0;
  }

  queue(work) {
    const operation = this.operations.then(work);
    this.operations = operation.catch(() => {});
    return operation;
  }

  async sourceKey() {
    if (this.key) return this.key;
    const stored = await readFile(this.keyFile, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    if (stored && !/^[A-Za-z0-9_-]{43}$/.test(stored)) throw new Error("任务续接密钥无效");
    if (stored) return this.key = stored;
    const key = await this.desk.createDesktopSourceKey(followupSource);
    await mkdir(path.dirname(this.keyFile), { recursive: true });
    await writeFile(this.keyFile, key, { flag: "wx", mode: 0o600 });
    return this.key = key;
  }

  async candidates() {
    const { runs } = await this.desk.platform.snapshot({ all: true });
    const tasks = new Map();
    for (const run of runs) {
      const id = taskOf(run);
      if (run.test || !taskNumber(id) || !run.hasWorkflow || tasks.has(id)) continue;
      tasks.set(id, { id, name: run.taskName || run.name, state: run.state });
    }
    return [...tasks.values()].sort((a, b) => Number(workflowActive.has(b.state)) - Number(workflowActive.has(a.state)));
  }

  async describe(taskId, runs) {
    if (!taskNumber(taskId)) throw new Error("任务编号无效");
    const current = runs.find(run => taskOf(run) === taskId && !run.test && run.hasWorkflow);
    if (!current) throw new Error("这条任务尚未选定工作流，或运行记录已移除");
    const record = await this.desk.platform.runRecord(current.id);
    if (!record.workflow?.id || !path.isAbsolute(record.cwd || "") ||
        !(await stat(record.cwd).catch(() => null))?.isDirectory())
      throw new Error("原任务的工作区或工作流不可用");
    const workspaceId = await workspaceIdentity(record.cwd);
    if (record.workspaceId && record.workspaceId !== workspaceId) throw new Error("原任务的工作目录已变化");
    const initialState = Object.fromEntries(Object.entries(record.initialState || {}).filter(([key]) =>
      !commands.has(key) && !key.startsWith("approval_comments_")));
    return {
      workspaceId, cwd: record.cwd, workflowId: record.workflow.id,
      taskName: record.taskName || current.taskName || current.name,
      contextId: record.taskContext || current.id, previousRunId: current.id, initialState,
      workspaceAccess: workspaceAccess(record.workspaceAccess),
      taskEvent: record.taskEvent || record.events?.[0] && {
        source: record.events[0].source, type: record.events[0].type,
      },
      seed: record.taskContext ? [] : [
        { role: "user", content: compact(record.input || record.initialState?.input) },
        { role: "assistant", content: compact(record.summary) },
      ].filter(message => message.content),
    };
  }

  enqueue({ id, taskId, text, replyTo, access }) {
    return this.queue(async () => {
      const file = followupFile(this.desk.home, id);
      if (typeof text !== "string" || !text.trim() || Array.from(text).length > 4000) throw new Error("补充要求须为 1–4000 字");
      if (access !== undefined && !workspaceAccess(access)) throw new Error("工作区权限无效");
      const existing = await readFollowup(this.desk.home, id).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (existing) {
        if (existing.taskId !== taskId || existing.text !== text) throw new Error("续接请求编号已被其他指令使用");
        return { taskId, queued: true };
      }
      const { runs, workflows } = await this.desk.platform.snapshot({ all: true });
      const draft = await this.describe(taskId, runs);
      if (!workflows.some(entry => entry.id === draft.workflowId && isWorkflowEnabled(entry)))
        throw new Error(unavailableFollowupWorkflow);
      await mkdir(this.root, { recursive: true });
      this.lastQueuedAt = Math.max(Date.now(), this.lastQueuedAt + 1);
      await this.save({ id, taskId, text, ...draft, workspaceAccess: access ?? draft.workspaceAccess, replyTo, at: this.lastQueuedAt });
      return { taskId, queued: true };
    });
  }

  async canRetry(record) {
    if (!retryCheckpoint(record) || !workflowRunId.test(record.id || "")) return false;
    const file = path.join(this.desk.home, "desk", "runs", record.id, "checkpoints.sqlite");
    return Boolean((await stat(file).catch(() => null))?.isFile());
  }

  enqueueRetry({ runId, checkpointId, latest = false, replyTo }) {
    return this.queue(async () => {
      if (!workflowRunId.test(runId || "")) throw new Error("运行编号无效");
      if (checkpointId !== undefined && !workflowRunId.test(checkpointId || "")) throw new Error("检查点编号无效");
      if (typeof latest !== "boolean") throw new Error("续跑版本选项无效");
      const id = createHash("sha256").update(`retry:${runId}:${checkpointId || ""}`).digest("hex").slice(0, 40);
      const existing = await this.read(id).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (existing) return { duplicate: true };
      const { runs, workflows } = await this.desk.platform.snapshot({ all: true });
      const source = runs.find(run => run.id === runId);
      const taskId = taskOf(source);
      if (checkpointId !== undefined) {
        const error = checkpointResumeError(source, runs, workflows);
        if (error) return { error };
      } else if (!source?.hasWorkflow || source.test || source.state !== "failed" ||
          runs.find(run => taskOf(run) === taskId)?.id !== runId) {
        return { error: "这条失败记录已过期，请查看最新运行结果。" };
      }
      const record = await this.desk.platform.runRecord(runId);
      if (checkpointId === undefined && !await this.canRetry(record))
        return { error: "没有可用的失败步骤检查点，请在 Autoloop 查看运行记录。" };
      const draft = await this.describe(taskId, runs);
      await mkdir(this.root, { recursive: true });
      this.lastQueuedAt = Math.max(Date.now(), this.lastQueuedAt + 1);
      await this.save({ id, taskId, text: "重试失败步骤", ...draft,
        retryOf: runId, retryCheckpointId: checkpointId || record.checkpointId,
        ...(checkpointId !== undefined && { retryLatest: latest }), replyTo, at: this.lastQueuedAt });
      return { queued: true };
    });
  }

  async read(id) {
    return readFollowup(this.desk.home, id);
  }

  async save(entry) {
    const file = followupFile(this.desk.home, entry.id);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
      await replaceFile(temporary, file);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async route(entry) {
    const type = followupType(entry.workspaceId);
    const name = `desk-followup-${entry.workspaceId}`;
    const { rules, revision } = await this.desk.configuration();
    if (rules.sources[followupSource]?.adapter) throw new Error("任务续接事件来源已被占用");
    const existing = rules.rules.find(rule => rule.name === name);
    const conflict = rules.rules.some(rule => rule !== existing && rule.when?.source === followupSource &&
      matchesEventType(rule.when.types, type));
    if (conflict) throw new Error("任务续接事件会匹配其他规则");
    if (existing) {
      if (existing.when?.source !== followupSource || existing.when.types?.[0] !== type ||
          await workspaceIdentity(existing.cwd) !== entry.workspaceId ||
          rules.agents[existing.to]?.use !== "desk-flow")
        throw new Error("任务续接工作区配置已变化");
      return name;
    }
    await this.desk.platform.ensureBridge();
    const worker = await this.desk.localWorker();
    await this.desk.mutate(revision, draft => {
      draft.sources[followupSource] ||= { name: "任务续接" };
      draft.agents[name] = this.desk.platform.bridgeAgent("auto", worker, "继续原任务");
      draft.rules.push({ name, when: { source: followupSource, types: [type] }, to: name, cwd: entry.cwd,
        prompt: "继续原任务", parallel: 2, resume: false });
    });
    return name;
  }

  tick() {
    if (this.polling) return this.polling;
    this.polling = this.queue(() => this.poll()).finally(() => { this.polling = null; });
    return this.polling;
  }

  async poll() {
    const names = await readdir(this.root).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    const jobs = (await Promise.all(names.filter(name => name.endsWith(".json") && followupId.test(name.slice(0, -5)))
      .map(name => this.read(name.slice(0, -5))))).filter(entry => !entry.finishedAt)
      .sort((a, b) => a.at - b.at);
    if (!jobs.length) return;
    const state = await this.desk.request("/v1/state");
    const { runs: flows } = await this.desk.platform.snapshot({ all: true, state });
    const busy = new Set();
    const sourceKey = await this.sourceKey();
    for (const entry of jobs) {
      if (busy.has(entry.taskId)) continue;
      busy.add(entry.taskId);
      const current = flows.find(flow => taskOf(flow) === entry.taskId);
      if (entry.eventId) {
        const event = await this.desk.request(`/v1/events/${entry.eventId}`, undefined, { sourceKey });
        const matching = flows.filter(flow => event.runs?.some(run => run.run === (flow.originAutoloopRun ?? flow.autoloopRun)));
        if (event.runs?.length && event.runs.every(run => nativeFinished.has(run.state)) &&
            !matching.some(flow => workflowActive.has(flow.state))) {
          await this.save({ ...entry, finishedAt: Date.now() });
        }
        continue;
      }
      if (flows.some(flow => taskOf(flow) === entry.taskId && workflowActive.has(flow.state)) ||
          state.runs.some(run => (run.id === entry.taskId || run.id === current?.autoloopRun) && nativeActive.has(run.state)))
        continue;
      if (entry.retryOf && current?.id !== entry.retryOf) {
        await this.save({ ...entry, finishedAt: Date.now(), error: "已有更新的运行记录" });
        continue;
      }
      if (await workspaceIdentity(entry.cwd) !== entry.workspaceId || !(await stat(entry.cwd).catch(() => null))?.isDirectory()) {
        await this.save({ ...entry, finishedAt: Date.now(), error: "原工作区已移动或删除" });
        continue;
      }
      const name = await this.route(entry);
      const loaded = state.lines.find(line => line.name === name);
      if (!loaded || loaded.paused || loaded.source !== followupSource || loaded.agent !== name ||
          !loaded.types?.includes(followupType(entry.workspaceId))) continue;
      const event = await this.desk.request("/v1/events", {
        id: entry.id, type: followupType(entry.workspaceId), subject: entry.id,
        summary: Array.from(entry.text.trim()).slice(0, 200).join(""), detail: entry.id,
      }, { sourceKey });
      if (!taskNumber(event.event) || !event.routed?.includes(name)) {
        await this.save({ ...entry, finishedAt: Date.now(), error: "调度器未接受续接请求" });
        continue;
      }
      await this.save({ ...entry, eventId: event.event });
    }
  }
}

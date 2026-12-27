import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, realpath, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { deskPython } from "../backend/runtime-paths.mjs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { tmpdir } from "node:os";
import { createWorkflow, validateWorkflow, generateWorkflowCode } from "../shared/workflows.mjs";
import { runFlow } from "../runtime/runner.mjs";
import { executeAgent } from "../runtime/agent-call.mjs";
import { resolveLaunch } from "../backend/external-agents.mjs";
import { DeskService } from "../backend/service.mjs";
import { statusCard } from "../backend/feishu-cards.mjs";
import { feishuDispatchDetail, feishuSource, feishuWorkspaceEvent } from "../shared/feishu.mjs";
import { syncFeishuApprovals } from "../backend/feishu-approvals.mjs";
import { taskRunResult } from "../backend/feishu-run-results.mjs";
import { addExecutionApproval, prepareBasicDevelopment } from "../scripts/basic-development-approval.mjs";
import { followupSource, followupType } from "../shared/task-identity.mjs";
import { followupFile, workspaceIdentity } from "../runtime/task-followup.mjs";
import { workflowApprovalIdentity } from "../shared/workflow-approval.mjs";
import { unavailableFollowupWorkflow } from "../shared/workflow-status.mjs";
import { workflowGroup, workflowLibraryChildren } from "../shared/workflow-library.mjs";
import { workflowFailure } from "../shared/workflow-retry.mjs";
import { checkpointResumeError } from "../shared/checkpoints.mjs";
import { translationWorkflow } from "../scripts/paper-translate/install.mjs";
import { paperProcessingWorkflow } from "../scripts/paper-processing/install.mjs";
import { paperAnalysisId } from "../scripts/paper-analysis/install.mjs";
import { installPaperResearch } from "../scripts/paper-research/install.mjs";
import { relocatePaperTools } from "../scripts/paper-research/relocate-tools.mjs";
import { resolveWorkflowModules } from "../shared/workflow-modules.mjs";
import { readAgentTraces } from "../backend/agent-traces.mjs";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
const core = process.env.AUTOLOOP_DESK_CORE || path.resolve(import.meta.dirname, "../core");
const python = deskPython();
const runtimeAvailable = existsSync(python);
test("continuations reject unavailable workflows and settle requests queued before removal", async t => {
  const f = await fixture(t);
  const desk = new DeskService({ home: f.home });
  const taskId = 70, id = "af".repeat(20);
  const historical = path.join(f.home, "desk", "runs", "original-task");
  await mkdir(historical, { recursive: true });
  await writeFile(path.join(historical, "run.json"), JSON.stringify({
    id: "original-task", status: "done", taskId, cwd: f.home, workflow: f.workflow,
  }));
  const request = { id, taskId, text: "继续这条任务" };
  const entry = f.settings.workflows[0];
  entry.enabled = false;
  await f.save();
  await assert.rejects(desk.taskFollowups.enqueue(request), { message: unavailableFollowupWorkflow });
  await assert.rejects(desk.taskFollowups.read(id), { code: "ENOENT" });

  entry.enabled = true;
  await f.save();
  assert.deepEqual(await desk.taskFollowups.enqueue(request), { taskId, queued: true });
  f.settings.workflows = [];
  await f.save();
  await assert.rejects(desk.taskFollowups.enqueue({ ...request, id: "bf".repeat(20) }), { message: unavailableFollowupWorkflow });

  const context = path.join(f.home, "followup.json");
  await writeFile(context, JSON.stringify({
    events: [{ source: followupSource, type: followupType(await workspaceIdentity(f.home)), subject: id, detail: id }],
  }));
  const previous = process.env.AGENT_AUTOLOOP_RUN;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_AUTOLOOP_RUN;
    else process.env.AGENT_AUTOLOOP_RUN = previous;
  });
  process.env.AGENT_AUTOLOOP_RUN = "72";
  const options = { session: "removed-workflow", context };
  const first = await f.invoke(options);
  assert.equal(first.error, undefined);
  assert.equal(first.text, unavailableFollowupWorkflow);
  const again = await f.invoke(options);
  assert.equal(again.cached, true);
  const { runs } = await desk.platform.snapshot({ all: true });
  const flow = runs.find(run => run.id === options.session);
  assert.equal(flow.state, "failed");
  assert.deepEqual(taskRunResult({ state: "done", summary: first.text }, flow), { summary: unavailableFollowupWorkflow });
});
test("workflow names and enabled state persist without changing running snapshots; disabled workflows cannot be newly selected", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const desk = new DeskService({ home: f.home });
  const revision = (await desk.platform.read()).revision;
  await desk.renameWorkflow({ id: f.workflow.id, name: "重命名流程", revision });
  let entry = (await desk.platform.read()).workflows[0];
  assert.equal(entry.draft.name, "重命名流程");
  assert.equal(entry.published.name, "重命名流程");
  await assert.rejects(desk.renameWorkflow({ id: f.workflow.id, name: "过期覆盖", revision }), /设置已更新/);
  await assert.rejects(desk.renameWorkflow({ id: f.workflow.id, name: " " }), /名称/);
  const other = createWorkflow("", "code"); other.name = "另一流程";
  await desk.saveWorkflow({ workflow: other });
  await assert.rejects(desk.renameWorkflow({ id: f.workflow.id, name: other.name }), /已存在/);
  await desk.setWorkflowEnabled({ id: f.workflow.id, enabled: false });
  assert.match((await f.invoke({ session: "disabled-direct" })).error, /未启用/);
  assert.match((await f.invoke({ session: "disabled-auto", workflow: "auto" })).error, /没有已启用/);
  entry = (await desk.platform.read()).workflows.find(item => item.id === f.workflow.id);
  entry.draft.nodes[0].code = 'return {"output": "新的正式结果"}';
  await desk.saveWorkflow({ workflow: entry.draft });
  assert.equal((await desk.platform.read()).workflows.find(item => item.id === f.workflow.id).enabled, false);
  assert.notEqual((await desk.platform.read()).workflows.find(item => item.id === f.workflow.id).published.nodes[0].code, entry.draft.nodes[0].code);
  await desk.setWorkflowEnabled({ id: f.workflow.id, enabled: true });
  assert.equal((await f.invoke({ session: "enabled-direct" })).text, "新的正式结果");
  await desk.renameWorkflow({ id: f.workflow.id, name: "再次改名" });
  const executed = JSON.parse(await readFile(path.join(f.home, "desk/runs/enabled-direct/run.json"), "utf8"));
  assert.equal(executed.workflow.name, "重命名流程");
});

async function testDesk(f, calls = []) {
  await writeFile(path.join(f.home, "rules.json"), JSON.stringify({ timezone: "Asia/Shanghai", rules: [], sources: { local: { name: "local" } }, channels: {}, agents: { local: { worker: "test-worker", use: "dsh" } } }));
  await writeFile(path.join(f.home, "config.json"), JSON.stringify({ url: "http://127.0.0.1:3350", owner: "fixture" }));
  const desk = new DeskService({ home: f.home, validate: async () => {}, fetch: async url => ({ ok: true, json: async () => {
    if (url.pathname.endsWith("/run")) { calls.push(decodeURIComponent(url.pathname)); return { run: 100 }; }
    const rules = JSON.parse(await readFile(path.join(f.home, "rules.json"), "utf8"));
    return { seq: 1, runs: [], cards: [], lines: rules.rules.map(rule => ({ name: rule.name, ...rule.when })) };
  } }) });
  return desk;
}

test("an enabled workflow tests unsaved edits without updating the draft or published version", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const desk = await testDesk(f);
  const before = await desk.platform.read();
  const draft = structuredClone(f.workflow);
  draft.nodes[0].code = 'return {"output": "仅供测试"}';
  const input = { id: draft.id, draft, test: true, cwd: f.home };
  await assert.rejects(desk.runWorkflow({ ...input, cwd: "missing" }), /工作目录/);
  await assert.rejects(desk.runWorkflow({ ...input, draft: { ...draft, id: "another" } }), /草稿/);
  await desk.runWorkflow(input);
  const { rules } = await desk.configuration();
  const command = rules.agents[rules.rules[0].to].command;
  const testId = command[command.indexOf("--test-id") + 1];
  assert.equal((await f.invoke({ session: "local-draft", testId })).text, "仅供测试");
  assert.deepEqual(await desk.platform.read(), before);
  assert.notEqual((await f.invoke({ session: "published-after-test" })).text, "仅供测试");
});

test("testing again after rename reuses the internal task and handles a full-length workflow name", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const calls = [];
  const desk = await testDesk(f, calls);
  const input = { id: f.workflow.id, test: true, cwd: f.home };
  await desk.runWorkflow(input);
  const first = (await desk.configuration()).rules.rules[0];
  await desk.renameWorkflow({ id: input.id, name: "改名后的工作流" });
  await desk.runWorkflow(input);
  await desk.renameWorkflow({ id: input.id, name: "长".repeat(120) });
  await desk.runWorkflow(input);
  const { rules } = await desk.configuration();
  assert.equal(rules.rules.length, 1);
  assert.equal(rules.rules[0].name, first.name);
  assert.deepEqual(calls, Array(3).fill(`/v1/rules/${first.name}/run`));
  assert.notDeepEqual(rules.rules[0].when.types, first.when.types);
  const command = rules.agents[rules.rules[0].to].command;
  const snapshot = await desk.platform.readTest(command[command.indexOf("--test-id") + 1], input.id);
  assert.equal(snapshot.workflow.name, "长".repeat(120));
});

test("draft testing queues an immutable test snapshot without enabling or publishing it", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  f.settings.workflows[0].enabled = false;
  f.settings.workflows[0].published = structuredClone(f.workflow);
  f.settings.workflows[0].draft.nodes[0].code = 'return {"output": "草稿测试结果"}';
  await f.save();
  const desk = await testDesk(f);
  const published = JSON.stringify((await desk.platform.read()).workflows[0].published);
  await assert.rejects(desk.runWorkflow({ id: f.workflow.id, cwd: f.home }), /先启用/);
  const result = await desk.runWorkflow({ id: f.workflow.id, test: true, cwd: f.home });
  assert.equal(result.run, 100);
  const rules = (await desk.configuration()).rules;
  const command = rules.agents[rules.rules[0].to].command;
  const testId = command[command.indexOf("--test-id") + 1];
  assert(testId);
  let entry = (await desk.platform.read()).workflows[0];
  assert.equal(entry.enabled, false);
  assert.equal(JSON.stringify(entry.published), published);
  entry.draft.nodes[0].code = 'return {"output": "测试后继续编辑"}';
  await desk.saveWorkflow({ workflow: entry.draft });
  assert.equal((await f.invoke({ session: "immutable-draft", testId })).text, "草稿测试结果");
  entry = (await desk.platform.read()).workflows[0];
  assert.equal(entry.enabled, false);
  assert.equal(JSON.stringify(entry.published), published);
  await assert.rejects(desk.platform.readTest("../outside", f.workflow.id), /编号无效/);
  assert.equal((await desk.snapshot()).tasks.length, 0, "internal test templates are not business tasks");
  const originalFetch = desk.fetch;
  desk.fetch = async () => ({ ok: true, json: async () => ({ runs: [{ rule: rules.rules[0].name, state: "queued" }], cards: [] }) });
  await assert.rejects(desk.deleteWorkflow({ id: f.workflow.id }), /测试仍在运行/);
  assert.equal((await desk.configuration()).rules.rules.length, 1);
  desk.fetch = originalFetch;

  await desk.deleteWorkflow({ id: f.workflow.id });
  assert.equal((await desk.configuration()).rules.rules.length, 0, "finished test templates must not prevent workflow deletion");
  assert.equal((await desk.platform.read()).workflows.length, 0);
  assert(JSON.parse(await readFile(path.join(f.home, "desk/runs/immutable-draft/run.json"), "utf8")).workflow);

});

async function fixture(t, preset = "code") {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-flow-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, "desk"));
  const workflow = createWorkflow("dsh", preset); workflow.name = "验收流程";
  const agentFile = path.join(home, "fake-harness.mjs");
  await writeFile(agentFile, `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(path.join(home, "agent-calls.jsonl"))}, JSON.stringify(process.argv.slice(2))+'\\n');
console.log(JSON.stringify({type:'session',sessionId:'test-dsh-session'}));
console.log(JSON.stringify({type:'status',phase:'step_end',usage:{inputTokens:7,outputTokens:3,cacheReadTokens:2}}));
console.log(JSON.stringify({type:'final',text:'测试处理结果',reason:{kind:'completed'}}));`);
  const agent = { id: "dsh", name: "DSH test", enabled: true, installed: true, access: "read", timeout: 1, launch: { executable: process.execPath, args: [agentFile] } };
  const settings = { version: 1, agents: [agent], router: { mode: "ask", agentId: "dsh", instruction: "选择合适的流程" }, workflows: [{ id: workflow.id, draft: workflow, published: workflow }] };
  const settingsFile = path.join(home, "desk/platform.json");
  const save = async () => writeFile(settingsFile, JSON.stringify(settings));
  await save();
  const options = { home, core, python, cwd: home, workflow: workflow.id, input: "  中文输入  ", session: "flow-test" };
  const events = []; const invoke = async (extra = {}, hooks = {}) => {
    const result = await runFlow({ ...options, ...extra }, { emit: event => events.push(event), ...hooks });
    const receipt = result.text?.match(/```agent-autoloop\n([\s\S]*?)\n```/);
    if (receipt) { const { isAsk } = await import(pathToFileURL(path.join(core, "protocol/validate.ts")).href); for (const ask of JSON.parse(receipt[1]).ask) assert(isAsk(ask), "Every generated approval must satisfy the real Autoloop protocol"); }
    return result;
  };
  return { home, workflow, agent, settings, save, options, events, invoke };
}
test("migrating and moving the workflow library preserves placement and references", async t => {
  const f = await fixture(t);
  const desk = new DeskService({ home: f.home });
  const papers = { id: "legacy-papers", name: "论文", group: "basic", parentId: "" };
  const child = { id: "legacy-originals", name: "原文", group: "basic", parentId: papers.id };
  f.settings.workflowFolders = [papers, child];
  f.settings.workflows[0].folderId = child.id;
  const module = createWorkflow("", "code");
  module.nodes[0] = { ...module.nodes[0], type: "module", moduleId: f.workflow.id };
  f.settings.workflows.push({ id: module.id, draft: module });
  await f.save();

  const listing = (data, parentId) => workflowLibraryChildren(data, parentId).map(({ item }) => item.id);
  const migrated = await desk.platform.read();
  assert.deepEqual(listing(migrated, ""), ["basic", "module"]);
  assert.deepEqual(listing(migrated, "basic"), [papers.id]);
  assert.deepEqual(listing(migrated, "module"), [module.id]);
  assert.deepEqual(listing(migrated, child.id), [f.workflow.id]);
  assert.equal(JSON.parse(await readFile(desk.platform.file, "utf8")).workflowLibraryVersion, undefined);
  const organize = input => desk.organizeWorkflows(input);
  const create = async (name, parentId = "") => {
    const { workflowFolders } = await organize({ action: "create", name, parentId });
    return workflowFolders.find(item => item.name === name && item.parentId === parentId);
  };
  const archive = await create("归档", "module");
  await organize({ action: "rename", id: "module", name: "论文工具" });
  const move = (id, parentId) => organize({ action: "move-folder", id, parentId });
  const revision = (await desk.platform.read()).revision;
  await assert.rejects(move(papers.id, papers.id), /不能移入自己/);
  await assert.rejects(move(papers.id, child.id), /不能移入自己/);
  await assert.rejects(move(papers.id, "missing"), /目标文件夹不存在/);
  await assert.rejects(organize({ action: "move-folder", id: papers.id, parentId: "", anchor: { kind: "folder", id: archive.id }, placement: "before" }), /排序位置已变更/);
  assert.equal((await desk.platform.read()).revision, revision);

  const moved = await move(papers.id, archive.id);
  assert.equal(moved.workflowFolders.find(item => item.id === papers.id).parentId, archive.id);
  assert.equal(moved.workflowFolders.find(item => item.id === child.id).parentId, papers.id);
  assert.equal(moved.workflows[0].folderId, child.id);
  assert.deepEqual(moved.workflows[0].published, migrated.workflows[0].published);
  assert.equal(moved.workflows[1].draft.nodes[0].moduleId, f.workflow.id);
  const restored = await move(papers.id, "");
  assert.equal(restored.workflowFolders.find(item => item.id === papers.id).parentId, "");
  await create("论文", archive.id);
  await assert.rejects(move(papers.id, archive.id), /同名文件夹/);
  await organize({ action: "move-folder", id: "module", parentId: "", anchor: { kind: "folder", id: "basic" }, placement: "before" });
  await organize({ action: "move", id: module.id, folderId: "", anchor: { kind: "folder", id: "basic" }, placement: "after" });
  const saved = await desk.saveWorkflow({ workflow: { ...module, nodes: f.workflow.nodes } });
  assert.deepEqual(listing(saved, ""), ["module", "basic", module.id, papers.id]);
  const reopened = await new DeskService({ home: f.home }).platform.read();
  assert.deepEqual(listing(reopened, ""), listing(saved, ""));
  assert.equal(reopened.workflowFolders.find(item => item.id === "module").name, "论文工具");
});

test("new module runs sync automatically while approval and retry keep their execution snapshot", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const desk = new DeskService({ home: f.home, root: core, node: process.execPath });
  const previousRun = process.env.AGENT_AUTOLOOP_RUN;
  t.after(() => {
    if (previousRun === undefined) delete process.env.AGENT_AUTOLOOP_RUN;
    else process.env.AGENT_AUTOLOOP_RUN = previousRun;
  });
  const field = name => ({ name, type: "string", default: "", reducer: "replace" });
  const sequence = ids => ids.slice(1).map((target, index) => ({ id: String(index), source: ids[index], target }));
  const source = createWorkflow("", "code");
  source.name = "提取";
  source.modulePorts = { inputs: ["input"], outputs: ["output"] };
  source.fields.push(field("internal"));
  source.nodes[0].code = 'return {"output": state["input"].strip() + "-第一版", "internal": "私有"}';
  const review = createWorkflow("", "approval");
  review.name = "人工检查";
  review.modulePorts = { inputs: ["input"], outputs: ["output"] };
  review.nodes[0] = { id: "process", name: "准备审核", type: "python", code: 'from pathlib import Path\np = Path("module-start.txt")\np.write_text((p.read_text() if p.exists() else "") + "x")\nreturn {"output": state["input"]}' };
  review.nodes.push({ id: "finish", name: "模块内失败步骤", type: "python", code: 'from pathlib import Path\nif not Path("ready.txt").exists():\n    raise RuntimeError("模块内等待依赖")\nreturn {"output": state["output"] + " · " + state["approval_comments"]["approve"]}' });
  review.edges = sequence(["__start__", "process", "approve", "finish", "__end__"]);

  const first = (await desk.platform.saveWorkflow({ workflow: source, publish: true })).workflows.find(item => item.id === source.id).published;
  const second = (await desk.platform.saveWorkflow({ workflow: review, publish: true })).workflows.find(item => item.id === review.id).published;
  const grouped = await desk.organizeWorkflows({ action: "create", group: "basic", name: "论文" });
  const folder = grouped.workflowFolders.find(item => item.name === "论文" && item.parentId === "basic");
  await desk.organizeWorkflows({ action: "move", id: source.id, folderId: folder.id });
  await assert.rejects(desk.organizeWorkflows({ action: "delete", id: folder.id }), /移出/);
  const parent = f.workflow;
  parent.fields.push(field("prepared"));
  const call = (id, child, input, output) => ({ id, name: child.name, type: "module", moduleId: child.id,
    moduleVersion: child.publishedAt, inputs: { input }, outputs: { output } });
  parent.nodes = [call("extract", first, "input", "prepared"), call("review", second, "prepared", "output")];
  parent.edges = sequence(["__start__", "extract", "review", "__end__"]);
  assert.equal(workflowGroup(source), "basic");
  assert.equal(workflowGroup(parent), "module");
  await desk.platform.saveWorkflow({ workflow: parent, publish: true });
  process.env.AGENT_AUTOLOOP_RUN = "80";
  await f.invoke({ session: "module-attempt" });
  const waiting = await desk.platform.runRecord("module-attempt");
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.interrupt.node, "review/approve");
  assert.equal(waiting.state.prepared, "中文输入-第一版");
  assert.equal(waiting.state.internal, undefined);

  source.nodes[0].code = 'return {"output": "新版"}';
  const newer = await desk.platform.saveWorkflow({ workflow: source });
  const newSource = newer.workflows.find(item => item.id === source.id);
  assert.equal(newSource.folderId, folder.id);
  assert.notEqual(newSource.published.publishedAt, first.publishedAt);
  assert.equal(newer.workflows.find(item => item.id === parent.id).published.modules.extract.publishedAt, newSource.published.publishedAt);
  await assert.rejects(desk.platform.deleteWorkflow({ id: source.id }), /模块引用/);
  process.env.AGENT_AUTOLOOP_RUN = "82";
  await f.invoke({ session: "module-updated" });
  assert.equal((await desk.platform.runRecord("module-updated")).state.prepared, "新版");
  const answer = path.join(f.home, "module-answer.json");
  await writeFile(answer, JSON.stringify({ answers: [{ about: workflowApprovalIdentity(waiting.id, waiting.interrupt.id).about, choice: 0, text: "审核意见" }] }));
  process.env.AGENT_AUTOLOOP_RUN = "80";
  await f.invoke({ session: "module-attempt", context: answer });
  const failed = await desk.platform.runRecord("module-attempt");
  assert.equal(failed.status, "failed");
  assert.equal(failed.nodes["review/finish"].status, "failed");
  assert.deepEqual(workflowFailure(failed, true).nodes, ["模块内失败步骤"]);
  assert.deepEqual(await desk.taskFollowups.enqueueRetry({ runId: failed.id }), { queued: true });
  const [queued] = await readdir(path.join(f.home, "desk", "task-followups"));
  const retry = await desk.taskFollowups.read(queued.slice(0, -5));
  const context = path.join(f.home, "module-retry-context.json");
  await writeFile(context, JSON.stringify({ events: [{ source: followupSource, type: followupType(retry.workspaceId), subject: retry.id, detail: retry.id }] }));
  await writeFile(path.join(f.home, "ready.txt"), "ready");
  process.env.AGENT_AUTOLOOP_RUN = "81";
  const result = await f.invoke({ session: "module-retry", context });
  assert.equal(result.text, "中文输入-第一版 · 审核意见", result.error);
  assert.equal(await readFile(path.join(f.home, "module-start.txt"), "utf8"), "xx");
});

test("module synchronization updates repeated and nested calls and recovers from incompatible ports", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const desk = new DeskService({ home: f.home });
  const save = (workflow, publish = false) => desk.platform.saveWorkflow({ workflow, publish });
  const inSnapshot = (state, workflow) => state.workflows.find(entry => entry.id === workflow.id);
  const moduleFlow = name => ({
    ...createWorkflow("", "code"), name, modulePorts: { inputs: ["input"], outputs: ["output"] },
  });
  const call = (id, name, moduleId, input) => ({ id, name, type: "module", moduleId, inputs: { input }, outputs: { output: "output" } });
  const chain = (workflow, ...nodes) => {
    workflow.nodes = nodes;
    const ids = ["__start__", ...nodes.map(node => node.id), "__end__"];
    workflow.edges = ids.slice(1).map((target, index) => ({ id: String(index), source: ids[index], target }));
    return workflow;
  };

  const source = moduleFlow("论文翻译模拟");
  const intermediate = chain(moduleFlow("论文处理模拟"),
    call("first", "论文翻译第一批", source.id, "input"),
    call("second", "论文翻译第二批", source.id, "output"));
  const outer = chain(f.workflow, call("papers", "论文处理", intermediate.id, "input"));
  await save(source, true);
  await save(intermediate, true);
  await save(outer, true);
  const beforeDraft = structuredClone(intermediate);
  beforeDraft.nodes[0].inputs.input = "missing";
  await save(beforeDraft);

  source.nodes[0].code = 'return {"output": state["input"] + "新版"}';
  const compatible = await save(source);
  const active = inSnapshot(compatible, intermediate);
  assert.deepEqual(active.draft, beforeDraft);
  assert.equal(active.published.nodes[0].inputs.input, "input");
  assert.equal(active.published.modules.first.publishedAt, inSnapshot(compatible, source).published.publishedAt);
  assert.deepEqual(active.published.modules.first, active.published.modules.second);
  assert.deepEqual(inSnapshot(compatible, outer).published.modules.papers, active.published);
  await save(intermediate);

  source.fields.push({ name: "translated", type: "string", default: "", reducer: "replace" });
  source.modulePorts.outputs = ["translated"];
  const incompatible = await save(source);
  const blocked = inSnapshot(incompatible, intermediate);
  assert.deepEqual(blocked.published, active.published);
  assert.deepEqual(inSnapshot(incompatible, outer).published.modules.papers, active.published);
  assert.deepEqual(blocked.moduleSyncErrors, [
    "模块「论文翻译第一批」的输出字段 output 已移除，请删除该映射",
    "模块「论文翻译第一批」的输出字段 translated 需要映射到同类型的 State 字段",
    "模块「论文翻译第二批」的输出字段 output 已移除，请删除该映射",
    "模块「论文翻译第二批」的输出字段 translated 需要映射到同类型的 State 字段",
  ]);
  await save(intermediate);
  source.modulePorts.outputs = ["output"];
  const recovered = await save(source);
  const updated = inSnapshot(recovered, intermediate);
  assert.equal(updated.moduleSyncErrors, undefined);
  assert.deepEqual(updated.errors, []);
  assert.notEqual(updated.published.publishedAt, active.published.publishedAt);
  assert.deepEqual(inSnapshot(recovered, outer).published.modules.papers, updated.published);
});
test("paper processing reuses one translation node until every five-paper batch is handled", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const download = createWorkflow("", "code");
  download.name = "论文下载";
  download.publishedAt = "download-version";
  download.modulePorts = { inputs: ["input", "project"], outputs: ["output", "downloaded_refs"] };
  download.fields.push(
    { name: "project", type: "string", default: "", reducer: "replace" },
    { name: "downloaded_refs", type: "list", default: [], reducer: "replace" },
  );
  download.nodes[0].code = 'return {"output": "下载结果", "downloaded_refs": [f"zotero://select/library/items/PDF{index:05}" for index in range(int(state["input"]))]}';
  const translation = createWorkflow("", "code");
  translation.name = "论文翻译";
  translation.publishedAt = "translate-version";
  translation.modulePorts = { inputs: ["input"], outputs: ["output"] };
  translation.nodes[0].code = 'refs = state["input"].splitlines()\nassert 1 <= len(refs) <= 5\nreturn {"output": "\\n".join(refs)}';
  const sources = [download, translation].map(published => ({ id: published.id, published }));
  const draft = paperProcessingWorkflow(download, translation);
  const published = resolveWorkflowModules(draft, sources);
  assert.deepEqual(validateWorkflow(published, f.settings.agents), []);
  assert.deepEqual(published.nodes.filter(node => node.moduleId === translation.id).map(node => node.id), ["translate"]);
  f.settings.workflows = [{ id: draft.id, draft, published }];
  await f.save();
  for (const [count, sizes] of [[0, []], [8, [5, 3]], [20, [5, 5, 5, 5]], [23, [5, 5, 5, 5, 3]], [30, [5, 5, 5, 5, 5, 5]]]) {
    const session = `papers-${count}`;
    const start = f.events.length;
    const out = await f.invoke({ workflow: draft.id, session, input: String(count) });
    assert.ok(!out.error, out.error);
    const record = await new DeskService({ home: f.home }).platform.runRecord(session);
    assert.equal(record.status, "done");
    const batches = f.events.slice(start).filter(event => event.type === "node_start" && event.node === "translate/process")
      .map(event => event.input.input.split("\n"));
    assert.deepEqual(batches.map(batch => batch.length), sizes);
    const refs = Array.from({ length: count }, (_, index) => `zotero://select/library/items/PDF${String(index).padStart(5, "0")}`);
    assert.deepEqual(batches.flat(), refs);
    assert.deepEqual(out.text.match(/zotero:\/\/select\/library\/items\/PDF\d+/g) || [], refs);
    assert.equal(record.state.processed_count, count);
    assert.equal(record.state.translation_summaries.length, sizes.length);
    if (!count) assert.match(out.text, /没有可翻译/);
  }
});

test("paper tool relocation preserves the pinned recipe and verifies its contents", async t => {
  const f = await fixture(t);
  const directory = path.join(f.home, "desk", "workflow-tools");
  await mkdir(directory);
  const code = "def save(state): return state";
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 16);
  const file = "paper_download_" + hash + ".py";
  const source = path.join(f.home, "old", "desk", "workflow-tools", file);
  const target = path.join(directory, file);
  const nodeCode = value => "from runpy import run_path\nrecipe = run_path(" + JSON.stringify(value) + ")";
  const draft = { nodes: [{ code: nodeCode(source) }, { agentProcedure: nodeCode(source), prompt: source }] };
  await writeFile(target, code);
  const migrated = await relocatePaperTools(draft, directory);
  assert.deepEqual(migrated.nodes, [{ code: nodeCode(target) }, { agentProcedure: nodeCode(target), prompt: source }]);
  assert.strictEqual(await relocatePaperTools(migrated, directory), migrated);
  await writeFile(target, "other revision");
  await assert.rejects(relocatePaperTools(draft, directory), /校验/);
});

test("literature research exports project contributions with papers and fails clearly when download is empty", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const desk = new DeskService({ home: f.home });
  const folder = { id: randomUUID(), name: "论文", group: "module", parentId: "" };
  f.settings.workflowFolders = [folder];
  const field = (name, initial) => ({ name, default: initial, reducer: "replace", type: Array.isArray(initial) ? "list" : "string" });
  const process = createWorkflow("", "code");
  process.name = "论文处理";
  process.modulePorts = { inputs: ["input", "project"], outputs: ["output", "downloaded_refs"] };
  process.fields.push(field("project", ""), field("downloaded_refs", []));
  process.nodes[0].code = 'assert state["input"].strip()\nrefs = [] if state["project"] == "empty" else ["zotero://select/library/items/TEST1234"]\nreturn {"output": "检索下载记录", "downloaded_refs": refs}';
  const analysis = createWorkflow("", "code");
  analysis.id = paperAnalysisId;
  analysis.name = "用户重命名的提取模块";
  analysis.cwd = path.join(f.home, "desk", "paper-analysis-workspace");
  await mkdir(analysis.cwd);
  const projectDir = path.join(f.home, "研究项目");
  await mkdir(projectDir);
  const zoteroFixture = path.join(f.home, "zotero-fixture.py");
  const papers = { TEST1234: "%PDF-1.4\noriginal", CHINESE1: "%PDF-1.4\nChinese", BILING01: "%PDF-1.4\nbilingual" };
  for (const [key, content] of Object.entries(papers)) await writeFile(path.join(f.home, key + ".pdf"), content);
  await writeFile(zoteroFixture, `from pathlib import Path
TRANSLATIONS = {"mono": "中文版", "dual": "中英对照版"}
def normalized_doi(value):
    return ""
class Zotero:
    def __init__(self, folder):
        self.folder = folder
    def get(self, endpoint):
        if endpoint == "items/TEST1234":
            return {"key": "TEST1234", "data":{"itemType":"attachment","parentItem":"PAPER001","contentType":"application/pdf"}}
        if endpoint == "items/PAPER001":
            return {"key":"PAPER001", "data":{"itemType":"journalArticle","title":"嵌入式研究 [样例]"}}
        assert endpoint == "items/PAPER001/children"
        return [{"key":key, "data":{"title":title,"contentType":"application/pdf"}}
                for key,title in [("TEST1234","全文 PDF"),("CHINESE1","中文版"),("BILING01","中英对照版")]]
    def request(self, endpoint):
        return {}, (self.folder / (endpoint.split("/")[3] + ".pdf")).as_uri().encode("utf8")
`);
  const pdfTools = {
    exporter: path.resolve(import.meta.dirname, "../scripts/paper-research/export.py"),
    download: zoteroFixture,
    translation: path.resolve(import.meta.dirname, "../scripts/paper-translate/workflow.py"),
  };
  analysis.modulePorts = { inputs: ["input", "zotero_refs", "downloaded_refs"], outputs: ["output", "research_summary", "paper_analysis", "innovations"] };
  analysis.fields.push(field("zotero_refs", ""), field("downloaded_refs", []), field("research_summary", ""),
    field("paper_analysis", []), field("innovations", []));
  analysis.modulePorts.outputs.push("existing_contributions");
  analysis.fields.push({ name: "existing_contributions", type: "object", default: {}, reducer: "replace" });
  analysis.nodes[0].code = 'assert not state["zotero_refs"]\nreturn {"output":"提取报告","research_summary":state["input"],"paper_analysis":state["downloaded_refs"],"existing_contributions":{"items":["项目证据"]},"innovations":["实验假设"] if state["downloaded_refs"] else []}';
  for (const draft of [process, analysis]) f.settings.workflows.push({
    id: draft.id, draft, enabled: true, published: { ...draft, publishedAt: new Date().toISOString() },
    ...(draft === process && { folderId: folder.id }),
  });
  await f.save();
  const installed = await installPaperResearch(desk, { pdfTools });
  const entry = (await desk.platform.read()).workflows.find(w => w.id === installed.id);
  assert.equal(entry.folderId, folder.id);
  assert.equal(entry.enabled, true);
  assert.deepEqual(entry.errors, []);
  assert((await installPaperResearch(desk)).existing);
  await desk.organizeWorkflows({ action: "move", id: entry.id, folderId: "" });
  assert((await installPaperResearch(desk, { pdfTools })).existing);
  assert.equal((await desk.platform.read()).workflows.find(w => w.id === entry.id).folderId, "");
  for (const [session, topic, project, workspace] of [
    ["topic", "开放研究问题", "papers", analysis.cwd], ["workspace", "", "papers", projectDir],
    ["empty", "研究问题", "empty", projectDir], ["no-input", "", "", analysis.cwd],
  ]) {
    const start = f.events.length;
    const out = await f.invoke({ workflow: entry.id, session, cwd: workspace, initialState: { input: topic, project } });
    const steps = f.events.slice(start).filter(e => e.type === "node_start");
    if (session === "no-input") {
      assert.match(out.error || "", /请选择项目工作区或填写研究方向/);
      assert(!steps.some(e => e.node === "process_papers"));
      continue;
    }
    if (session === "empty") {
      assert.match(out.error || "", /文献下载失败，未取得任何论文原文/);
      const run = await desk.platform.runRecord(session);
      assert.equal(run.status, "failed");
      assert(steps.some(e => e.node === "process_papers"));
      continue;
    }
    assert.ok(!out.error, out.error);
    const run = await desk.platform.runRecord(session);
    assert.equal(run.status, "done");
    assert.deepEqual(run.state.existing_contributions.items, ["项目证据"]);
    const root = workspace === analysis.cwd ? f.home : projectDir;
    assert.equal(run.state.report_path, path.join(await realpath(root), "文献研究", session, "研究报告.md"));
    assert.equal(await readFile(run.state.report_path, "utf8"), out.text + "\n");
    assert.match(out.text, /^提取报告\n\n## 本轮论文文件/);
    const paper = run.state.paper_files[0];
    assert.equal(paper.title, "嵌入式研究 [样例]");
    assert.deepEqual(run.state.paper_file_issues, []);
    assert(steps.findIndex(e => e.node === "export_papers") < steps.findIndex(e => e.node === "extract"));
    for (const [index, label] of ["原文", "中文版", "中英对照版"].entries()) {
      const file = paper.files[index];
      assert.deepEqual(file, { label, path: `论文/PAPER001/${label}.pdf` });
      assert.equal(await readFile(path.join(path.dirname(run.state.report_path), file.path), "utf8"), Object.values(papers)[index]);
      assert(out.text.includes(`[${label}](${encodeURI(file.path)})`));
    }
    assert.deepEqual(run.state.paper_analysis, ["zotero://select/library/items/TEST1234"]);
    assert.deepEqual(run.state.innovations, ["实验假设"]);
    const input = steps.find(e => e.node === "process_papers/process").input;
    assert.equal(input.project, project);
    assert.equal(input.input, run.state.research_summary);
    if (topic) assert.equal(input.input, topic);
    else assert.match(input.input, /项目工作区/);
  }
});

test("paper translation runs eight visible Agent branches and joins their results once", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const recipe = path.join(f.home, "translation.py");
  await writeFile(recipe, `from pathlib import Path
import time
def resolve(state, common, folder):
    return {"papers": [{"key": str(index)} for index in range(8)]}
def translate_worker(state, context, common, folder, command, bridge, index):
    directory = Path(context.request["runDirectory"])
    (directory / f"slot-{index}.ready").touch()
    deadline = time.monotonic() + 5
    while len(list(directory.glob("slot-*.ready"))) < 8:
        if time.monotonic() > deadline:
            raise RuntimeError("All eight branches must be live")
        time.sleep(.04)
    node = context.nodes[context.current_node.get()]
    update = context.agent(node["agentId"], node["prompt"], "paper_segment", {"segment": str(index)}, ["segment"], context_key="")
    return {"paper_results": {state["papers"][index]["key"]: update["paper_segment"]}}
def archive(state, common, folder):
    assert len(state["paper_results"]) == 8
    assert set(state["paper_results"].values()) == {"测试处理结果"}
    return {"output": "8 papers"}
`, "utf8");
  const workflow = translationWorkflow({ script: recipe, zotero: recipe, bridge: "", command: [] });
  assert.deepEqual(validateWorkflow(workflow, [f.agent]), []);
  f.settings.workflows = [{ id: workflow.id, draft: workflow, published: workflow }];
  await f.save();
  const result = await f.invoke({ workflow: workflow.id });
  assert.equal(result.text, "8 papers");
  const agentIds = workflow.nodes.filter(node => node.type === "agent").map(node => node.id).sort();
  assert.equal(agentIds.length, 8);
  assert.deepEqual(f.events.filter(event => event.type === "usage").map(event => event.node).sort(), agentIds);
  assert.equal(f.events.filter(event => event.type === "node_start" && event.node === "archive").length, 1);
});

test("workflow validation checks data, references, complete paths and branch fallback", () => {
  const flow = createWorkflow("", "code");
  assert.deepEqual(validateWorkflow(flow), []);
  flow.fields.push({ name: "class", type: "string", default: 42, reducer: "append" });
  flow.edges[1].condition = { field: "missing", op: "eq", value: true };
  const errors = validateWorkflow(flow).join(" ");
  assert.match(errors, /字段名无效/); assert.match(errors, /默认值与类型/); assert.match(errors, /否则/); assert.match(errors, /有效的 State/);
  assert.match(generateWorkflowCode(createWorkflow("", "code")), /StateGraph\(WorkflowState\)/);
});
test("external CLI adapter preserves permissions, reuses completed output and counts usage once", async t => {
  const f = await fixture(t);
  const job = { agent: f.agent, core, cwd: f.home, prompt: "hello", cacheFile: path.join(f.home, "agent-cache.json") };
  const result = await executeAgent(job);
  assert.equal(result.text, "测试处理结果"); assert.equal(result.usage.input, 9);
  assert.deepEqual((await executeAgent(job)).usage, {});
  const calls = (await readFile(path.join(f.home, "agent-calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(calls.length, 1); assert(calls[0].includes("read-only")); assert(calls[0].includes("never"));
  const cmd = path.join(f.home, "fake.cmd");
  await writeFile(cmd, '@"%~dp0\\fake-harness.mjs" %*');
  assert.equal(resolveLaunch(cmd, process.execPath).args[0], path.join(f.home, "fake-harness.mjs"));
  await assert.rejects(() => executeAgent({ ...job, agent: { ...f.agent, enabled: false } }), /未接入/);
});
test("Codex receives a long workflow prompt byte-for-byte on stdin for new and resumed turns", async t => {
  const f = await fixture(t);
  const fake = path.join(f.home, "fake-codex.mjs");
  await writeFile(fake, `import { createHash } from "node:crypto";
    if(process.argv.at(-1) !== "-") process.exit(2);
    const hash = createHash("sha256");
    for await(const block of process.stdin) hash.update(block);
    const text = JSON.stringify({digest:hash.digest("hex"),resume:process.argv.includes("resume")});
    console.log(JSON.stringify({type:"thread.started",thread_id:"5a8079bf-d24e-4c6a-93b8-df9667bf0955"}));
    console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text}}));
    console.log(JSON.stringify({type:"turn.completed"}));`);
  const prompt = "86 篇候选，保留全文摘要。\n".repeat(6000);
  const job = { core, cwd: f.home, prompt, cacheFile: path.join(f.home, "long-codex.json"),
    agent: { ...f.agent, id: "codex", launch: { executable: process.execPath, args: [fake] } } };
  const adapter = (await import(pathToFileURL(path.join(core, "plugins/codex/agent.ts")).href)).default;
  const digest = createHash("sha256").update(adapter.command({ prompt, access: "read", program: "codex" }).at(-1)).digest("hex");
  assert.deepEqual(JSON.parse((await executeAgent(job)).text), { digest, resume: false });
  await writeFile(job.cacheFile, JSON.stringify({ session: "5a8079bf-d24e-4c6a-93b8-df9667bf0955" }));
  assert.deepEqual(JSON.parse((await executeAgent(job)).text), { digest, resume: true });
});
test("Harness receives a long workflow prompt byte-for-byte on stdin", async t => {
  const f = await fixture(t);
  const fake = path.join(f.home, "fake-dsh.mjs");
  await writeFile(fake, `import { createHash } from "node:crypto";
    if(process.argv.at(-1) !== "-") process.exit(2);
    const hash = createHash("sha256");
    for await(const block of process.stdin) hash.update(block);
    console.log(JSON.stringify({type:"session",sessionId:"long-prompt-session"}));
    console.log(JSON.stringify({type:"final",text:hash.digest("hex"),reason:{kind:"completed"}}));`);
  const prompt = "86 篇候选论文摘要，用于相关性筛选。\n".repeat(10000);
  const job = { core, cwd: f.home, prompt, cacheFile: path.join(f.home, "long-harness.json"),
    agent: { ...f.agent, launch: { executable: process.execPath, args: [fake] } } };
  assert.equal((await executeAgent(job)).text, createHash("sha256").update(prompt).digest("hex"));
});
test("a Feishu card attachment is readable through the workflow attachment field", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const directory = path.join(f.home, "desk", "feishu-attachments");
  await mkdir(directory);
  const attachment = { name: "资料.txt", path: path.join(directory, "fixture-资料.txt"), size: Buffer.byteLength("附件内容") };
  await writeFile(attachment.path, "附件内容");
  f.workflow.fields.push({ name: "attachments", type: "list", default: [], reducer: "replace" });
  f.workflow.nodes[0].code = 'from pathlib import Path\nreturn {"output": Path(state["attachments"][0]["path"]).read_text(encoding="utf-8")}';
  await f.save();
  const context = path.join(f.home, "feishu-context.json");
  await writeFile(context, JSON.stringify({
    answers: [],
    events: [{
      source: feishuSource, type: feishuWorkspaceEvent("e4e6d81a-8450-40d8-9ec0-94c59d6c5464"),
      detail: feishuDispatchDetail(f.workflow.id, "读取附件", { workspaceAccess: "edit", attachments: [attachment] }),
    }],
  }));
  const result = await f.invoke({ workflow: "auto", context });
  assert.equal(result.error, undefined);
  assert.equal(result.text, "附件内容");
  const record = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")));
  assert.deepEqual(record.initialState.attachments, [attachment]);
  assert.deepEqual(record.events[0].attachments, [attachment]);
  assert.equal(record.input, "读取附件");
});

test("real LangGraph runs generated Python and checkpoints the result", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  f.settings.router.mode = "agent"; await f.save();
  const result = await f.invoke(); assert.equal(result.error, undefined); assert.equal(result.text, "中文输入");
  assert(f.events.some(event => event.type === "node_end"));
  const record = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")));
  assert.equal(record.status, "done"); assert.equal(record.state.output, "中文输入");
  assert.equal(record.dispatch.mode, "direct", "a specified workflow must bypass the configured routing Agent");
  assert.equal(record.nodes.process.status, "completed");
  assert.equal(record.nodes.process.input.input, "  中文输入  ");
  assert(record.nodes.process.durationMs >= 0);
  assert(f.events.some(event => event.type === "state_update"));
  assert(f.events.some(event => event.type === "checkpoint" && event.id));
  const desk = new DeskService({ home: f.home });
  const database = path.join(f.home, "desk/runs/flow-test/checkpoints.sqlite");
  const databaseBefore = await readFile(database);
  const checkpoints = await desk.workflowCheckpoints({ id: "flow-test" });
  assert(checkpoints.checkpoints.length >= 3);
  assert.equal(checkpoints.checkpoints[0].state.output, "中文输入");
  assert(checkpoints.checkpoints.some(item => item.next.includes("process")));
  assert(checkpoints.checkpoints[0].changed.includes("output"));
  assert.deepEqual(checkpoints.checkpoints[0].nodes, ["process"]);
  assert.deepEqual(await readFile(database), databaseBefore, "viewing checkpoints cannot modify the database");
  const older = await desk.workflowCheckpoints({ id: "flow-test", before: checkpoints.checkpoints[0].id });
  assert(older.checkpoints.every(item => item.id < checkpoints.checkpoints[0].id));
  await assert.rejects(desk.workflowCheckpoints({ id: "../outside" }), /编号无效/);
  const length = f.events.length; assert((await f.invoke()).cached); assert.equal(f.events.length, length + 2);
});

test("manual retry keeps the snapshot, skips completed nodes and preserves task identity", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const previous = process.env.AGENT_AUTOLOOP_RUN;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_AUTOLOOP_RUN;
    else process.env.AGENT_AUTOLOOP_RUN = previous;
  });
  const count = file => `from pathlib import Path
counter = Path("${file}")
counter.write_text((counter.read_text() if counter.exists() else "") + "x")`;
  f.workflow.nodes[0].code = `${count("prepared.txt")}
return {"output": "原流程已准备"}`;
  f.workflow.nodes.push(
    { id: "peer", name: "同批完成节点", type: "python", code: `${count("peer.txt")}\nreturn {}` },
    { id: "retry_step", name: "失败步骤", type: "python", code: `${count("attempted.txt")}
import time
time.sleep(0.35)
if not Path("ready.txt").exists():
    raise RuntimeError("等待依赖就绪")
return {"output": state["output"] + "，重试成功"}` },
  );
  f.workflow.edges = [
    ["__start__", "process"], ["process", "peer"], ["process", "retry_step"],
    ["peer", "__end__"], ["retry_step", "__end__"],
  ].map(([source, target], index) => ({ id: String(index), source, target }));
  await f.save();
  const desk = new DeskService({ home: f.home, root: core, node: process.execPath });
  process.env.AGENT_AUTOLOOP_RUN = "70";
  await f.invoke({ session: "failed-attempt", "workspace-access": "full" });
  const failed = await desk.platform.runRecord("failed-attempt");
  assert.equal(failed.status, "failed");
  assert.equal(failed.manualRetry, true);
  assert.match(failed.error, /等待依赖就绪/);
  assert.equal(await readFile(path.join(f.home, "peer.txt"), "utf8"), "x");
  const cache = path.join(f.home, "desk", "runs", failed.id, "agent-cache", "research-methods");
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(cache, "validated.json"), "validated batch");
  assert.deepEqual(await desk.taskFollowups.enqueueRetry({ runId: failed.id }), { queued: true });
  assert.deepEqual(await desk.taskFollowups.enqueueRetry({ runId: failed.id }), { duplicate: true });
  const [request] = await readdir(path.join(f.home, "desk", "task-followups"));
  const entry = await desk.taskFollowups.read(request.slice(0, -5));
  const context = path.join(f.home, "retry-context.json");
  await writeFile(context, JSON.stringify({
    events: [{ source: followupSource, type: followupType(entry.workspaceId), subject: entry.id, detail: entry.id }],
  }));
  await writeFile(path.join(f.home, "ready.txt"), "ready");
  assert.equal((await f.invoke({ session: failed.id })).cached, true);
  f.workflow.nodes.at(-1).code = 'raise RuntimeError("不能执行已经改过的工作流")';
  await f.save();
  process.env.AGENT_AUTOLOOP_RUN = "71";
  const result = await f.invoke({ session: "retried-attempt", context });
  assert.equal(result.text, "原流程已准备，重试成功", result.error);
  const retry = await desk.platform.runRecord("retried-attempt");
  assert.equal(retry.retryOf, failed.id);
  assert.equal(retry.taskId, failed.taskId);
  assert.equal(retry.taskContext, failed.taskContext);
  assert.equal(retry.workspaceId, failed.workspaceId);
  assert.equal(retry.workspaceAccess, "full");
  assert.equal(retry.originAutoloopRun, 71);
  assert.equal(await readFile(path.join(f.home, "desk", "runs", retry.id, "agent-cache", "research-methods", "validated.json"), "utf8"),
    "validated batch");
  assert.equal(await readFile(path.join(f.home, "prepared.txt"), "utf8"), "x");
  assert.equal(await readFile(path.join(f.home, "peer.txt"), "utf8"), "x");
  assert.equal(await readFile(path.join(f.home, "attempted.txt"), "utf8"), "xx");
  assert.equal((await desk.platform.runRecord(failed.id)).status, "failed");
  assert((await desk.platform.checkpoints({ id: retry.id })).checkpoints.some(item => item.id === failed.checkpointId));
});

test("checkpoint actions require a current, finished task with an enabled workflow", () => {
  const current = { id: "run", taskId: 2, workflowId: "flow", state: "done", hasWorkflow: true };
  const workflows = [{ id: current.workflowId, published: {} }];
  const reason = fields => checkpointResumeError({ ...current, ...fields }, [current], workflows);
  assert.equal(reason({}), "");
  assert.equal(reason({ state: "failed" }), "");
  assert.match(reason({ test: true }), /测试/);
  assert.match(reason({ taskId: undefined }), /任务/);
  assert.match(reason({ state: "running" }), /已结束/);
  assert.match(reason({ hasWorkflow: false }), /任务/);
  assert.match(checkpointResumeError(current, [{ ...current, id: "newer" }, current], workflows), /最新/);
  assert.match(checkpointResumeError(current, [current], [{ ...workflows[0], enabled: false }]), /未启用/);
});

test("checkpoint resume can use the latest workflow without repeating completed nodes", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const previousRun = process.env.AGENT_AUTOLOOP_RUN;
  t.after(() => {
    if (previousRun === undefined) delete process.env.AGENT_AUTOLOOP_RUN;
    else process.env.AGENT_AUTOLOOP_RUN = previousRun;
  });
  const count = file => `from pathlib import Path
counter = Path("${file}")
counter.write_text((counter.read_text() if counter.exists() else "") + "x")`;
  f.workflow.nodes[0].code = `${count("resume-prepared.txt")}
return {"output": "第一阶段"}`;
  f.workflow.nodes.push({
    id: "finish",
    name: "完成阶段",
    type: "python",
    code: `${count("resume-finish-old.txt")}
return {"output": "旧版完成"}`,
  });
  f.workflow.edges = [
    { id: "start", source: "__start__", target: "process" },
    { id: "next", source: "process", target: "finish" },
    { id: "end", source: "finish", target: "__end__" },
  ];
  await f.save();
  const desk = new DeskService({ home: f.home, root: core, node: process.execPath });
  process.env.AGENT_AUTOLOOP_RUN = "172";
  const first = await f.invoke({ session: "checkpoint-source" });
  assert.equal(first.text, "旧版完成", first.error);
  const source = await desk.platform.runRecord("checkpoint-source");
  const beforeFinish = (await desk.workflowCheckpoints({ id: source.id })).checkpoints
    .find(item => item.next.includes("finish"));
  assert(beforeFinish, "the workflow should expose the checkpoint before the final node");

  f.workflow.nodes.at(-1).code = `${count("resume-finish-new.txt")}
return {"output": "新版完成"}`;
  await f.save();
  assert.deepEqual(await desk.taskFollowups.enqueueRetry({
    runId: source.id, checkpointId: beforeFinish.id, latest: true,
  }), { queued: true });
  const [request] = await readdir(path.join(f.home, "desk", "task-followups"));
  const entry = await desk.taskFollowups.read(request.slice(0, -5));
  assert.equal(entry.retryLatest, true);
  const context = path.join(f.home, "checkpoint-resume-context.json");
  await writeFile(context, JSON.stringify({
    events: [{ source: followupSource, type: followupType(entry.workspaceId), subject: entry.id, detail: entry.id }],
  }));
  process.env.AGENT_AUTOLOOP_RUN = "173";
  const result = await f.invoke({ session: "checkpoint-latest", context });
  const resumed = await desk.platform.runRecord("checkpoint-latest");
  assert.equal(result.text, "新版完成", resumed.error || result.error);
  assert.equal(resumed.retryOf, source.id);
  assert.equal(resumed.resumedWithLatest, true);
  assert.equal(resumed.nodes.process?.status, "completed");
  assert.equal(resumed.nodes.finish.output.output, "新版完成");
  assert(f.events.some(event => event.restoredNodes && event.id === beforeFinish.id &&
    event.next.includes("finish") && event.state.output === "第一阶段"));
  assert.match(resumed.workflow.nodes.at(-1).code, /新版完成/);
  assert.equal(await readFile(path.join(f.home, "resume-prepared.txt"), "utf8"), "x");
  assert.equal(await readFile(path.join(f.home, "resume-finish-old.txt"), "utf8"), "x");
  assert.equal(await readFile(path.join(f.home, "resume-finish-new.txt"), "utf8"), "x");
  assert.equal((await desk.platform.runRecord(source.id)).status, "done");
});

test("rewinding to an Agent with a changed model cannot return its later cached answer", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t, "single");
  const previous = process.env.AGENT_AUTOLOOP_RUN;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_AUTOLOOP_RUN;
    else process.env.AGENT_AUTOLOOP_RUN = previous;
  });
  await writeFile(f.agent.launch.args[0], `import { readFileSync } from "node:fs";
const [{ config }] = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--patch") + 1]));
console.log(JSON.stringify({ type: "final", text: config.model, reason: { kind: "completed" } }));`);
  f.agent.model = "provider/first";
  await f.save();
  const desk = new DeskService({ home: f.home, root: core, node: process.execPath });
  process.env.AGENT_AUTOLOOP_RUN = "174";
  const first = await f.invoke({ session: "old-model" });
  assert.equal(first.text, "first", first.error);
  const point = (await desk.workflowCheckpoints({ id: "old-model" })).checkpoints.find(item => item.next.includes("process"));
  assert(point);
  f.agent.model = "provider/second";
  await f.save();
  assert.deepEqual(await desk.taskFollowups.enqueueRetry({
    runId: "old-model", checkpointId: point.id, latest: true,
  }), { queued: true });
  const [request] = await readdir(path.join(f.home, "desk", "task-followups"));
  const entry = await desk.taskFollowups.read(request.slice(0, -5));
  const context = path.join(f.home, "model-resume.json");
  await writeFile(context, JSON.stringify({
    events: [{ source: followupSource, type: followupType(entry.workspaceId), subject: entry.id, detail: entry.id }],
  }));
  process.env.AGENT_AUTOLOOP_RUN = "175";
  const resumed = await f.invoke({ session: "new-model", context });
  assert.equal(resumed.text, "second", resumed.error);
  assert.equal((await desk.platform.runRecord("old-model")).state.output, "first");

  // A publication may change again between queuing and starting the worker.
  f.workflow.nodes[0].id = "replacement";
  f.workflow.edges[0].target = "replacement";
  f.workflow.edges[1].source = "replacement";
  await f.save();
  process.env.AGENT_AUTOLOOP_RUN = "176";
  await f.invoke({ session: "missing-agent-node", context });
  const missing = await desk.platform.runRecord("missing-agent-node");
  assert.equal(missing.status, "failed");
  assert.match(missing.error, /后续节点/);
  assert(!missing.state?.output, "do not copy a later answer when the selected step has disappeared");
});

test("checkpoint lookup before graph startup creates no database and executes no workflow code", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const directory = path.join(f.home, "desk/runs/queued");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "run.json"), JSON.stringify({ id: "queued", workflow: f.workflow }));
  await writeFile(path.join(directory, "workflow.py"), 'raise RuntimeError("must not execute")');
  assert.deepEqual(await new DeskService({ home: f.home }).workflowCheckpoints({ id: "queued" }), { checkpoints: [], hasMore: false });
  assert(!existsSync(path.join(directory, "checkpoints.sqlite")));
});

test("running graph exposes committed State and readable checkpoints before the next node finishes", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  f.workflow.nodes.push({ id: "slow", name: "慢步骤", type: "python", code: 'import time\ntime.sleep(2)\nreturn {"output": "最终结果"}', x: 550, y: 90 });
  f.workflow.edges = [{ id: "start", source: "__start__", target: "process" }, { id: "next", source: "process", target: "slow" }, { id: "end", source: "slow", target: "__end__" }];
  await f.save();
  const execution = f.invoke();
  let live, checkpoints;
  try {
    for (let index = 0; index < 60; index++) {
      live = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")).catch(() => "{}"));
      if (live.nodes?.slow?.status === "running" && live.state?.output === "中文输入") {
        checkpoints = await new DeskService({ home: f.home }).workflowCheckpoints({ id: "flow-test" });
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally { await execution; }
  assert.equal(live.nodes.slow.status, "running");
  assert.equal(live.nodes.slow.input.output, "中文输入");
  assert(checkpoints.checkpoints.some(item => item.state.output === "中文输入" && item.next.includes("slow")));
  assert.equal(JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json"))).state.output, "最终结果");
});
test("development approvals preserve full results and send revisions back to the original session", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t, "single");
  const original = f.workflow;
  original.name = "基础开发";
  original.fields.push(...["codex_result", "review_decision"].map(name => ({ name, type: "string", default: "", reducer: "replace" })),
    { name: "needs_review", type: "boolean", default: true, reducer: "replace" });
  original.nodes[0].outputField = "codex_result";
  original.nodes.push(
    { id: "review_check", type: "python", code: [
      "data = json.loads(state['codex_result'])",
      "if not isinstance(data.get('needs_review'), bool):",
      "    return {'output': '无效结果', 'needs_review': True}",
      "return {'output': data['result'], 'needs_review': data['needs_review']}",
    ].join("\n") },
    { id: "review", type: "approval", question: "结果是否通过？", options: ["同意", "拒绝"], outputField: "review_decision" },
    { id: "finish", type: "python", code: [
      "decision = state.get('review_decision')",
      "if decision:",
      "    return {'output': '审核结果 · ' + decision + '\\n\\n' + state['output']}",
      "return {}",
    ].join("\n") },
  );
  original.edges = [
    { source: "__start__", target: "process" }, { source: "process", target: "review_check" },
    { source: "review_check", target: "review", condition: { field: "needs_review", op: "eq", value: true } },
    { source: "review_check", target: "finish" }, { source: "review", target: "finish" }, { source: "finish", target: "__end__" },
  ].map((edge, id) => ({ id: String(id), ...edge }));
  const workflow = prepareBasicDevelopment(original);
  assert.equal(prepareBasicDevelopment(workflow), workflow);
  assert.deepEqual(prepareBasicDevelopment(addExecutionApproval(original)).edges, workflow.edges);
  assert.equal(workflow.nodes.filter(node => node.type === "agent").length, 1);
  assert(!workflow.nodes.some(node => node.id === "review_resolution"));
  assert(workflow.edges.some(edge => edge.source === "review" && edge.target === "review_dispatch"));
  for (const id of ["review_dispatch", "approve_plan"])
    assert(workflow.edges.some(edge => edge.source === id && edge.target === "process" && edge.feedback));
  assert.deepEqual(validateWorkflow(workflow, f.settings.agents), []);
  f.settings.workflows[0] = { id: workflow.id, draft: workflow, published: workflow };
  await f.save();
  const body = "## 已执行方案\n\n1. 打开应用的消息接入设置，选择飞书。\n2. 填写 App ID 和 App Secret，然后选择保存并连接。\n3. 打开工作流的设置并指定默认工作区。\n\n**验证方法**\n\n在手机上提交一条测试任务，确认任务卡片能收到完整结果。";
  const revisedBody = "已补测试。\n\n" + body + "\n\n4. 在桌面运行记录里核对任务和最终结果。";
  await writeFile(f.settings.agents[0].launch.args[0], `
    let prompt = '';
    for await (const block of process.stdin) prompt += block;
    const executing = prompt.includes('方案选择：同意');
    const refusing = prompt.includes('方案选择：拒绝');
    const revisePlan = refusing && prompt.includes('缩小改动范围');
    const revising = prompt.includes('审核选择：要求修改') || prompt.includes('审核选择：通过') && prompt.includes('复核后补测试');
    const approved = prompt.includes('审核选择：通过') && !revising;
    if (executing && (!/上一轮结果：(改动范围|缩小后的方案)/.test(prompt) || !prompt.includes('审批补充'))) process.exit(1);
    if (refusing && !prompt.includes('上一轮结果：改动范围')) process.exit(1);
    if (revising && (!prompt.includes('复核后补测试') || !prompt.includes('上一轮结果：改动范围') ||
      !prompt.includes('写出可直接使用的完整正文'))) process.exit(1);
    if (approved) process.exit(1);
    const sessionOption = process.argv.indexOf('--session-id');
    if ((executing || refusing || revising) &&
        (sessionOption === -1 || process.argv[sessionOption + 1] !== 'existing-development-session')) process.exit(1);
    let result = executing ? ${JSON.stringify(body)} : revising ? ${JSON.stringify(revisedBody)} : '改动范围';
    if (refusing) result = revisePlan ? '缩小后的方案' : '执行方案已拒绝';
    const reply = { result, needs_review: true, continue_after_approval: !prompt.includes('只审核结果') };
    console.log(JSON.stringify({ type: 'session', sessionId: 'existing-development-session' }));
    console.log(JSON.stringify({ type: 'final', text: JSON.stringify(reply), reason: { kind: 'completed' } }));
  `);

  const answer = path.join(f.home, "answer.json");
  async function respond(session, choice, text = "") {
    const { interrupt } = JSON.parse(await readFile(path.join(f.home, "desk", "runs", session, "run.json")));
    await writeFile(answer, JSON.stringify({ answers: [{ ...workflowApprovalIdentity(session, interrupt.id), title: interrupt.title,
      choice, chosen: interrupt.options[choice], text }] }));
    return f.invoke({ session, context: answer });
  }
  async function assertCompletionCard(session, expected) {
    const { runs } = await new DeskService({ home: f.home }).platform.snapshot();
    const flow = runs.find(run => run.id === session);
    const result = taskRunResult({ state: "done", summary: "简短回执" }, flow);
    assert.deepEqual(result, { success: true, summary: expected });
    const card = statusCard({ status: "已完成", summary: result.summary, taskId: 74 });
    assert.equal(card.elements.find(element => element.tag === "markdown").content, expected);
  }
  const planTitle = "是否同意按此方案继续执行？";
  assert.match((await f.invoke({ session: "approved-plan" })).text, new RegExp(planTitle));
  assert.match((await respond("approved-plan", 0, "审批补充")).text, /结果是否通过？/);
  const approvedBody = "审核结果 · 通过\n\n" + body;
  assert.equal((await respond("approved-plan", 0)).text, approvedBody);
  await assertCompletionCard("approved-plan", approvedBody);
  const processVisits = () => f.events.filter(event => event.type === "node_end" && event.node === "process").length;
  assert.equal(processVisits(), 2);
  assert(f.events.some(event => event.type === "edge_taken" && event.source === "review_dispatch" && event.target === "finish"));
  assert(f.events.some(event => event.type === "edge_taken" && event.source === "approve_plan" && event.target === "process"));

  await f.invoke({ session: "declined-plan" });
  assert.match((await respond("declined-plan", 1)).text, /执行方案已拒绝/);
  assert.equal(processVisits(), 4);
  assert.match((await f.invoke({ session: "declined-plan", context: answer })).text, /执行方案已拒绝/);
  assert.equal(processVisits(), 4);
  await f.invoke({ session: "revised-plan" });
  assert.match((await respond("revised-plan", 1, "缩小改动范围")).text, new RegExp(planTitle));
  assert.equal(processVisits(), 6);
  assert.match((await f.invoke({ session: "revised-plan", context: answer })).text, new RegExp(planTitle));
  assert.equal(processVisits(), 6);
  assert.match((await respond("revised-plan", 0, "审批补充")).text, /结果是否通过？/);
  assert.equal(processVisits(), 7);
  assert.match((await f.invoke({ session: "review-only", input: "只审核结果" })).text, /结果是否通过？/);
  const revision = await respond("review-only", 1, "复核后补测试");
  assert.match(revision.text, /已补测试/);
  const beforeDuplicate = processVisits();
  assert.equal((await f.invoke({ session: "review-only", context: answer })).text, revision.text);
  assert.equal(processVisits(), beforeDuplicate);
  assert.equal((await respond("review-only", 2, "终止并保留记录")).text, "审核结果 · 终止\n\n" + revisedBody);
  assert.equal(processVisits(), beforeDuplicate);

  await f.invoke({ session: "pass-with-opinion", input: "只审核结果" });
  assert.match((await respond("pass-with-opinion", 0, "复核后补测试")).text, /已补测试/);
  assert(f.events.some(event => event.type === "edge_taken" && event.source === "review_dispatch" && event.target === "process"));
  const approvedRevision = "审核结果 · 通过\n\n" + revisedBody;
  assert.equal((await respond("pass-with-opinion", 0, " \t ")).text, approvedRevision);
  await assertCompletionCard("pass-with-opinion", approvedRevision);
  assert.equal(processVisits(), beforeDuplicate + 2);
});

test("approval resumes the saved graph and branches on the user's actual choice", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const w = f.workflow;
  w.fields.push({ name: "approved", type: "boolean", default: false, reducer: "replace" });
  w.nodes[0].code = 'from pathlib import Path\np = Path("executions.txt")\np.write_text(p.read_text() + "x" if p.exists() else "x")\nreturn {"output": state["input"].strip()}';
  w.nodes.push({ id: "approve", name: "确认", type: "approval", question: "是否继续？", options: ["继续", "取消"], outputField: "approved" }, { id: "accepted", name: "通过", type: "set", updates: { output: "已同意" } }, { id: "rejected", name: "取消", type: "set", updates: { output: "已取消" } });
  w.edges = [{ source: "__start__", target: "process" }, { source: "process", target: "approve" }, { source: "approve", target: "accepted", condition: { field: "approved", op: "eq", value: true } }, { source: "approve", target: "rejected" }, { source: "accepted", target: "__end__" }, { source: "rejected", target: "__end__" }].map((edge, i) => ({ ...edge, id: `edge-${i}` }));
  await f.save();
  const waiting = await f.invoke(); assert.equal(waiting.error, undefined); assert.match(waiting.text, /agent-autoloop/);
  const pausedRecord = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")));
  assert.equal(pausedRecord.nodes.approve.status, "waiting");
  const pausedCheckpoints = await new DeskService({ home: f.home }).workflowCheckpoints({ id: "flow-test" });
  assert(pausedCheckpoints.checkpoints[0].next.includes("approve"));
  const revised = structuredClone(w); revised.nodes.find(node => node.id === "rejected").updates.output = "新版取消结果";
  const updated = await new DeskService({ home: f.home }).saveWorkflow({ workflow: revised });
  assert.equal(updated.workflows[0].published.nodes.find(node => node.id === "rejected").updates.output, "新版取消结果");
  assert.equal(JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json"))).workflow.nodes.find(node => node.id === "rejected").updates.output, "已取消");
  // Mutating published configuration cannot alter the graph already waiting for approval.
  f.settings.workflows = []; await f.save();
  const context = path.join(f.home, "answer.json");
  await writeFile(context, JSON.stringify({ answers: [{ title: "是否继续？", choice: 1, chosen: "取消", text: "补充来源后再继续。" }] }));
  const done = await f.invoke({ context }); assert.equal(done.error, undefined); assert.equal(done.text, "已取消");
  const finishedRecord = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")));
  assert.deepEqual(finishedRecord.state.approval_comments, { approve: "补充来源后再继续。" });
  assert(finishedRecord.edges.some(edge => edge.source === "approve" && edge.target === "rejected"));
  assert(!finishedRecord.edges.some(edge => edge.source === "approve" && edge.target === "accepted"));
  assert.equal(await readFile(path.join(f.home, "executions.txt"), "utf8"), "x");
});
test("actual graph Agent node invokes registered CLI and appends messages", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t, "review");
  const result = await f.invoke(); assert.equal(result.error, undefined); assert.equal(result.text, "测试处理结果");
  const record = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")));
  assert.equal(record.state.review, "测试处理结果"); assert.equal(record.state.messages.length, 2);
  assert.equal(result.usage.input, 18); assert.equal(result.usage.output, 6);
  const traces = await readAgentTraces(path.join(f.home, "desk/runs/flow-test"));
  const trace = Object.values(traces)[0];
  assert(trace, "the workflow run must persist the Agent event trace");
  assert.equal(trace.status, "completed");
  assert(trace.records.some(record => record.event?.type === "final"));
});
test("formal tasks in the same workflow and directory have isolated conversations", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t, "single");
  f.workflow.nodes[0].readSharedContext = true;
  f.workflow.nodes[0].contextKey = randomUUID();
  await writeFile(f.agent.launch.args[0], `
    import { randomUUID } from 'node:crypto';
    import { appendFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const marker = args.indexOf('--session-id');
    const resume = marker < 0 ? null : args[marker + 1];
    const access = args[args.indexOf('--permission-mode') + 1];
    const session = resume || randomUUID();
    appendFileSync('retained-calls.jsonl', JSON.stringify({ resume, session, access }) + '\\n');
    console.log(JSON.stringify({ type: 'session', sessionId: session }));
    console.log(JSON.stringify({ type: 'final', text: '测试处理结果', reason: { kind: 'completed' } }));
  `);
  await f.save();
  const previous = process.env.AGENT_AUTOLOOP_RUN;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_AUTOLOOP_RUN;
    else process.env.AGENT_AUTOLOOP_RUN = previous;
  });
  process.env.AGENT_AUTOLOOP_RUN = "20";
  await f.invoke({ session: "task-a", input: "任务甲原话", "workspace-access": "full" });
  process.env.AGENT_AUTOLOOP_RUN = "21";
  await f.invoke({ session: "task-b", input: "任务乙原话", "workspace-access": "edit" });

  const id = "abcde".repeat(8);
  const workspaceId = await workspaceIdentity(f.home);
  await mkdir(path.join(f.home, "desk", "task-followups"));
  await writeFile(followupFile(f.home, id), JSON.stringify({
    id, taskId: 20, text: "任务甲补充", workflowId: f.workflow.id,
    workspaceId, contextId: "task-a", initialState: {}, workspaceAccess: "full",
  }));
  const context = path.join(f.home, "followup.json");
  await writeFile(context, JSON.stringify({
    events: [{ source: followupSource, type: followupType(workspaceId), subject: id, detail: id }],
  }));
  process.env.AGENT_AUTOLOOP_RUN = "22";
  await f.invoke({ session: "followup-a", context });
  const record = async session => JSON.parse(await readFile(path.join(f.home, "desk", "runs", session, "run.json")));
  const a = await record("task-a"), b = await record("task-b"), continuation = await record("followup-a");
  assert.equal(a.workspaceId, workspaceId);
  assert.equal(b.workspaceId, a.workspaceId);
  assert.equal(b.taskId, 21);
  assert.doesNotMatch(JSON.stringify(b.state.messages), /任务甲原话/);
  assert.equal(continuation.taskId, a.taskId);
  assert.equal(continuation.originAutoloopRun, 22);
  assert.equal(continuation.workspaceAccess, "full");
  assert.match(JSON.stringify(continuation.state.messages), /任务甲原话[\s\S]*任务甲补充/);
  assert.doesNotMatch(JSON.stringify(continuation.state.messages), /任务乙原话/);
  const calls = (await readFile(path.join(f.home, "retained-calls.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(calls.map(call => call.resume), [null, null, calls[0].session]);
  assert.notEqual(calls[0].session, calls[1].session);
  assert.deepEqual(calls.map(call => call.access), ["danger-full-access", "workspace-write", "danger-full-access"]);
  assert.equal(f.settings.agents[0].access, "read");
});

test("workflow context is shared by opted-in nodes, persists after approval and stays isolated from other workflows and draft runs", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t, "approval");
  const original = f.workflow.nodes[0];
  const agentNode = (id, readSharedContext) => ({
    ...original, id, name: id, readSharedContext,
    inputFields: id === "B" ? ["input", "messages"] : ["input"],
    prompt: `${id}\n{{input}}${id === "A" ? "" : "\n{{messages}}"}`,
  });
  const approval = { ...f.workflow.nodes[1], question: "是否继续共享流程？" };
  f.workflow.nodes = [agentNode("A", true), agentNode("B", false), approval, agentNode("C", true)];
  const order = ["__start__", "A", "B", approval.id, "C", "__end__"];
  f.workflow.edges = order.slice(1).map((target, index) => ({ id: `edge-${index}`, source: order[index], target }));
  const other = structuredClone(f.workflow);
  other.id = "isolated-flow";
  other.nodes = [agentNode("A", true)];
  other.edges = [{ id: "start-A", source: "__start__", target: "A" }, { id: "A-end", source: "A", target: "__end__" }];
  f.settings.workflows.push({ id: other.id, draft: other, published: other });
  await f.save();
  const callsFile = path.join(f.home, "context-calls.jsonl");
  await writeFile(f.agent.launch.args[0], `import { appendFileSync } from 'node:fs';
let prompt = '';
for await (const block of process.stdin) prompt += block;
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(prompt) + '\\n');
const node = prompt.split('\\n')[0];
console.log(JSON.stringify({ type: 'session', sessionId: 'context-test' }));
console.log(JSON.stringify({ type: 'final', text: '回复-' + node, reason: { kind: 'completed' } }));`);
  const calls = async () => (await readFile(callsFile, "utf8")).trim().split("\n").map(JSON.parse);
  const file = path.join(f.home, "desk/workflow-context.sqlite");
  const turns = () => {
    const database = new DatabaseSync(file);
    try { return database.prepare("SELECT workflow, run, messages FROM turns ORDER BY id").all(); }
    finally { database.close(); }
  };

  assert.equal((await f.invoke({ input: "第一轮原话" })).error, undefined);
  assert.equal((await calls()).length, 2);
  const [, b] = await calls();
  assert.doesNotMatch(b, /messages|回复-A/);
  assert.match(b, /第一轮原话/);
  assert.equal(turns().length, 0, "an interrupted run should not yet change the shared conversation");
  const answers = path.join(f.home, "answers.json");
  await writeFile(answers, JSON.stringify({ answers: [{ title: approval.question, choice: 0, chosen: "同意" }] }));
  assert.equal((await f.invoke({ context: answers })).text, "回复-C");
  const [, , c] = await calls();
  assert.match(c, /回复-A[\s\S]*回复-B/);
  assert.deepEqual(JSON.parse(turns()[0].messages).map(message => message.content || message.output), ["第一轮原话", "回复-A", "回复-B", "回复-C"]);

  const runFile = path.join(f.home, "desk/runs/flow-test/run.json");
  const record = JSON.parse(await readFile(runFile, "utf8"));
  record.status = "failed";
  await writeFile(runFile, JSON.stringify(record));
  assert.equal((await f.invoke()).text, "回复-C");
  assert.equal(turns().length, 1);
  assert.equal((await calls()).length, 3);

  const second = { session: "second-turn", input: "第二轮原话" };
  assert.equal((await f.invoke(second)).error, undefined);
  const [, , , nextA, nextB] = await calls();
  assert.match(nextA, /第一轮原话[\s\S]*回复-C[\s\S]*第二轮原话/);
  assert.doesNotMatch(nextB, /第一轮原话|回复-A|回复-C/);
  assert.equal((await f.invoke({ ...second, context: answers })).text, "回复-C");
  assert.equal(turns().length, 2);
  assert.deepEqual(JSON.parse(turns()[1].messages).map(message => message.content || message.output), ["第二轮原话", "回复-A", "回复-B", "回复-C"]);

  assert.equal((await f.invoke({ session: "isolated", workflow: other.id, input: "另一工作流" })).text, "回复-A");
  assert.doesNotMatch((await calls()).at(-1), /第一轮原话|第二轮原话/);
  await mkdir(path.join(f.home, "desk/tests"));
  await writeFile(path.join(f.home, "desk/tests/draft-test.json"), JSON.stringify({ id: "draft-test", workflow: other }));
  assert.equal((await f.invoke({ session: "draft", workflow: other.id, testId: "draft-test", input: "测试输入" })).text, "回复-A");
  assert.doesNotMatch((await calls()).at(-1), /另一工作流/);
  assert.equal(turns().length, 3);
});

test("parallel approval nodes receive independent answers", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  f.workflow.fields.push(...["first", "second"].map(name => ({ name, type: "boolean", default: false, reducer: "replace" })));
  f.workflow.nodes = ["first", "second"].map(name => ({ id: `confirm_${name}`, name, type: "approval", question: `确认 ${name}？`, options: ["继续", "取消"], outputField: name }));
  f.workflow.edges = f.workflow.nodes.flatMap(node => [{ id: `start-${node.id}`, source: "__start__", target: node.id }, { id: `${node.id}-end`, source: node.id, target: "__end__" }]);
  await f.save();
  assert.equal((await f.invoke()).error, undefined);
  const context = path.join(f.home, "parallel-answer.json");
  const answers = [];
  for (let count = 0; count < 2; count++) {
    const record = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")));
    const first = record.interrupt.title.includes("first");
    answers.push({ title: record.interrupt.title, choice: first ? 0 : 1, chosen: first ? "继续" : "取消" });
    await writeFile(context, JSON.stringify({ answers }));
    assert.equal((await f.invoke({ context })).error, undefined);
  }
  const done = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")));
  assert.equal(done.status, "done"); assert.equal(done.state.first, true); assert.equal(done.state.second, false);
});
test("approval protocol handles empty output, rendered long titles and long session ids", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  f.workflow.fields.push({ name: "approved", type: "boolean", default: false, reducer: "replace" });
  f.workflow.nodes = [{ id: "confirm", name: "确认", type: "approval", question: "确认 {{input}}", options: ["继续", "取消"], outputField: "approved" }];
  f.workflow.edges = [{ id: "start", source: "__start__", target: "confirm" }, { id: "end", source: "confirm", target: "__end__" }];
  await f.save();
  assert.equal((await f.invoke({ input: "长内容".repeat(1000), session: "s".repeat(80) })).error, undefined);
});
test("desktop and Feishu reviewers receive the entire workflow output", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const { workflow } = f;
  workflow.fields.push({ name: "approved", type: "boolean", default: false, reducer: "replace" });
  workflow.nodes.push({ id: "review", type: "approval", question: "请审核", options: ["继续", "取消"], outputField: "approved" });
  workflow.edges[1].target = "review";
  workflow.edges.push({ id: "review-end", source: "review", target: "__end__" });
  await f.save();
  const text = "段落内容。\n\n".repeat(2400) + "审核正文末尾";
  const result = await f.invoke({ input: text });
  const [ask] = JSON.parse(result.text.match(/```agent-autoloop\n([\s\S]*?)\n```/)[1]).ask;
  assert.equal(ask.text.length, 4000);
  const sent = [];
  const card = { ...ask, id: 1, kind: "ask", createdAt: new Date().toISOString() };
  const native = { cards: [card], runs: [] };
  const desk = new DeskService({ home: f.home });
  await writeFile(path.join(f.home, "config.json"), "{}");
  desk.configuration = async () => ({ rules: { rules: [], agents: {}, sources: {} } });
  desk.request = async () => native;
  assert.equal((await desk.snapshot()).state.cards[0].text, text);
  const sentApproval = await syncFeishuApprovals({
    desk, settings: { appId: "cli_test", chat: "oc_test" }, state: native, offset: 0,
    transport: { async sendCard(_chat, first) { sent.push(first); return { message_id: "om_review" }; } },
  });
  assert.equal(sentApproval.failed, false);
  assert.equal(sentApproval.pages[0].parent, "om_review");
  const pages = sent.concat(sentApproval.pages[0].following);
  assert.equal(pages.map(page => page.body.elements.find(element => element.tag === "markdown").content).join(""), text);
  assert(sent[0].body.elements.some(element => element.name === "approval_form"));
});
test("router only dispatches a published workflow and refuses invented ids", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t); f.settings.router.mode = "agent"; await f.save();
  const chosen = await f.invoke({ workflow: "auto" }, { callAgent: async job => {
    assert.equal(job.agent.access, "read");
    return { text: JSON.stringify({ workflow_id: f.workflow.id, reason: "适合处理数据" }), usage: { input: 5 } };
  } });
  assert.equal(chosen.error, undefined); assert.equal(chosen.text, "中文输入"); assert.equal(chosen.usage.input, 5);
  const recorded = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")));
  assert.deepEqual(recorded.dispatch, { mode: "agent", agentId: "dsh", agentName: "DSH test" });
  assert.deepEqual((await new DeskService({ home: f.home }).getPlatform()).runs[0].dispatch, recorded.dispatch);
  const invalid = await f.invoke({ workflow: "auto", session: "invalid-router" }, { callAgent: async () => ({ text: '{"workflow_id":"invented"}' }) });
  assert.match(invalid.error, /候选清单之外/);
});
test("manual routing waits for a card answer and then executes the selected graph", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  assert.match((await f.invoke({ workflow: "auto" })).text, /选择工作流/);
  const context = path.join(f.home, "route.json");
  await writeFile(context, JSON.stringify({ answers: [{ title: "选择工作流", choice: 0, chosen: f.workflow.name }] }));
  assert.equal((await f.invoke({ workflow: "auto", context })).text, "中文输入");
  assert.equal(JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json"))).dispatch.mode, "manual");
});
test("enabled workflows apply valid saves automatically and keep the last runnable version for invalid drafts", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.home, "rules.json"), JSON.stringify({ timezone: "Asia/Shanghai", sources: { local: {} }, channels: {}, agents: { dsh: { name: "DSH", worker: "fixture", use: "dsh" } }, rules: [] }));
  await writeFile(path.join(f.home, "config.json"), JSON.stringify({ url: "http://127.0.0.1:3350", owner: "test-only" }));
  const desk = new DeskService({ home: f.home, root: core, validate: async () => {}, fetch: async () => ({ ok: true, json: async () => ({ runs: [], cards: [], lines: [] }) }) });
  let data = await desk.getPlatform(); const original = data.revision;
  f.workflow.nodes[0].code = 'return {"output": "changed"}';
  data = await desk.saveWorkflow({ revision: original, workflow: f.workflow });
  assert.equal(data.workflows[0].draft.nodes[0].code, data.workflows[0].published.nodes[0].code);
  assert.equal((await f.invoke({ session: "auto-updated" })).text, "changed");
  await assert.rejects(() => desk.saveWorkflow({ revision: original, workflow: f.workflow }), /设置已更新/);
  f.workflow.nodes[0].code = "return { broken syntax";
  data = await desk.saveWorkflow({ revision: data.revision, workflow: f.workflow });
  assert.equal(data.workflows[0].draft.nodes[0].code, f.workflow.nodes[0].code);
  assert.equal(data.workflows[0].published.nodes[0].code, 'return {"output": "changed"}');
  assert(data.workflows[0].errors.some(error => error.includes("Python 代码检查失败")));
  assert.equal(data.workflows[0].enabled, true);
  assert.equal((await f.invoke({ session: "last-valid" })).text, "changed");
  await assert.rejects(() => desk.saveWorkflow({ revision: data.revision, workflow: f.workflow, publish: true }), /Python 代码检查失败/);
  assert.equal((await desk.getPlatform()).revision, data.revision);
  const saved = await desk.saveTask({ revision: (await desk.configuration()).revision, name: "流程任务", workflowId: f.workflow.id, agent: "dsh", cwd: f.home, prompt: "处理内容", schedule: "manual" });
  assert.equal(saved.tasks[0].workflowId, f.workflow.id);
  assert(existsSync(path.join(f.home, "plugins/desk-flow/agent.ts")));
});

test("confirmed workflow deletion pauses referenced tasks and retains completed run history", async t => {
  const f = await fixture(t);
  const rulesFile = path.join(f.home, "rules.json");
  const rules = { agents: { bridge: { use: "desk-flow", command: ["--workflow", f.workflow.id] } },
    rules: [{ name: "saved-task", displayName: "保护任务", to: "bridge", when: { cron: "0 * * * *" } }] };
  const originalRules = JSON.stringify(rules);
  await writeFile(rulesFile, originalRules);
  const desk = new DeskService({ home: f.home });
  const state = { lines: [{ name: "saved-task", paused: null }], runs: [], cards: [] };
  const previousPause = { reason: "定时恢复", until: new Date(Date.now() + 60000).toISOString() };
  let concurrentEdit = false;
  desk.request = async (route, body) => {
    if (route === "/v1/state") return state;
    assert.equal(route, "/v1/rules/saved-task/pause");
    state.lines[0].paused = { reason: body.reason, until: body.until ?? null };
    if (concurrentEdit && !body.until) await writeFile(rulesFile, originalRules + "\n");
    return { changed: true };
  };
  const revision = (await desk.getPlatform()).revision;
  await assert.rejects(() => desk.deleteWorkflow({ id: f.workflow.id, revision }), /仍被任务引用.*保护任务/);
  const { tasks, taskRevision } = await desk.workflowDeletionPreview({ id: f.workflow.id });
  assert.deepEqual(tasks, ["保护任务"]);
  const input = { id: f.workflow.id, revision, taskRevision };
  state.runs.push({ rule: "saved-task", state: "queued" });
  await assert.rejects(() => desk.deleteWorkflow(input), /任务仍在运行/);
  state.runs.length = 0;
  const directory = path.join(f.home, "desk/runs/saved-run"); await mkdir(directory, { recursive: true });
  const runFile = path.join(directory, "run.json");
  await writeFile(runFile, JSON.stringify({ workflowId: f.workflow.id, status: "waiting", workflow: f.workflow, createdAt: new Date().toISOString() }));
  await assert.rejects(() => desk.deleteWorkflow(input), /仍在运行或等待确认/);
  const completed = JSON.stringify({ workflowId: f.workflow.id, status: "done", workflow: f.workflow, createdAt: new Date().toISOString(), state: { output: "保留结果" } });
  await writeFile(runFile, completed);
  state.lines[0].paused = previousPause;
  concurrentEdit = true;
  await assert.rejects(() => desk.deleteWorkflow(input), /任务配置已更新/);
  assert.deepEqual(state.lines[0].paused, previousPause);
  assert.equal((await desk.getPlatform()).workflows.length, 1);
  concurrentEdit = false;
  await writeFile(rulesFile, originalRules);
  const deleted = await desk.deleteWorkflow(input);
  assert.equal(deleted.workflows.length, 0);
  assert.match(state.lines[0].paused.reason, /工作流已删除/);
  assert.equal(state.lines[0].paused.until, null);
  assert.equal(await readFile(rulesFile, "utf8"), originalRules);
  assert.equal(await readFile(runFile, "utf8"), completed);
  for (const action of ["run", "resume"]) {
    await assert.rejects(() => desk.taskAction({ name: "saved-task", action }), /工作流已删除/);
  }
  await assert.rejects(() => desk.deleteWorkflow({ id: f.workflow.id, revision: deleted.revision }), /工作流不存在/);
});

test("a discovered but unavailable Agent cannot be used by a workflow", () => {
  const workflow = createWorkflow("claude");
  const errors = validateWorkflow(workflow, [{ id: "claude", enabled: true, installed: true, discovered: true, callable: false }]);
  assert(errors.some(error => error.includes("请选择已接入")));
});

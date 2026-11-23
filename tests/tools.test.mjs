import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { invokeNodeTool, startToolService } from "../backend/tool-service.mjs";
import { feishuTaskProgress, progressCommand } from "../backend/tool-progress.mjs";
import { executeWorkflowAgent } from "../runtime/workflow-agent.mjs";

test("progress questions are recognized without treating a new instruction as a query", () => {
  assert.deepEqual(progressCommand("现在做到哪了？"), {});
  assert.deepEqual(progressCommand("任务 #27 进度"), { number: 27 });
  assert.deepEqual(progressCommand("查一下现在的执行状态"), {});
  assert.equal(progressCommand("查一下进度，然后继续开发"), null);
});

test("Feishu progress reads the actual workflow and displays its active node", async () => {
  const flow = { id: "flow-repeat", state: "running", autoloopRun: 10 };
  const running = { activeNodes: ["codex"], workflow: { nodes: [{ id: "codex", name: "Codex 处理" }] } };
  const desk = { request: async () => ({ runs: [{ run: 10, state: "claimed" }] }),
    platform: { snapshot: async () => ({ runs: [flow] }), runRecord: async () => running } };
  const item = { eventId: 27, cardId: "om_task", workflow: { name: "基础开发" }, at: Date.now() - 12000 };
  assert.match(await feishuTaskProgress({ desk, deliveries: [item], replyTo: "om_task" }), /任务 #27 · 基础开发 · 执行中 · Codex 处理 · 用时/);
  assert.match(await feishuTaskProgress({ desk, deliveries: [item], number: 404 }), /当前私聊没有任务 #404/);
  flow.state = "done";
  item.doneAt = Date.now();
  item.cardSummary = "只给出了方案";
  assert.match(await feishuTaskProgress({ desk, deliveries: [item] }), /当前没有运行中或待审核的任务[\s\S]*流程已结束[\s\S]*只给出了方案/);
});

test("node tools enforce assignment, active-node identity, global switching and original screenshot request", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-tools-test-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = { tools: {} };
  const run = { status: "running", input: "截主屏", cwd: home, node: "allowed", activeNodes: ["allowed"], workflow: { nodes: [
    { id: "allowed", name: "运行节点", type: "agent", tools: ["task_progress", "desktop_capture"] },
    { id: "other", type: "agent", tools: [] },
  ] } };
  const desk = { home, platform: { read: async () => config, runRecord: async () => run } };
  const capture = { primary: async () => Buffer.from("screen fixture") };
  const close = await startToolService(desk, capture);
  t.after(close);
  const descriptor = JSON.parse(await readFile(path.join(home, "desk/tool-service.json"), "utf8"));
  const url = `http://127.0.0.1:${descriptor.port}/invoke`;
  const auth = { Authorization: `Bearer ${descriptor.token}` };
  const input = { tool: "task_progress", nodeId: "allowed", runId: "fixture" };
  assert.equal((await fetch(url, { method: "POST", body: JSON.stringify(input) })).status, 403);
  const queried = await fetch(url, { method: "POST", headers: auth, body: JSON.stringify(input) }).then(response => response.json());
  assert.match(queried.text, /执行中 · 运行节点/);
  await assert.rejects(invokeNodeTool(desk, capture, { ...input, nodeId: "other" }), /权限/);
  run.activeNodes = [];
  await assert.rejects(invokeNodeTool(desk, capture, input), /权限/);
  run.activeNodes = ["allowed"];
  config.tools.task_progress = false;
  await assert.rejects(invokeNodeTool(desk, capture, input), /停用/);
  const photo = { ...input, tool: "desktop_capture" };
  run.input = "请总结当前工作内容";
  await assert.rejects(invokeNodeTool(desk, capture, photo), /明确指定/);
  run.input = "截主屏";
  const { file } = await invokeNodeTool(desk, capture, photo);
  assert.equal(await readFile(file, "utf8"), "screen fixture");
  assert.equal(path.dirname(file), await realpath(path.join(home, "artifacts")));
});

test("workflow Agent receives authorized tool results and rejects unassigned requests", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "autoloop-tool-round-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const job = { home: dir, nodeId: "a", runId: "r", cacheFile: path.join(dir, "cache"), tools: ["task_progress"], prompt: "查进度" };
  const calls = [];
  const execute = async request => {
    calls.push(request.prompt);
    return { text: calls.length === 1 ? '{"autoloop_tool":"task_progress"}' : "节点正在执行", usage: { input: 2 } };
  };
  let invoked;
  const result = await executeWorkflowAgent(job, execute, async (_home, input) => {
    invoked = input;
    return { text: "运行记录证明正在执行" };
  });
  assert.deepEqual(invoked, { runId: "r", nodeId: "a", tool: "task_progress" });
  assert.match(calls[1], /运行记录证明正在执行/);
  assert.equal(result.text, "节点正在执行");
  assert.equal(result.usage.input, 4);
  await assert.rejects(executeWorkflowAgent(job, async () => ({ text: '{"autoloop_tool":"desktop_capture"}' })), /未分配/);
});

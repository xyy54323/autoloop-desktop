import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { createWorkflow, validateWorkflow, generateWorkflowCode } from "../shared/workflows.mjs";
import { runFlow } from "../runtime/runner.mjs";
import { executeAgent } from "../runtime/agent-call.mjs";
import { resolveLaunch } from "../backend/external-agents.mjs";
import { DeskService } from "../backend/service.mjs";
import { pathToFileURL } from "node:url";
const core = process.env.AUTOLOOP_DESK_CORE || path.join(homedir(), ".agent-autoloop/app");
const python = process.env.AUTOLOOP_DESK_PYTHON || "F:/env/agent-autoloop/Scripts/python.exe";
const runtimeAvailable = existsSync(python);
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
test("real LangGraph runs generated Python and checkpoints the result", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  const result = await f.invoke(); assert.equal(result.error, undefined); assert.equal(result.text, "中文输入");
  assert(f.events.some(event => event.type === "node_end"));
  const record = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")));
  assert.equal(record.status, "done"); assert.equal(record.state.output, "中文输入");
  const length = f.events.length; assert((await f.invoke()).cached); assert.equal(f.events.length, length + 2);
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
  // Mutating published configuration cannot alter the graph already waiting for approval.
  f.settings.workflows = []; await f.save();
  const context = path.join(f.home, "answer.json");
  await writeFile(context, JSON.stringify({ answers: [{ title: "是否继续？", choice: 1, chosen: "取消" }] }));
  const done = await f.invoke({ context }); assert.equal(done.error, undefined); assert.equal(done.text, "已取消");
  assert.equal(await readFile(path.join(f.home, "executions.txt"), "utf8"), "x");
});
test("actual graph Agent node invokes registered CLI and appends messages", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t, "review");
  const result = await f.invoke(); assert.equal(result.error, undefined); assert.equal(result.text, "测试处理结果");
  const record = JSON.parse(await readFile(path.join(f.home, "desk/runs/flow-test/run.json")));
  assert.equal(record.state.review, "测试处理结果"); assert.equal(record.state.messages.length, 2);
  assert.equal(result.usage.input, 18); assert.equal(result.usage.output, 6);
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
test("router only dispatches a published workflow and refuses invented ids", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t); f.settings.router.mode = "agent"; await f.save();
  const chosen = await f.invoke({ workflow: "auto" }, { callAgent: async job => {
    assert.equal(job.agent.access, "read");
    return { text: JSON.stringify({ workflow_id: f.workflow.id, reason: "适合处理数据" }), usage: { input: 5 } };
  } });
  assert.equal(chosen.error, undefined); assert.equal(chosen.text, "中文输入"); assert.equal(chosen.usage.input, 5);
  const invalid = await f.invoke({ workflow: "auto", session: "invalid-router" }, { callAgent: async () => ({ text: '{"workflow_id":"invented"}' }) });
  assert.match(invalid.error, /候选清单之外/);
});
test("manual routing waits for a card answer and then executes the selected graph", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  assert.match((await f.invoke({ workflow: "auto" })).text, /选择工作流/);
  const context = path.join(f.home, "route.json");
  await writeFile(context, JSON.stringify({ answers: [{ title: "选择工作流", choice: 0, chosen: f.workflow.name }] }));
  assert.equal((await f.invoke({ workflow: "auto", context })).text, "中文输入");
});
test("platform saves incomplete drafts without replacing enabled versions, rejects stale revisions and bad Python", { skip: !runtimeAvailable }, async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.home, "rules.json"), JSON.stringify({ timezone: "Asia/Shanghai", sources: { local: {} }, channels: {}, agents: { dsh: { name: "DSH", worker: "fixture", use: "dsh" } }, rules: [] }));
  await writeFile(path.join(f.home, "config.json"), JSON.stringify({ url: "http://127.0.0.1:3350", owner: "test-only" }));
  const desk = new DeskService({ home: f.home, root: core, validate: async () => {}, fetch: async () => ({ ok: true, json: async () => ({ runs: [], cards: [], lines: [] }) }) });
  let data = await desk.getPlatform(); const original = data.revision;
  f.workflow.nodes[0].code = 'return {"output": "changed"}';
  data = await desk.saveWorkflow({ revision: original, workflow: f.workflow });
  assert.notEqual(data.workflows[0].draft.nodes[0].code, data.workflows[0].published.nodes[0].code);
  await assert.rejects(() => desk.saveWorkflow({ revision: original, workflow: f.workflow }), /设置已更新/);
  f.workflow.nodes[0].code = "return { broken syntax";
  await assert.rejects(() => desk.saveWorkflow({ revision: data.revision, workflow: f.workflow, publish: true }), /Python 代码检查失败/);
  assert.equal((await desk.getPlatform()).revision, data.revision);
  const saved = await desk.saveTask({ revision: (await desk.configuration()).revision, name: "流程任务", workflowId: f.workflow.id, agent: "dsh", cwd: f.home, prompt: "处理内容", schedule: "manual" });
  assert.equal(saved.tasks[0].workflowId, f.workflow.id);
  assert(existsSync(path.join(f.home, "plugins/desk-flow/agent.ts")));
});

test("workflow deletion protects references and waiting runs, and keeps completed run history", async t => {
  const f = await fixture(t);
  const rules = { agents: { bridge: { use: "desk-flow", command: ["--workflow", f.workflow.id] } }, rules: [{ name: "保护任务", to: "bridge" }] };
  await writeFile(path.join(f.home, "rules.json"), JSON.stringify(rules));
  const desk = new DeskService({ home: f.home });
  let revision = (await desk.getPlatform()).revision;
  await assert.rejects(() => desk.deleteWorkflow({ id: f.workflow.id, revision }), /仍被任务引用.*保护任务/);
  assert.equal((await desk.getPlatform()).workflows.length, 1);
  rules.rules = []; await writeFile(path.join(f.home, "rules.json"), JSON.stringify(rules));
  const directory = path.join(f.home, "desk/runs/saved-run"); await mkdir(directory, { recursive: true });
  const runFile = path.join(directory, "run.json");
  await writeFile(runFile, JSON.stringify({ workflowId: f.workflow.id, status: "waiting", workflow: f.workflow, createdAt: new Date().toISOString() }));
  await assert.rejects(() => desk.deleteWorkflow({ id: f.workflow.id, revision }), /仍在运行或等待确认/);
  await writeFile(runFile, JSON.stringify({ workflowId: f.workflow.id, status: "done", workflow: f.workflow, createdAt: new Date().toISOString(), state: { output: "保留结果" } }));
  const deleted = await desk.deleteWorkflow({ id: f.workflow.id, revision });
  assert.equal(deleted.workflows.length, 0);
  assert.equal(JSON.parse(await readFile(runFile)).state.output, "保留结果");
  await assert.rejects(() => desk.deleteWorkflow({ id: f.workflow.id, revision: deleted.revision }), /工作流不存在/);
});

test("a discovered but unavailable Agent cannot be used by a workflow", () => {
  const workflow = createWorkflow("claude");
  const errors = validateWorkflow(workflow, [{ id: "claude", enabled: true, installed: true, discovered: true, callable: false }]);
  assert(errors.some(error => error.includes("请选择已接入")));
});

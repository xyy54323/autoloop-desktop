import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readAgentTraces } from "../backend/agent-traces.mjs";
import { Platform } from "../backend/platform.mjs";
import { buildTerminalEntries, buildTraceEntries, orderedTraceIds, renderTerminal, traceIdsForNode, traceSession } from "../src/run-inspector.js";
import { executeAgent } from "../runtime/agent-call.mjs";

test("the terminal interleaves parallel output and shows child output within its module", () => {
  const timestamp = second => `2026-11-23T08:00:0${second}.000Z`;
  const workflow = {
    nodes: [{ id: "module", name: "模块" }, { id: "other", name: "并行步骤" }],
    modules: { module: { nodes: [{ id: "agent", name: "处理论文" }] } },
  };
  const run = {
    workflow,
    events: [
      { type: "node_start", node: "module/agent", at: timestamp(0) },
      { type: "node_end", node: "module/agent", at: timestamp(4), update: { output: "论文提取结果" } },
    ],
    traces: {
      "module/agent": { records: [
        { type: "event", at: timestamp(1), event: { type: "item.started", item: {
          id: "command", type: "command_execution", command: "run test",
        } } },
        { type: "event", at: timestamp(3), event: { type: "item.completed", item: {
          id: "command", type: "command_execution", command: "run test", aggregated_output: "\x1b[31m<script>\x1b[0m", exit_code: 1,
        } } },
      ] },
      other: { records: [{ type: "event", at: timestamp(2), event: { type: "stdout", text: "并行日志" } }] },
    },
  };
  assert.deepEqual(buildTerminalEntries(run).map(line => [line.kind, line.text]), [
    ["status", "开始节点"], ["tool", "run test"], ["output", "并行日志"], ["error", "<script>\nexit 1"],
    ["success", "节点完成"], ["result", "查看结果"],
  ]);
  const escape = text => text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const moduleTerminal = renderTerminal(run, "module", escape);
  assert.match(moduleTerminal, /\[模块 \/ 处理论文\]/);
  assert.match(moduleTerminal, /16:00:03/);
  assert.match(moduleTerminal, /&lt;script&gt;/);
  assert.match(moduleTerminal, /data-run-node-result="module\/agent"/);
  assert.doesNotMatch(moduleTerminal, /并行日志|<script>|论文提取结果/);
  assert.doesNotMatch(renderTerminal(run, "module/agent", escape), /ri-terminal-node/);
});

test("the terminal links to saved results without dumping older runs' Markdown as JSON", () => {
  const at = "2026-11-23T08:27:58.000Z";
  const run = {
    status: "done", workflow: { nodes: [{ id: "process", type: "agent" }] },
    events: [
      { type: "node_start", node: "process", at: "2026-11-23T08:27:28.000Z" },
      { type: "node_end", node: "process", at, durationMs: 30290, update: { output: "## 论文分析\n\n| 论文 | 结果 |\n| --- | --- |\n| 第 1 篇 | 已核对 |" } },
    ],
  };
  const lines = buildTerminalEntries(run, "process");
  assert.match(lines[0].text, /开始节点/);
  assert.deepEqual([lines[1].at, lines[1].text], [at, "节点完成 · 30290 ms"]);
  assert.match(lines[2].text, /没有保存 Agent 输出流/);
  assert.equal(lines[3].kind, "result");
  const terminal = renderTerminal(run, "process", String);
  assert.match(terminal, /data-run-node-result="process"/);
  assert.doesNotMatch(terminal, /论文分析|已核对/);
  assert.match(renderTerminal(run, "other", String), /没有保存运行输出/);
});

test("Agent traces group by node, ignore damage, and are returned by run details with only the newest records", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-trace-read-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runDirectory = path.join(home, "desk", "runs", "run-1");
  const directory = path.join(runDirectory, "agent-traces");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(runDirectory, "run.json"), JSON.stringify({
    id: "run-1", status: "done", createdAt: "2026-11-23T09:00:00.000Z", workflow: { name: "检查" },
  }));
  await writeFile(path.join(runDirectory, "events.jsonl"), JSON.stringify({ type: "node_start", node: "review" }) + "\n");
  const records = [
    { type: "agent_status", at: "2026-11-23T09:00:00.000Z", agent: "codex", trace: "review", status: "started", message: "启动 Codex" },
    { type: "agent_event", at: "2026-11-23T09:00:01.000Z", agent: "codex", trace: "review",
      event: { type: "thread.started", thread_id: "session-1" } },
    { type: "agent_status", at: "2026-11-23T09:00:02.000Z", agent: "codex", trace: "review", status: "completed", message: "完成" },
  ];
  const broken = [
    "{not json",
    JSON.stringify({ type: "agent_event", at: "2026-11-23T09:01:00.000Z", agent: "claude", trace: "review/child",
      event: { type: "assistant", message: { content: [{ type: "text", text: "核对完成" }] } } }),
    "null",
  ];
  await writeFile(path.join(directory, "review.jsonl"), records.map(JSON.stringify).join("\n") + "\n");
  await writeFile(path.join(directory, "child.jsonl"), broken.join("\n") + "\n");

  const traces = await readAgentTraces(runDirectory, { maxEvents: 2 });
  assert.deepEqual(Object.keys(traces), ["review", "review/child"]);
  assert.equal(traces.review.status, "completed");
  assert.equal(traces.review.eventCount, 3);
  assert.equal(traces.review.records.length, 2);
  assert.equal(traces.review.truncated, true);
  assert.equal(traces["review/child"].agent, "claude");
  assert.equal(traces["review/child"].records.length, 1);

  const detail = await new Platform({ home }, process.execPath).runDetail({ id: "run-1" });
  assert.equal(detail.events[0].type, "node_start");
  assert.equal(detail.traces.review.status, "completed");
});

test("Codex, Claude and Harness events become CLI entries with merged tool output", () => {
  const codex = buildTraceEntries([
    { type: "status", at: "2026-11-23T09:00:00.000Z", status: "started", message: "启动 Codex" },
    { type: "event", at: "2026-11-23T09:00:01.000Z", event: { type: "thread.started", thread_id: "codex-session" } },
    { type: "event", at: "2026-11-23T09:00:02.000Z", event: {
      type: "item.started", item: { id: "cmd-1", type: "command_execution", command: "rg -n feature", status: "in_progress" },
    } },
    { type: "event", at: "2026-11-23T09:00:03.000Z", event: {
      type: "item.completed", item: {
        id: "cmd-1", type: "command_execution", command: "rg -n feature", aggregated_output: "3 matches", exit_code: 0,
      },
    } },
    { type: "event", at: "2026-11-23T09:00:04.000Z", event: {
      type: "item.completed", item: { id: "message-1", type: "agent_message", text: "已核对三个入口。" },
    } },
  ]);
  const command = codex.find(entry => entry.operation === "EXEC");
  assert.equal(command.target, "rg -n feature");
  assert.equal(command.result, "3 matches");
  assert.equal(command.note, "exit 0");
  assert(codex.some(entry => entry.kind === "message" && entry.text.includes("三个入口")));
  assert.equal(traceSession([{ event: { type: "thread.started", thread_id: "codex-session" } }]), "codex-session");

  const claude = buildTraceEntries([
    { type: "event", at: "2026-11-23T09:01:00.000Z", event: {
      type: "assistant", message: { id: "assistant-1", content: [
        { type: "text", text: "先读取入口文件。" },
        { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "src/app.js" } },
      ] },
    } },
    { type: "event", at: "2026-11-23T09:01:01.000Z", event: {
      type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "入口内容" }] },
    } },
  ]);
  const read = claude.find(entry => entry.operation === "READ");
  assert.equal(read.target, "src/app.js");
  assert.equal(read.result, "入口内容");
  assert.equal(read.note, "完成");

  const dsh = buildTraceEntries([
    { type: "event", at: "2026-11-23T09:02:00.000Z", event: { type: "session", sessionId: "harness-session" } },
    { type: "event", at: "2026-11-23T09:02:01.000Z", event: { type: "thinking", text: "核对检索范围" } },
    { type: "event", at: "2026-11-23T09:02:02.000Z", event: {
      type: "tool_call", callId: "call-1", tool: "web_search", input: { queries: ["remote lab"] },
    } },
    { type: "event", at: "2026-11-23T09:02:03.000Z", event: {
      type: "tool_result", callId: "call-1", status: "completed", result: "找到 3 篇",
    } },
    { type: "event", at: "2026-11-23T09:02:04.000Z", event: { type: "text", text: "筛选完成" } },
    { type: "event", at: "2026-11-23T09:02:05.000Z", event: { type: "status", phase: "step_end", step: 1, usage: { inputTokens: 2, outputTokens: 3 } } },
    { type: "event", at: "2026-11-23T09:02:06.000Z", event: { type: "future_event", value: 1 } },
  ]);
  assert(dsh.some(entry => entry.text?.includes("Harness 会话")));
  assert(dsh.some(entry => entry.kind === "message" && entry.text === "核对检索范围"));
  assert(dsh.some(entry => entry.operation === "SEARCH" && entry.target === "remote lab"));
  assert(dsh.some(entry => entry.operation === "SEARCH" && entry.result === "找到 3 篇" && entry.note === "完成"));
  assert(dsh.some(entry => entry.kind === "message" && entry.text === "筛选完成"));
  assert(dsh.some(entry => entry.kind === "status" && entry.text === "第 1 步完成 · 输入 2 / 输出 3"));
  assert(dsh.some(entry => entry.kind === "unknown"));
});

test("ordered trace IDs follow node events and include only nodes with Agent records", () => {
  const run = {
    events: [
      { type: "node_start", node: "first" },
      { type: "node_start", node: "second" },
    ],
    nodes: { third: { status: "completed" } },
  };
  assert.deepEqual(orderedTraceIds(run, { third: {}, first: {} }), ["first", "third"]);
});

test("module trace lookup includes every Agent run nested below the selected node", () => {
  const ids = ["prepare", "papers/download/search", "papers/download/screen", "papers/extract/contributions", "papers_other"];
  assert.deepEqual(traceIdsForNode("papers", ids), [
    "papers/download/search", "papers/download/screen", "papers/extract/contributions",
  ]);
  assert.deepEqual(traceIdsForNode("papers/download", ids), [
    "papers/download/search", "papers/download/screen",
  ]);
  assert.deepEqual(traceIdsForNode("", ids), []);
});

test("Agent stdout is recorded incrementally and completed results are marked when reused", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-trace-write-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, "plugins", "claude"), { recursive: true });
  await writeFile(path.join(home, "plugins", "claude", "agent.ts"), `export default {
    command(turn) { return ["fixture"]; },
    read(stdout) {
      const messages = stdout.split("\\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      const result = messages.findLast(item => item.type === "result");
      return result ? { text: result.result, session: result.session_id } : {};
    },
  };`);
  let spawned = 0;
  t.mock.method(childProcess, "spawn", () => {
    spawned++;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = child.stderr.setEncoding = () => {};
    queueMicrotask(() => {
      const lines = [
        JSON.stringify({ type: "system", subtype: "init", session_id: "session-1" }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "正在检查" }] } }),
        JSON.stringify({ type: "result", subtype: "success", result: "检查完成", session_id: "session-1" }),
      ].join("\n") + "\n";
      child.stdout.emit("data", lines.slice(0, 23));
      setTimeout(() => {
        child.stdout.emit("data", lines.slice(23));
        child.emit("close", 0);
      }, 5);
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const traceFile = path.join(home, "desk", "runs", "run-1", "agent-traces", "trace.jsonl");
    const job = {
      agent: { id: "claude", name: "Claude Code", enabled: true, installed: true, launch: { executable: "fixture", args: [] } },
      core: home, cwd: home, prompt: "检查项目", cacheFile: path.join(home, "cache.json"),
      traceFile, traceId: "review/check",
    };
    const first = await executeAgent(job);
    assert.equal(first.text, "检查完成");
    const traces = await readAgentTraces(path.join(home, "desk", "runs", "run-1"));
    assert.equal(traces["review/check"].status, "completed");
    assert(traces["review/check"].records.some(record => record.event?.type === "assistant"));
    assert(traces["review/check"].records.some(record => record.event?.type === "result"));
    assert.equal(spawned, 1);

    assert.equal((await executeAgent(job)).cached, true);
    const cached = await readAgentTraces(path.join(home, "desk", "runs", "run-1"));
    assert.equal(cached["review/check"].status, "cached");
    assert.equal(spawned, 1);
    assert.match(await readFile(traceFile, "utf8"), /复用上一次已完成的结果/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

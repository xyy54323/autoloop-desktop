import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { DeskService } from "../backend/service.mjs";
import { createWorkflow } from "../shared/workflows.mjs";
import { runFlow } from "../runtime/runner.mjs";
import { listReferenceConversations, readReferenceConversation } from "../runtime/reference-conversations.mjs";

const python = process.env.AUTOLOOP_DESK_PYTHON || "F:/env/agent-autoloop/Scripts/python.exe";
const core = process.env.AUTOLOOP_DESK_CORE || path.resolve(import.meta.dirname, "../core");
const jsonl = records => records.map(record => JSON.stringify(record)).join("\n") + "\n";

async function fixtures(t) {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-reference-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = path.join(home, "workspace");
  const canonical = path.join(home, "project-data");
  const other = path.join(home, "other");
  const claude = path.join(home, "claude");
  const dsh = path.join(home, "dsh");
  const projects = path.join(claude, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const session = path.join(dsh, "sessions", "project", "session-dsh-example");
  const folder = "--" + cwd.replace(/[^a-zA-Z0-9_.-]+/g, "-") + "--";
  const headless = path.join(dsh, "sessions", folder, "session-dsh-headless");
  const metadata = path.join(dsh, "storages", "session_projcache", "sessions");
  await Promise.all([canonical, other, projects, session, headless, metadata].map(dir => mkdir(dir, { recursive: true })));
  await symlink(canonical, cwd, process.platform === "win32" ? "junction" : "dir");
  const user = (sessionId, text, workdir = cwd) =>
    ({ sessionId, type: "user", cwd: workdir, message: { content: text } });
  const claudeText = jsonl([
    { type: "custom-title", sessionId: "claude-example", customTitle: "确认方案" },
    user("claude-example", "沿用灰度方案"),
    { sessionId: "claude-example", type: "assistant", cwd, message: { content: [
      { type: "thinking", thinking: "internal reasoning" }, { type: "text", text: "先写测试" },
      { type: "tool_use", input: { command: "private tool payload" } },
    ] } },
  ]);
  const claudeFile = path.join(projects, "claude-example.jsonl");
  await writeFile(claudeFile, claudeText);
  await writeFile(path.join(projects, "other-claude.jsonl"), jsonl([user("other-claude", "other workspace", other)]));
  await writeFile(path.join(dsh, "storages", "workspace.json"), JSON.stringify({
    tables: { workspaces: { workspace: { path: cwd, sessionIds: ["session-dsh-example"] } } },
  }));
  await writeFile(path.join(metadata, "session-dsh-example.json"), JSON.stringify({
    record: { identity: { cwd }, rows: { title: { val: "Harness 方案" } } },
  }));
  await writeFile(path.join(session, "session.v4.jsonl.zstd"), zstdCompressSync(jsonl([
    { type: "session", id: "session-dsh-example", cwd },
    { type: "user/message", data: { content: [{ type: "text", text: "对比两个方案" }] } },
    { type: "assistant/message", data: { message: { content: [{ type: "text", text: "选择第二个" }] } } },
  ])));
  await writeFile(path.join(metadata, "session-dsh-headless.json"), JSON.stringify({
    record: { identity: { cwd }, rows: { title: { val: "Harness 后台会话" } } },
  }));
  await writeFile(path.join(headless, "session.v4.jsonl.zstd"), zstdCompressSync(jsonl([
    { type: "session", id: "session-dsh-headless", cwd },
    { type: "user/message", data: { content: "后台会话的要求" } },
    { type: "assistant/message", data: { message: { content: "后台会话的结果" } } },
  ])));
  const launch = path.join(home, "codex-fixture.mjs");
  await writeFile(launch, `
import readline from "node:readline";
const thread = { id: "codex-example", cwd: ${JSON.stringify(path.toNamespacedPath(cwd))},
  name: "Codex 方案", preview: "原对话第一条用户消息", source: "exec" };
const second = { ...thread, id: "second-codex", name: " ", title: "另一个 Codex 对话", source: "vscode" };
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (!id) continue;
  const result = method === "thread/list" ? { data: [
      ...(params.sourceKinds?.includes("exec") ? [thread, { ...thread, id: "autoloop-run",
        name: "", preview: "本轮通过后台 codex exec 运行，不要假定桌面应用的浏览器连接已带到本轮。"}] : []),
      second,
      { ...thread, id: "other-codex", source: "cli", cwd: ${JSON.stringify(other)} },
    ] }
    : method === "thread/read" ? { thread: params.threadId === second.id ? second : thread }
    : method === "thread/turns/list" ? { data: [{ items: [
        { type: "userMessage", content: [{ type: "text", text: "Codex 历史问题" }] },
        { type: "reasoning", text: "private reasoning" },
        { type: "agentMessage", text: "Codex 历史结论" },
      ] }] }
    : {};
  console.log(JSON.stringify({ id, result }));
}`);
  const agents = [{ id: "codex", launch: { executable: process.execPath, args: [launch] } }];
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claude, DSH_HOME: dsh };
  return { home, cwd, other, claude, agents, env, claudeFile, claudeText };
}

test("the history picker lists all supported sources for the selected workspace and imports only conversation text", async t => {
  const f = await fixtures(t);
  const { conversations, failed } = await listReferenceConversations(f.cwd, f);
  assert.deepEqual(failed, []);
  assert.deepEqual(new Set(conversations.map(row => row.title)),
    new Set(["Codex 方案", "另一个 Codex 对话", "确认方案", "Harness 方案", "Harness 后台会话"]));
  assert.deepEqual(conversations.filter(row => row.source === "Codex").map(row => row.id),
    ["codex:codex-example", "codex:second-codex"]);
  assert(!conversations.some(row => "messages" in row));
  for (const row of conversations) {
    const imported = await readReferenceConversation(row.id, f.cwd, f);
    assert.deepEqual(imported.messages.map(item => item.role), ["user", "assistant"]);
    assert(!JSON.stringify(imported).includes("private"));
    await assert.rejects(readReferenceConversation(row.id, f.other, f), /不在当前工作区/);
  }
  await assert.rejects(readReferenceConversation("claude:../foreign", f.cwd, f), /无效/);
  assert.equal(await readFile(f.claudeFile, "utf8"), f.claudeText);
});

test("a saved task supplies the selected conversation as input to the workflow's own Agent", { skip: !existsSync(python) }, async t => {
  const f = await fixtures(t);
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = f.claude;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  });
  const launcher = path.join(f.home, "workflow-agent.mjs");
  const observed = path.join(f.home, "workflow-agent-args.json");
  await writeFile(launcher, `
    import { writeFileSync } from "node:fs";
    import { readFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ args: process.argv.slice(2), prompt: readFileSync(0, "utf8") }));
    console.log(JSON.stringify({ type: "session", sessionId: "new-workflow-session" }));
    console.log(JSON.stringify({ type: "final", text: "工作流完成", reason: { kind: "completed" } }));
  `);
  const agent = { id: "dsh", installed: true, enabled: true, access: "read", timeout: 1,
    launch: { executable: process.execPath, args: [launcher] } };
  const workflow = createWorkflow("dsh");
  const rules = { timezone: "Asia/Shanghai", sources: {}, agents: { local: { worker: "worker" } }, rules: [] };
  await writeFile(path.join(f.home, "rules.json"), JSON.stringify(rules));
  await writeFile(path.join(f.home, "config.json"), JSON.stringify({ url: "http://127.0.0.1:3350", owner: "fixture" }));
  await mkdir(path.join(f.home, "desk"));
  await writeFile(path.join(f.home, "desk/platform.json"), JSON.stringify({
    agents: [...f.agents, agent], router: { mode: "ask" },
    workflows: [{ id: workflow.id, draft: workflow, published: workflow }],
  }));
  const desk = new DeskService({ home: f.home, node: process.execPath, root: core, python,
    validate: async () => {}, fetch: async () => { throw new Error("test offline"); } });
  const saved = await desk.saveTask({ revision: (await desk.configuration()).revision, agent: "local", name: "延用方案",
    workflowId: workflow.id, cwd: f.cwd, schedule: "manual", prompt: "执行当前任务", referenceConversation: "claude:claude-example" });
  assert.equal(saved.tasks[0].referenceConversation, "claude:claude-example");
  const config = (await desk.configuration()).rules;
  const argv = config.agents[config.rules[0].to].command.slice(2);
  const flags = Object.fromEntries(Array.from({ length: argv.length / 2 }, (_, index) =>
    [argv[2 * index].slice(2), argv[2 * index + 1]]));
  assert(!JSON.stringify(config).includes("沿用灰度方案"));
  const result = await runFlow({ ...flags, cwd: f.cwd, session: "reference-test", initialState: JSON.parse(flags.state) }, { emit() {} });
  assert.equal(result.text, "工作流完成", result.error);
  const { args, prompt } = JSON.parse(await readFile(observed, "utf8"));
  assert.equal(args.includes("--session-id"), false);
  assert.match(prompt, /执行当前任务/);
  assert.match(prompt, /沿用灰度方案/);
  assert.equal(await readFile(f.claudeFile, "utf8"), f.claudeText);
});

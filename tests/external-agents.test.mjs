import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeDesktopPrograms, agentDefinitions, detectAgents, inspectProgram } from "../backend/external-agents.mjs";
import { agentStatus, isConnectedAgent } from "../shared/agents.mjs";
import { DeskService } from "../backend/service.mjs";

test("Claude Desktop discovery finds cached native CLIs in numeric version order without using the GUI launcher", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "autoloop-claude-discovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = path.join(root, "Local"), roaming = path.join(root, "Roaming");
  const relative = ["Claude-3p/claude-code/2.1.9/old/claude.exe", "Claude-3p/claude-code/2.1.321/hash/claude.exe", "Claude/claude-code/2.1.100/claude.exe", "AnthropicClaude/app-5.1231.2/claude.exe"];
  for (const name of relative) { await mkdir(path.dirname(path.join(local, name)), { recursive: true }); await writeFile(path.join(local, name), "discovery fixture; never execute"); }
  await mkdir(path.join(local, "Claude-3p/claude-code/9.0.0/empty"), { recursive: true });
  assert.deepEqual(await claudeDesktopPrograms(local, roaming), [relative[1], relative[2], relative[0]].map(name => path.join(local, name)));
});

test("rescanning preserves saved Agent order and appends newly supported integrations", () => {
  assert.deepEqual(agentDefinitions([{ id: "dsh" }, { id: "claude" }, { id: "dsh" }]).map(agent => agent.id), ["dsh", "claude", "codex"]);
});

test("Agent reorder persists only a complete permutation and protects concurrent settings", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-agent-order-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, "rules.json"), JSON.stringify({ agents: {}, rules: [] }));
  const desk = new DeskService({ home });
  let data = await desk.getPlatform();
  data = await desk.reorderAgents({ revision: data.revision, ids: ["dsh", "claude", "codex"] });
  assert.deepEqual((await desk.getPlatform()).agents.map(agent => agent.id), ["dsh", "claude", "codex"]);
  const revision = data.revision;
  await assert.rejects(() => desk.reorderAgents({ revision, ids: ["claude", "claude", "dsh"] }), /排序列表无效/);
  await assert.rejects(() => desk.reorderAgents({ revision, ids: ["claude", "codex", "unknown"] }), /排序列表无效/);
  await assert.rejects(() => desk.reorderAgents({ revision, ids: ["claude"] }), /排序列表无效/);
  assert.equal((await desk.getPlatform()).revision, revision);
  await desk.reorderAgents({ revision, ids: ["codex", "claude", "dsh"] });
  await assert.rejects(() => desk.reorderAgents({ revision, ids: ["claude", "codex", "dsh"] }), /设置已更新/);
});

test("configuration discovers an Agent without claiming a callable CLI or discarding its connection preference", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-agent-discovery-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, ".claude")); await writeFile(path.join(home, ".claude/settings.json"), '{"token":"fixture-not-to-read"}');
  await mkdir(path.join(home, ".dsh")); await writeFile(path.join(home, ".dsh/.credentials.yaml"), "fixture-not-to-read");
  let calls = 0;
  const agents = await detectAgents({ home, environment: {}, systemPaths: false, saved: [{ id: "claude", enabled: true, installed: true, program: path.join(home, "missing.exe") }], probe: async () => { calls++; throw new Error("must not probe"); } });
  const claude = agents.find(agent => agent.id === "claude");
  assert.deepEqual(agentStatus(claude), { discovered: true, callable: false, connected: false });
  assert.equal(claude.enabled, true); assert.equal(claude.launch, null); assert.equal(calls, 0);
  assert.equal(agents.find(agent => agent.id === "dsh").discovered, false);
  assert(!JSON.stringify(agents).includes("fixture-not-to-read"));
});

test("CLI probing falls back to a working Desktop cache while GUI launchers are discovery evidence only", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-agent-probe-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const local = path.join(home, "Local"), bin = path.join(home, "bin");
  const bad = path.join(bin, process.platform === "win32" ? "claude.exe" : "claude");
  const good = path.join(local, "Claude-3p/claude-code/2.1.321/hash/claude.exe");
  const gui = path.join(local, "AnthropicClaude/claude.exe");
  for (const file of [bad, good, gui]) { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, "test placeholder; never execute"); }
  const probes = [];
  const agents = await detectAgents({ home, environment: { LOCALAPPDATA: local, PATH: bin }, systemPaths: false, probe: async launch => { probes.push(launch.executable); if (launch.executable === bad) throw new Error("broken CLI"); return { stdout: "2.1.321 (Claude Code)" }; } });
  const claude = agents.find(agent => agent.id === "claude");
  assert.deepEqual(agentStatus(claude), { discovered: true, callable: true, connected: false });
  assert.equal(claude.program, good); assert.equal(claude.sourceLabel, "Claude Desktop 内置"); assert.equal(claude.error, "");
  assert(!probes.includes(gui)); assert(claude.evidence.some(item => item.kind === "desktop"));
  assert.equal((await inspectProgram("claude", gui, { probe: async () => { throw new Error("should not run"); } })).callable, false);
});

test("a saved Desktop Agent entry is probed when its installation cannot be rediscovered", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-saved-desktop-agent-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const program = path.join(home, "harness.cjs");
  await writeFile(program, "console.log('0.2.2-rc.3');");
  const saved = [{ id: "dsh", enabled: true, source: "desktop", program, model: "fixture-model", timeout: 60 }];
  const agents = await detectAgents({ home, environment: {}, systemPaths: false, node: process.execPath, saved });
  const harness = agents.find(agent => agent.id === "dsh");
  assert(isConnectedAgent(harness));
  assert.equal(harness.program, program);
  assert.equal(harness.version, "0.2.2-rc.3");
  assert.equal(harness.model, saved[0].model);
  assert.equal(harness.timeout, saved[0].timeout);
});

test("manual entry is version checked, and discovery alone cannot grant routing or execution access", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-agent-manual-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, "rules.json"), JSON.stringify({ agents: {}, rules: [] }));
  const program = path.join(home, "fake-cli.mjs"); await writeFile(program, 'console.log("2.1.321 (Claude Code)");');
  const desk = new DeskService({ home, node: process.execPath });
  let data = await desk.saveExternal({ id: "claude", program, enabled: false, access: "read", timeout: 30, model: "" });
  assert.deepEqual(agentStatus(data.agents.find(agent => agent.id === "claude")), { discovered: true, callable: true, connected: false });
  data = await desk.saveExternal({ revision: data.revision, id: "claude", program, enabled: true, timeout: 45, model: "" });
  assert(isConnectedAgent(data.agents.find(agent => agent.id === "claude")));
  assert.equal(data.agents.find(agent => agent.id === "claude").access, "read");
  data = await desk.platform.update(data.revision, state => { state.agents.find(agent => agent.id === "claude").callable = false; });
  assert.equal(data.agents.find(agent => agent.id === "claude").connected, false);
  await assert.rejects(() => desk.saveRouter({ revision: data.revision, mode: "agent", agentId: "claude", instruction: "test" }), /已接入/);
  await assert.rejects(() => desk.saveExternal({ revision: data.revision, id: "claude", program: path.join(home, "missing.exe"), enabled: true, access: "read", timeout: 30, model: "" }), /尚不可调用/);
  assert.equal((await desk.getPlatform()).revision, data.revision);
});

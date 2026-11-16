import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeDesktopPrograms, agentDefinitions } from "../backend/external-agents.mjs";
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

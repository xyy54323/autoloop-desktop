// A closed review must release the task without treating an answer or a stale card as cancellation.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeskService } from "../backend/service.mjs";
import { syncFeishuApprovals } from "../backend/feishu-approvals.mjs";
import { workflowApprovalIdentity } from "../shared/workflow-approval.mjs";

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-review-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const desk = new DeskService({ home });
  const run = {
    id: "nested", status: "waiting", taskId: 18, autoloopRun: 19, workflowId: "main",
    workflow: { id: "main", name: "测试", nodes: [{ id: "phase", type: "module" }],
      modules: { phase: { nodes: [{ id: "review", type: "approval" }] } } },
    nodes: { phase: { status: "waiting" }, "phase/review": { status: "waiting" } },
    interrupt: { id: "prompt", node: "phase/review", text: "完整审核正文", textComplete: true },
    summary: "等待人工确认", finalText: "过期卡片",
  };
  const directory = path.join(home, "desk", "runs", run.id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(home, "desk", "platform.json"), JSON.stringify({ agents: [], workflows: [] }));
  const save = () => writeFile(path.join(directory, "run.json"), JSON.stringify(run));
  await save();
  const card = { ...workflowApprovalIdentity(run.id, run.interrupt.id), kind: "ask", state: "open",
    id: 5, title: "确认", text: "预览", options: ["同意", "拒绝"], createdAt: new Date().toISOString() };
  const state = { runs: [{ id: 19, state: "done" }], cards: [card], recentCards: [] };
  return { desk, run, card, state, save };
}

test("Feishu delivers a nested approval once, verifying both the path and interrupt", async t => {
  const { desk, state, card, run, save } = await fixture(t);
  const settings = { appId: "cli_test", chat: "oc_test" }, sent = [];
  const sync = () => syncFeishuApprovals({ desk, state, settings, offset: 0,
    transport: { async sendCard(_chat, payload) { sent.push(payload); return { message_id: "om_nested" }; } } });
  state.cards = [{ ...card, ...workflowApprovalIdentity(run.id, "another") }];
  await sync();
  state.cards = [card];
  run.interrupt.node = "missing/review";
  await save();
  await sync();
  assert.equal(sent.length, 0);
  run.interrupt.node = "phase/review";
  await save();
  settings.approvals = (await sync()).approvals;
  await sync();
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent[0]), /完整审核正文/);
});

test("closing a review releases the waiting workflow even with a cached summary and a finished scheduler turn", async t => {
  const { desk, state, card, run } = await fixture(t);
  const current = async () => (await desk.platform.snapshot({ state })).runs[0].state;
  assert.equal(await current(), "waiting");
  state.cards = [];
  state.recentCards = [{ ...card, state: "decided" }, { ...card, state: "done" },
    { ...card, state: "closed", ...workflowApprovalIdentity(run.id, "old") }];
  assert.equal(await current(), "waiting");
  state.recentCards = [{ ...card, state: "closed", closedAt: new Date().toISOString(), by: "本人" }];
  assert.equal(await current(), "cancelled");
  const updated = await desk.platform.runRecord(run.id);
  assert.equal(updated.interrupt, null);
  assert.equal(updated.nodes["phase/review"].status, "stopped");
  assert.equal(updated.finalText, "已停止");
  assert.equal((await desk.platform.snapshot()).runs[0].state, "cancelled");
});

test("a concurrent answer wins over a late resolve, and explicit closure also handles manual routing", async t => {
  const { desk, state, card, run, save } = await fixture(t);
  let changed = false;
  desk.request = async route => {
    if (route === "/v1/state") return state;
    assert.equal(route, "/v1/cards/5/resolve");
    return { changed };
  };
  const close = () => desk.resolve({ id: card.id, reason: "手动结束" });
  await close();
  assert.equal((await desk.platform.runRecord(run.id)).status, "waiting");
  run.workflowId = "auto";
  delete run.workflow;
  delete run.interrupt;
  card.about = "workflow-route:" + run.id;
  await save();
  changed = true;
  await close();
  assert.equal((await desk.platform.runRecord(run.id)).status, "cancelled");
});

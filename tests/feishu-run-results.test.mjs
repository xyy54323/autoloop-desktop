import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FeishuConnection } from "../backend/feishu.mjs";
import { scanDesktopResults, taskRunResult } from "../backend/feishu-run-results.mjs";
import { feishuSource } from "../shared/feishu.mjs";

const task = (id, state, fields) => ({
  id, rule: "天气", agent: "weather", state, summary: "晴",
  events: [{ type: "run.manual", source: "local" }], ...fields,
});

test("stop results wait for the workflow graph to reflect native cancellation", () => {
  assert.equal(taskRunResult(task(1, "claimed", { stopping: true }), { state: "running" }), null);
  const stopped = task(1, "cancelled");
  assert.equal(taskRunResult(stopped, { state: "running" }), null);
  assert.deepEqual(taskRunResult(stopped, { state: "cancelled" }), { stopped: true, summary: "任务已停止。" });
  assert.deepEqual(taskRunResult(stopped), { stopped: true, summary: "任务已停止。" });
});

test("desktop results follow the original run across approval, pagination and Feishu deduplication", async () => {
  const base = { id: "flow_18", originAutoloopRun: 18, autoloopRun: 18, name: "天气查询", state: "waiting", hasWorkflow: true };
  let flows = [base];
  const approve = task(23, "done", { events: [{ type: "card.answered", source: "local" }] });
  const manualFeishuRule = task(21, "cancelled", { manual: true, events: [{ type: "run.manual", source: feishuSource }] });
  const testRun = task(22, "done", { agent: "test" });
  const received = task(24, "done", { events: [{ type: "message.received", source: feishuSource }] });
  const pages = {
    22: { runs: [manualFeishuRule, task(20, "done"), task(19, "done")], hasMore: true, nextBefore: 19 },
    19: { runs: [task(18, "done")] },
  };
  const desk = {
    async request(route) { return pages[Number(route.split("=").at(-1))]; },
    async configuration() {
      return { rules: { rules: [{ name: "天气", to: "weather" }], agents: { test: { use: "desk-flow", command: ["--test-id"] } } } };
    },
    platform: {
      async snapshot() { return { runs: flows }; },
      async runRecord() { return { summary: "晴转多云" }; },
    },
  };

  const first = await scanDesktopResults({ desk, state: { runs: [task(20, "done"), task(19, "claimed"), task(18, "done")] } });
  assert.equal(first.cursor, 20);
  assert.deepEqual(first.pending, [18, 19]);
  assert.deepEqual(first.live.map(run => run.id), [18]);
  assert.deepEqual(first.ready, []);
  flows = [{ ...base, state: "done", autoloopRun: 23, summary: "晴转多云" }];
  const next = await scanDesktopResults({
    desk, previous: first, state: { runs: [received, approve, testRun], hasMore: true, nextBefore: 22 },
  });
  assert.equal(next.cursor, 24);
  assert.deepEqual(next.pending, [18, 19, 21]);
  assert.deepEqual(next.ready.map(({ id, summary, stopped }) => [id, summary, !!stopped]), [
    [18, "晴转多云", false], [19, "晴", false], [21, "任务已停止。", true],
  ]);
});

test("desktop progress keeps the same card across restart and completion", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-desktop-progress-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = task(15, "claimed", { attempts: 0 });
  const state = { cards: [], runs: [native] };
  const flow = { id: "flow_15", state: "running", name: "跨端进度", hasWorkflow: true, autoloopRun: 15, originAutoloopRun: 15, taskId: 15 };
  const record = { id: flow.id, status: "running", autoloopRun: 15, taskId: 15, workflow: { name: flow.name } };
  const sent = [], updated = [];
  const transport = {
    async sendCard(_chat, card) { sent.push(card); return { message_id: "om_live_result" }; },
    async updateCard(id, card) { updated.push({ id, card }); },
  };
  const desk = {
    home,
    async request() { return state; },
    async configuration() { return { rules: { rules: [], agents: {} } }; },
    platform: { async snapshot() { return { runs: [flow] }; }, async runRecord() { return record; } },
  };
  const connect = async () => {
    const bridge = new FeishuConnection({ desk });
    await bridge.loaded;
    bridge.transport = transport;
    bridge.phase = "connected";
    return bridge;
  };
  let bridge = await connect();
  await bridge.save({ ...bridge.settings, appId: "cli_test", owner: "ou_bound", chat: "oc_bound" });
  await bridge.poll();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].header.title.content, "执行中");
  assert.equal(bridge.settings.runResults.cards[15].cardStop.dispatchId, 15);

  bridge = await connect();
  await bridge.poll();
  assert.equal(sent.length, 1);
  assert.equal(updated.length, 0);
  native.state = "done";
  Object.assign(flow, { state: "done", summary: "流程已完成" });
  record.status = "done";
  await bridge.poll();
  assert.equal(sent.length, 1);
  assert.equal(updated.length, 1);
  assert.equal(updated[0].id, "om_live_result");
  assert.equal(updated[0].card.header.title.content, "已完成");
  assert.match(updated[0].card.elements[0].text.content, /任务编号 · #15\n运行编号 · #15/);
  assert(updated[0].card.elements.some(element => element.name === "task_followup_form"));
  assert.equal(bridge.settings.taskCards.om_live_result, 15);
  assert.deepEqual(bridge.settings.runResults, { cursor: 15, pending: [] });
});

test("desktop completion retries with the same identity and is delivered once after a restart", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-result-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = { cards: [], runs: [task(1, "done")] };
  const receipts = [];
  const attempts = [];
  const transport = {
    async sendCard(chat, card, uuid) {
      assert.equal(chat, "oc_bound");
      attempts.push(uuid);
      if (attempts.length === 1) throw new Error("temporary outage");
      receipts.push(card);
      return { message_id: "om_result" };
    },
  };
  const desk = {
    home,
    async request() { return state; },
    async configuration() { return { rules: { rules: [], agents: {} } }; },
    platform: { async snapshot() { return { runs: [] }; } },
  };
  const connect = async () => {
    const bridge = new FeishuConnection({ desk });
    await bridge.loaded;
    bridge.transport = transport;
    bridge.phase = "connected";
    return bridge;
  };
  let bridge = await connect();
  await bridge.save({ ...bridge.settings, appId: "cli_test", owner: "ou_bound", chat: "oc_bound" });
  await bridge.poll();
  assert.deepEqual(bridge.settings.runResults, { cursor: 1, pending: [] });
  assert.equal(attempts.length, 0, "first connection does not send historical results");

  state.runs.unshift(task(2, "done", { summary: "**多云**" }));
  await bridge.poll();
  assert.deepEqual(bridge.settings.runResults, { cursor: 2, pending: [2] });
  bridge = await connect();
  await bridge.poll();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.deepEqual(bridge.settings.runResults, { cursor: 2, pending: [] });
  bridge = await connect();
  await bridge.poll();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].body.elements.find(element => element.tag === "markdown").content, "**多云**");
  assert.match(receipts[0].body.elements[0].text.content, /运行编号 · #2/);
});

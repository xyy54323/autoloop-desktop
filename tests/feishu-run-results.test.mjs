import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { marked } from "marked";
import { FeishuConnection } from "../backend/feishu.mjs";
import { markdownResultPosts, paginateResult, resultCard } from "../backend/feishu-cards.mjs";
import { scanDesktopResults, taskRunResult } from "../backend/feishu-run-results.mjs";
import { feishuSource } from "../shared/feishu.mjs";

const task = (id, state, fields) => ({
  id, rule: "天气", agent: "weather", state, summary: "晴",
  events: [{ type: "run.manual", source: "local" }], ...fields,
});

test("long Feishu code blocks keep their language and exact code on every page", () => {
  const script = Array.from({ length: 2300 }, (_, index) => `Write-Output "<第 ${index + 1} 行>"`).join("\n");
  const text = "操作脚本\n\n```powershell\n" + script + "\n```\n\n正文末尾";
  const publication = paginateResult(text, (summary, resultContinues) => resultCard({ summary, resultContinues, success: true }));
  const pages = [publication.first, ...publication.following].map(page =>
    page.body.elements.find(element => element.tag === "markdown").content);
  assert(pages.length > 2);
  const blocks = pages.flatMap(page => marked.lexer(page).filter(token => token.type === "code"));
  assert.equal(blocks.length, pages.length);
  assert(blocks.every(block => block.lang === "powershell"));
  assert.equal(blocks.map(block => block.text).join("\n"), script);
  assert(pages.at(-1).endsWith("正文末尾"));
});

test("Markdown image examples inside code are not extracted as attachments", async () => {
  const text = "行内 `![示例](inline-missing.png)`\n\n~~~markdown\n![示意图](missing.png)\n~~~";
  const result = await FeishuConnection.prototype.collectResultImages({}, { workspace: { cwd: process.cwd() } }, [], text, {});
  assert.deepEqual(result, { text, keys: [] });
});

test("long research results use native Feishu Markdown with intact table rows", () => {
  const rows = Array.from({ length: 42 }, (_, n) => `| 论文 ${n} | ${"证据".repeat(220)} |`);
  const pages = markdownResultPosts(`## 文献研究\n\n| 论文 | 方法 |\n| --- | --- |\n${rows.join("\n")}\n\n## 结论\n\n<at user_id="all">all</at>\n`, 95);
  assert(pages.length >= 2);
  const blocks = pages.flatMap(({ post }) => {
    assert(Buffer.byteLength(JSON.stringify({ content: JSON.stringify(post) })) <= 28000);
    const element = post.zh_cn.content[0][0];
    assert.equal(element.tag, "md");
    assert(!element.text.includes("<at"));
    return marked.lexer(element.text).filter(token => token.type === "table");
  });
  assert(blocks.every(block => block.header[0].text === "论文"));
  assert.deepEqual(blocks.flatMap(block => block.rows.map(([cell]) => cell.text)), rows.map((_, n) => `论文 ${n}`));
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

test("workflow tests notify on completion only, including approval resumes and restarts", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-test-result-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = { cards: [], runs: [] };
  const flow = { id: "flow_30", test: true, hasWorkflow: true, name: "试算", originAutoloopRun: 30,
    autoloopRun: 30, state: "waiting", summary: "内部状态不应发送" };
  const record = { id: flow.id, testId: "test_30", workflow: { name: flow.name }, state: {} };
  let flows = [];
  const desk = {
    home,
    async request() { return state; },
    async configuration() {
      return { rules: { rules: [], agents: { weather: { use: "desk-flow", command: ["--workflow", "w", "--test-id", "t"] } } } };
    },
    platform: { async snapshot() { return { runs: flows }; }, async runRecord() { return record; } },
  };
  const sent = [], attempts = [];
  const connect = async () => {
    const bridge = new FeishuConnection({ desk });
    await bridge.loaded;
    bridge.phase = "connected";
    bridge.transport = {
      async sendCard(chat, card, uuid) {
        assert.equal(chat, "oc_bound");
        attempts.push(uuid);
        if (attempts.length === 1) throw new Error("temporary outage");
        sent.push(card);
        return { message_id: "om_test_result" };
      },
    };
    return bridge;
  };
  let bridge = await connect();
  await bridge.save({ ...bridge.settings, appId: "cli_test", owner: "ou_bound", chat: "oc_bound" });
  await bridge.poll();
  const start = task(30, "claimed");
  state.runs = [start];
  await bridge.poll();
  assert.deepEqual(bridge.settings.runResults.pending, [30]);
  start.state = "done";
  flows = [flow];
  await bridge.poll();
  for (const id of [31, 32]) {
    state.runs.unshift(task(id, "done", { events: [{ type: "card.answered" }] }));
    flow.autoloopRun = id;
    await bridge.poll();
  }
  assert.deepEqual(bridge.settings.runResults.pending, [30]);
  assert.equal(attempts.length, 0);
  Object.assign(flow, { state: "done", incomplete: true });
  record.status = "done";
  record.state.output = "你选择了结束，第二组尚未采集。";
  await bridge.poll();
  assert.deepEqual(bridge.settings.runResults.pending, [30]);
  bridge = await connect();
  await bridge.poll();
  await bridge.poll();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].header.title.content, "未完成");
  assert.match(JSON.stringify(sent[0]), /运行编号 · #30/);
  assert.match(JSON.stringify(sent[0]), /第二组尚未采集/);
  assert.doesNotMatch(JSON.stringify(sent[0]), /内部状态|task_followup_form|任务编号/);
  assert.deepEqual(bridge.settings.runResults.pending, []);
});

test("test summaries use only explicit output and never send raw state or local test events", async () => {
  const runs = [1, 2, 3, 4].map(id => task(id, "done"));
  runs[3].events = [{ source: "local", subject: "test:local", summary: "本机测试事件" }];
  const flows = runs.map(({ id }) => ({ id: String(id), autoloopRun: id, state: id === 3 ? "failed" : "done",
    hasWorkflow: true, test: true, summary: "raw state" }));
  const desk = {
    async configuration() { return { rules: { rules: [], agents: {} } }; },
    platform: { async runRecord(id) { return { testId: id, state: { output: id === "1" ? "完成一项" : "" } }; } },
  };
  const { ready } = await scanDesktopResults({ desk, flows, state: { runs }, previous: { cursor: 0, pending: [], delivered: {} } });
  assert.deepEqual(ready.map(item => item.id), [1, 2, 3]);
  assert.equal(ready[0].summary, "完成一项");
  assert.match(ready[1].summary, /没有返回正文/);
  assert.match(ready[2].summary, /执行失败/);
});

test("desktop progress keeps the same card across restart and completion", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-desktop-progress-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = task(15, "claimed", { attempts: 0 });
  const state = { cards: [], runs: [native] };
  const flow = { id: "flow_15", state: "running", name: "跨端进度", hasWorkflow: true, autoloopRun: 15, originAutoloopRun: 15, taskId: 15 };
  const record = { id: flow.id, status: "running", autoloopRun: 15, taskId: 15, workflow: { name: flow.name } };
  const sent = [], updated = [], notices = [];
  const transport = {
    async sendCard(_chat, card) { sent.push(card); return { message_id: "om_live_result" }; },
    async updateCard(id, card) { updated.push({ id, card }); },
    async reply(id, _text, _uuid, card) { notices.push({ id, card }); return { message_id: "om_notice" }; },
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
  assert.equal(bridge.settings.runResults.cursor, 15);
  assert.deepEqual(bridge.settings.runResults.pending, []);
  assert.equal(bridge.settings.runResults.delivered["15"] > 0, true);
  await bridge.poll();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].id, "om_live_result");
  assert.match(notices[0].card.header.title.content, /跨端进度 · 已完成/);
});

test("desktop status card pauses and resumes its task", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-desktop-status-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = task(15, "claimed", { attempts: 0 });
  const state = { cards: [], lines: [{ name: "天气", paused: null }], runs: [native] };
  const flow = { id: "flow_15", state: "running", name: "跨端进度", hasWorkflow: true, autoloopRun: 15, originAutoloopRun: 15, taskId: 15 };
  const record = { id: flow.id, status: "running", autoloopRun: 15, taskId: 15, workflow: { name: flow.name } };
  const sent = [], updated = [], actions = [];
  const transport = {
    async sendCard(_chat, card) { sent.push(card); return { message_id: "om_status_controls" }; },
    async updateCard(id, card) { updated.push({ id, card }); },
  };
  const desk = {
    home,
    async request() { return state; },
    async taskAction(input) {
      actions.push(input);
      state.lines[0].paused = input.action === "pause"
        ? { by: "ou_bound", reason: "手动暂停", since: new Date().toISOString(), until: null, skipped: null }
        : null;
    },
    async configuration() { return { rules: { rules: [], agents: {} } }; },
    platform: { async snapshot() { return { runs: [flow] }; }, async runRecord() { return record; } },
  };
  const bridge = new FeishuConnection({ desk });
  await bridge.loaded;
  bridge.transport = transport;
  bridge.phase = "connected";
  bridge.pollSoon = () => {};
  await bridge.save({ ...bridge.settings, appId: "cli_test", owner: "ou_bound", chat: "oc_bound" });
  await bridge.poll();
  assert.equal(sent.length, 1);
  assert.equal(bridge.settings.runResults.cards[15].cardRule, "天气");
  assert.equal(bridge.settings.runResults.cards[15].cardPaused, false);

  const buttons = card => (card.elements || []).filter(element => element.tag === "action")
    .flatMap(element => element.actions || []);
  const tap = button => ({
    app_id: "cli_test",
    operator: { open_id: "ou_bound" },
    context: { open_chat_id: "oc_bound", open_message_id: "om_status_controls" },
    action: { tag: "button", value: button.behaviors[0].value },
  });
  const pause = buttons(sent[0]).find(button => button.text?.content === "暂停任务");
  assert(pause);
  assert.equal((await bridge.cardAction(tap(pause), bridge.generation)).toast.type, "success");
  assert.deepEqual(actions, [{ name: "天气", action: "pause" }]);

  await bridge.poll();
  const resume = buttons(updated.at(-1).card).find(button => button.text?.content === "继续任务");
  assert(resume);
  assert.equal(bridge.settings.runResults.cards[15].cardPaused, true);
  assert.equal((await bridge.cardAction(tap(resume), bridge.generation)).toast.type, "success");
  assert.deepEqual(actions.at(-1), { name: "天气", action: "resume" });
  await bridge.poll();
  assert.equal(bridge.settings.runResults.cards[15].cardPaused, false);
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
  assert.equal(bridge.settings.runResults.cursor, 1);
  assert.deepEqual(bridge.settings.runResults.pending, []);
  assert.equal(bridge.settings.runResults.delivered["1"] > 0, true);
  assert.equal(attempts.length, 0, "first connection does not send historical results");

  const summary = "**多云** " + "晴".repeat(4300) + "。正文末尾";
  state.runs.unshift(task(2, "done", { summary }));
  await bridge.poll();
  assert.equal(bridge.settings.runResults.cursor, 2);
  assert.deepEqual(bridge.settings.runResults.pending, [2]);
  assert.equal(bridge.settings.runResults.delivered["1"] > 0, true);
  bridge = await connect();
  await bridge.poll();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(bridge.settings.runResults.cursor, 2);
  assert.deepEqual(bridge.settings.runResults.pending, []);
  assert.equal(bridge.settings.runResults.delivered["2"] > 0, true);
  bridge = await connect();
  await bridge.poll();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].body.elements.find(element => element.tag === "markdown").content, summary);
  assert.match(receipts[0].body.elements[0].text.content, /运行编号 · #2/);
});

test("a failed run missed while Feishu was offline is delivered once after rebinding", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-result-reconcile-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const finished = new Date().toISOString();
  const previousSuccess = task(14, "done", {
    summary: "此前已完成。", finished_at: finished,
  });
  const failed = task(15, "failed", {
    summary: "工作流执行失败，等待手动重试。", finished_at: finished,
  });
  const state = { cards: [], runs: [failed, previousSuccess] };
  const flow = {
    id: "flow_15", state: "failed", name: "文献研究", hasWorkflow: true,
    autoloopRun: 15, originAutoloopRun: 15, taskId: 15,
  };
  const record = {
    id: flow.id, status: "failed", autoloopRun: 15, taskId: 15,
    workflow: { name: flow.name, nodes: [] }, nodes: {},
    error: "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 27th, 2026 5:00 PM.",
  };
  const sent = [];
  const transport = {
    async sendCard(_chat, card) { sent.push(card); return { message_id: "om_recovered" }; },
  };
  const desk = {
    home,
    taskFollowups: { async canRetry() { return false; } },
    async request() { return state; },
    async configuration() { return { rules: { rules: [{ name: "天气", to: "weather" }], agents: {} } }; },
    platform: {
      async snapshot() { return { runs: [flow] }; },
      async runRecord() { return record; },
    },
  };
  const connect = async () => {
    const bridge = new FeishuConnection({ desk });
    await bridge.loaded;
    Object.assign(bridge, { phase: "connected", transport });
    return bridge;
  };
  let bridge = await connect();
  await bridge.save({ ...bridge.settings, appId: "cli_test", owner: "ou_bound", chat: "oc_bound" });
  await bridge.poll();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].header.title.content, "失败");
  assert.match(JSON.stringify(sent[0]), /模型额度已用完/);
  assert.match(JSON.stringify(sent[0]), /usage limit/i);
  assert.equal(bridge.settings.runResults.delivered["14"] > 0, true);
  assert.equal(bridge.settings.runResults.delivered["15"] > 0, true);

  bridge = await connect();
  await bridge.poll();
  assert.equal(sent.length, 1, "the recovered result is not sent twice");
});

test("already reported and Feishu-originated failures are not re-sent", async () => {
  const finished = new Date().toISOString();
  const state = { runs: [
    task(16, "failed", { finished_at: finished }),
    task(17, "failed", { finished_at: finished, events: [{ source: feishuSource, type: "message.received" }] }),
  ] };
  const desk = {
    async request() { return state; },
    async configuration() { return { rules: { rules: [{ name: "天气", to: "weather" }], agents: {} } }; },
    platform: { async snapshot() { return { runs: [] }; } },
  };
  const scan = await scanDesktopResults({
    desk, state, previous: { cursor: 20, pending: [], delivered: { 16: Date.now() } },
  });
  assert.deepEqual(scan.ready, []);
  assert.deepEqual(scan.pending, []);
  assert.equal(scan.delivered["17"] > 0, true);
});

test("migrating an old result cursor records old successes while recovering recent failures", async () => {
  const finished = new Date().toISOString();
  const state = { runs: [
    task(18, "failed", { finished_at: finished }),
    task(17, "done", { finished_at: finished }),
  ] };
  const desk = {
    async request() { return state; },
    async configuration() { return { rules: { rules: [{ name: "天气", to: "weather" }], agents: {} } }; },
    platform: { async snapshot() { return { runs: [] }; } },
  };
  const scan = await scanDesktopResults({
    desk, state, previous: { cursor: 18, pending: [] },
  });
  assert.deepEqual(scan.pending, [18]);
  assert.deepEqual(scan.ready.map(run => run.id), [18]);
  assert.equal(scan.delivered["17"] > 0, true);
  assert.equal(scan.delivered["18"], undefined);
});

test("an orphaned approval continuation still reports its terminal failure", async () => {
  const finished = new Date().toISOString();
  const state = { runs: [task(15, "done", { finished_at: finished })] };
  const flow = {
    id: "flow_15", state: "failed", name: "文献研究", hasWorkflow: true,
    autoloopRun: 15, originAutoloopRun: 14, taskId: 14,
  };
  const record = {
    id: flow.id, status: "failed", autoloopRun: 15, taskId: 14,
    workflow: { name: flow.name, nodes: [] }, nodes: {},
    error: "Agent 执行超时",
  };
  const desk = {
    async request() { return state; },
    async configuration() { return { rules: { rules: [{ name: "天气", to: "weather" }], agents: {} } }; },
    platform: {
      async snapshot() { return { runs: [flow] }; },
      async runRecord() { return record; },
    },
  };
  const scan = await scanDesktopResults({
    desk, state, previous: { cursor: 15, pending: [] },
  });
  assert.deepEqual(scan.pending, [15]);
  assert.equal(scan.ready.length, 1);
  assert.equal(scan.ready[0].id, 15);
  assert.equal(scan.ready[0].record.error, "Agent 执行超时");
});

for (const origin of ["Feishu", "desktop", "desktop Markdown"]) {
  test(`${origin} tasks deliver every result page and resume at the failed page after restart`, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-result-pages-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const fromFeishu = origin === "Feishu";
    const markdown = origin === "desktop Markdown";
    const native = task(15, "claimed", {
      attempts: 0,
      ...(fromFeishu && { events: [{ source: feishuSource, type: "message.received" }] }),
    });
    const state = { cards: [], runs: [native] };
    const flow = { id: "flow_15", state: "running", name: "基础开发", hasWorkflow: true, autoloopRun: 15, originAutoloopRun: 15, taskId: 15 };
    const record = { id: flow.id, status: "running", autoloopRun: 15, taskId: 15, cwd: home, events: native.events, workflow: { name: flow.name } };
    const desk = {
      home,
      async request(route) {
        if (route === "/v1/state") return state;
        assert.equal(route, "/v1/events/8");
        return { routed: ["飞书"], runs: [{ ...native, run: native.id }] };
      },
      async configuration() { return { rules: { rules: [], agents: {} } }; },
      platform: {
        async snapshot() { return { runs: [flow] }; },
        async runRecord() { return record; },
        async runDetail() { return {}; },
      },
    };
    const sent = [], updated = [], attempts = [], pages = [];
    const transport = {
      async sendCard(chat, card) { sent.push({ parent: chat, card }); return { message_id: "om_main" }; },
      async updateCard(id, card) { updated.push({ id, card }); },
      async reply(parent, _text, uuid, card) {
        if (parent === "om_request") {
          sent.push({ parent, card });
          return { message_id: "om_main" };
        }
        attempts.push({ parent, uuid, card });
        if (attempts.length === 2) throw new Error("temporary outage");
        pages.push({ parent, card });
        return { message_id: `om_page_${pages.length}` };
      },
      async replyPost(parent, post, uuid) { return this.reply(parent, "", uuid, { post }); },
      async uploadImage() { assert.fail("this fixture has no image to upload"); },
    };
    const connect = async () => {
      const bridge = new FeishuConnection({ desk });
      await bridge.loaded;
      Object.assign(bridge, { phase: "connected", transport });
      return bridge;
    };

    let bridge = await connect();
    const deliveries = fromFeishu ? [{
      id: "om_request", at: Date.now(), uuid: "request", direct: true, planned: true, eventId: 8,
      task: "跨端验收", workspace: { name: "项目", cwd: home }, workflow: { name: flow.name },
    }] : [];
    await bridge.save({ ...bridge.settings, appId: "cli_test", owner: "ou_bound", chat: "oc_bound", deliveries });
    await bridge.poll();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].card.header.title.content, "执行中");

    const summary = (markdown ? "## 文献研究\n\n" : "") + Array.from({ length: 210 }, (_, index) =>
      `**配置步骤 ${index + 1}**\n${'选择工作区，检查路径和权限 🔧。"<目录>"。'.repeat(8)}`)
      .concat("**正文末尾**，完成全部验证。").join("\n\n");
    assert(summary.length > 4000);
    native.state = "done";
    Object.assign(flow, { state: "done", summary });
    record.status = "done";
    if (fromFeishu) bridge.settings.deliveries[0].resultMedia = { text: "旧版截断缓存", keys: [] };
    await bridge.poll();
    assert.equal(updated.length, 1);
    assert.equal(updated[0].id, "om_main");
    assert(updated[0].card.elements.some(element => element.name === "task_followup_form"));
    assert(updated[0].card.elements.some(element =>
      (element.content || element.text?.content)?.includes(markdown ? "富文本回复" : "第 1 部分")));
    assert.equal(bridge.settings.taskCards.om_main, 15);
    assert.equal(pages.length, 1);
    assert.equal(bridge.settings.resultPages[0].pages[0].uuid, attempts[1].uuid);

    bridge = await connect();
    for (let round = 0; round < 10 && bridge.settings.resultPages?.length; round++) await bridge.poll();
    assert.equal(bridge.settings.resultPages, undefined);
    assert.equal(attempts[1].uuid, attempts[2].uuid);
    assert.deepEqual(attempts[1].card, attempts[2].card);
    assert(pages.every(page => page.parent === "om_main"));
    const all = pages.map(page => page.card);
    if (markdown) {
      const body = all.map(({ post }) => post.zh_cn.content[0][0].text);
      assert.equal(body.join("\n\n"), summary.replace(/</g, "&lt;"));
    } else {
      assert.deepEqual(all.map(card => card.header.title.content),
        pages.map((_, index) => `任务结果 · 第 ${index + 2} 部分`));
      all.unshift(updated[0].card);
      const body = all.map(card => (card.elements || card.body.elements).find(element => element.tag === "markdown").content);
      assert.equal(body.join(""), summary.replace(/</g, "&lt;"));
    }
    assert(all.every(card => Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card), msg_type: "interactive", uuid: "x".repeat(40) })) < 30_000));
    const attemptCount = attempts.length;
    await bridge.poll();
    assert.equal(attempts.length, attemptCount);
    assert.equal(updated.length, 1);
    assert.equal(sent.length, 1);
  });
}

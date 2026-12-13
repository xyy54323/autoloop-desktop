import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FeishuConnection } from "../backend/feishu.mjs";
import { agentFailureText } from "../shared/agent-failure.mjs";
import { feishuDispatchPrefix, feishuSource } from "../shared/feishu.mjs";
import { renderWorkflowGraph, workflowGraphSvg, workflowProgressGraph } from "../backend/workflow-progress-graph.mjs";

const day = 24 * 60 * 60 * 1000;
const edge = (source, target, condition) => ({ source, target, condition });
const workflow = {
  name: "基础开发",
  nodes: [
    { id: "codex", name: "Codex 处理", type: "agent", agentId: "codex", x: 240, y: 84 },
    { id: "check", name: "审核判断", type: "condition", x: 530, y: 84 },
    { id: "review", name: "人工审核", type: "approval", x: 790, y: 235 },
    { id: "finish", name: "完成", type: "python", x: 1080, y: 84 },
  ],
  edges: [
    edge("__start__", "codex"), edge("codex", "check"), edge("check", "finish"),
    edge("check", "review", { field: "needs_review", op: "eq", value: true }),
    edge("review", "finish"), edge("finish", "__end__"),
  ],
};
const agents = [{ id: "codex", name: "Codex" }];
const executing = { workflow, agents, status: "running", nodes: { codex: { status: "running" } }, edges: [edge("__start__", "codex")] };
const waiting = {
  ...executing, status: "waiting",
  nodes: { codex: { status: "completed" }, check: { status: "completed" }, review: { status: "waiting" } },
  edges: [...executing.edges, edge("codex", "check"), edge("check", "review")],
};
const completed = {
  ...waiting, status: "done", nodes: { ...waiting.nodes, review: { status: "completed" }, finish: { status: "completed" } },
  edges: [...waiting.edges, edge("review", "finish"), edge("finish", "__end__")],
};

test("task progress and result cards show attachments accepted by the workflow", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-attachment-feedback-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const connection = new FeishuConnection({ desk: { home } });
  await connection.loaded;
  connection.settings.chat = "oc_chat";
  connection.graphMedia = async () => ({ graphKey: "img_progress" });
  const cards = [];
  const transport = {
    async sendCard(_chat, card) { cards.push(card); return { message_id: "om_status" }; },
    async updateCard(_id, card) { cards.push(card); },
  };
  const item = { task: "识别视频", at: Date.now(), attachmentInputCount: 2 };
  const record = {
    ...executing,
    events: [
      { source: feishuSource, attachments: [{ name: "现场视频.mp4" }] },
      { source: "other", attachments: [{ name: "别的来源.txt" }] },
    ],
  };
  const flow = { id: "video-run", hasWorkflow: true };
  const label = () => cards.at(-1).elements[0].text.content;
  await connection.showTaskStatus(transport, item, "已派发", "");
  assert.match(label(), /附件等待工作流接收/);
  await connection.showTaskStatus(transport, item, "执行中", "", flow, { record });
  assert.match(label(), /已传入附件 · 现场视频\.mp4/);
  assert.doesNotMatch(label(), /别的来源|等待工作流接收/);
  await connection.showTaskStatus(transport, item, "已完成", "处理完成", flow, { record });
  assert.match(label(), /已传入附件 · 现场视频\.mp4/);
  assert.equal(cards.at(-1).header.title.content, "已完成");

  const weather = { task: "查天气", at: Date.now(), attachmentInputCount: 0 };
  await connection.showTaskStatus(transport, weather, "已完成", "晴", flow, { record: { ...completed, events: [] } });
  assert.match(label(), /本次未传入附件/);
});

test("a chat task waits for its permission card and dispatches once after a bound user's choice", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-task-permission-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const workspace = { id: "workspace", name: "项目", cwd: home, ruleName: "飞书 · 项目" };
  const workflow = { id: "development", name: "基础开发" };
  const sent = [], events = [];
  const transport = {
    async reply(id, text, uuid, card) {
      const messageId = `om_reply_${sent.length}`;
      sent.push({ id, text, uuid, card, messageId });
      return { message_id: messageId };
    },
  };
  const desk = {
    home,
    feishuWorkspaces: async () => [workspace],
    platform: { read: async () => ({ workflows: [{ published: workflow }] }) },
    async request(route, body) {
      if (route === "/v1/state") return { lines: [{ name: workspace.ruleName }], cards: [] };
      if (route === "/v1/events") {
        events.push(body);
        return { event: events.length };
      }
      if (/^\/v1\/events\/\d+$/.test(route)) return { routed: [] };
      throw new Error(`Unexpected request ${route}`);
    },
  };
  const open = async () => {
    const connection = new FeishuConnection({ desk });
    await connection.loaded;
    Object.assign(connection, { phase: "connected", transport });
    connection.pollSoon = () => {};
    connection.prepareMessage = async item => item.text === "你好"
      ? { response: "你好" }
      : { choice: { type: "task", workspace_id: workspace.id }, directories: [], workflow, text: item.text,
          context: { imageNotes: "附件资料" } };
    return connection;
  };
  const owner = "ou_owner", chat = "oc_chat", appId = "cli_permissions";
  let connection = await open();
  await connection.save({ deliveries: [], owner, chat, appId, privateAccessSince: 1 });
  async function receive(id, text) {
    await connection.receive({
      sender: { sender_type: "user", sender_id: { open_id: owner } },
      message: { chat_type: "p2p", chat_id: chat, message_type: "text", message_id: id,
        create_time: Date.now(), content: JSON.stringify({ text }) },
    }, connection.generation);
    connection.planNextMessage();
    for (let count = 0; connection.planning && count < 100; count++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(connection.planning, false);
    await connection.queue(() => connection.poll());
  }
  const tap = (sentCard, access, operator = owner) => ({
    app_id: appId, operator: { open_id: operator },
    context: { open_chat_id: chat, open_message_id: sentCard.messageId },
    action: { tag: "button", value: sentCard.card.body.elements.find(node =>
      node.behaviors?.[0].value.access === access).behaviors[0].value },
  });
  await receive("om_greeting", "你好");
  assert.equal(sent.at(-1).text, "你好");
  await receive("om_request", "处理任务");
  const permission = sent.at(-1);
  assert.equal(permission.card.header.title.content, "选择工作区权限");
  assert.deepEqual(permission.card.body.elements.filter(item => item.tag === "button").map(item => item.text.content),
    ["工作区可写", "完全权限"]);
  assert.equal(events.length, 0);

  connection = await open();
  await connection.queue(() => connection.poll());
  assert.equal(sent.at(-1), permission);
  const submit = event => connection.cardAction(event, connection.generation);
  assert.equal((await submit(tap(permission, "full", "ou_other"))).toast.type, "error");
  const responses = await Promise.all([submit(tap(permission, "full")), submit(tap(permission, "edit"))]);
  assert.deepEqual(responses.map(item => item.toast.type), ["success", "info"]);
  await connection.queue(() => connection.poll());
  await connection.queue(() => connection.poll());
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0].detail.slice(feishuDispatchPrefix.length)), {
    workflowId: workflow.id, text: "处理任务", imageNotes: "附件资料", workspaceAccess: "full",
  });

  await receive("om_expiring", "过期任务");
  const expiring = sent.at(-1);
  connection.settings.deliveries.find(item => item.id === "om_expiring").plannedAt -= day;
  assert.equal((await submit(tap(expiring, "edit"))).toast.type, "info");
  await connection.queue(() => connection.poll());
  assert.equal(events.length, 1);

  await receive("om_explicit", "工作区权限：工作区可写\n显式指定权限");
  assert.equal(events.length, 2);
  assert.equal(JSON.parse(events[1].detail.slice(feishuDispatchPrefix.length)).workspaceAccess, "edit");
  assert(!sent.some(item => item.id === "om_explicit" && item.card?.header.title.content === "选择工作区权限"));
});

test("a scheduler Agent quota failure replies immediately instead of remaining planned forever", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-planner-failure-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const replies = [];
  const bridge = new FeishuConnection({ desk: { home } });
  await bridge.loaded;
  bridge.phase = "connected";
  bridge.transport = {
    async reply(id, text) {
      replies.push({ id, text });
      return { message_id: "om_failure_reply" };
    },
  };
  await bridge.save({
    enabled: true, deliveries: [{
      id: "om_quota", text: "继续处理", uuid: "quota-message", at: Date.now(), direct: true,
    }],
  });
  bridge.prepareMessage = async () => {
    throw new Error("You’ve hit your usage limit. Try again after the quota resets.");
  };

  bridge.planNextMessage();
  for (let count = 0; bridge.planning && count < 100; count++)
    await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(bridge.planning, false);
  assert.equal(bridge.settings.deliveries[0].planned, true);
  assert.match(bridge.settings.deliveries[0].response, /模型额度已用完/);
  await bridge.queue(() => bridge.poll());
  assert.deepEqual(replies, [{ id: "om_quota", text: bridge.settings.deliveries[0].response }]);
  assert.equal(bridge.settings.deliveries[0].doneAt > 0, true);
});

test("Agent failures distinguish quota exhaustion, temporary throttling and authentication", () => {
  assert.match(agentFailureText("You’ve hit your usage limit. Try again later."), /模型额度已用完/);
  assert.match(agentFailureText("HTTP 429: too many requests"), /请求频率达到上限/);
  assert.match(agentFailureText("HTTP 401: not logged in"), /未登录或凭据失效/);
});

test("workflow preview renders a PNG highlighting the live node and the branch actually taken", async () => {
  const graph = workflowProgressGraph(waiting, agents);
  assert.equal(graph.current, "人工审核");
  assert.equal(graph.nodes.find(node => node.id === "review").status, "waiting");
  assert.equal(graph.edges.find(edge => edge.target.id === "review").status, "completed");
  assert.equal(graph.edges.find(edge => edge.source.id === "check" && edge.target.id === "finish").status, "pending");
  assert.equal(graph.nodes.find(node => node.id === "__end__").status, "pending");
  assert.equal(workflowProgressGraph(completed, agents).nodes.at(-1).status, "completed");
  const { svg, width, height } = workflowGraphSvg(graph);
  assert.match(svg, /needs_review 等于 true/);
  assert.match(svg, /人工审核/);
  assert.match(svg, /#ac6b16/);
  assert.ok(width <= 1500 && height <= 1100 && height > 100);
  const png = await renderWorkflowGraph(graph);
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), width);
  assert.equal(png.readUInt32BE(20), height);
  const hostile = workflowProgressGraph({ ...executing, workflow: { ...workflow, nodes: [{ ...workflow.nodes[0], name: "<script>" }] } }, agents);
  assert.match(workflowGraphSvg(hostile).svg, /&lt;script&gt;/);
  assert.doesNotMatch(workflowGraphSvg(hostile).svg, /<script>/);
});

function task(id, eventId, age = 0) {
  return {
    id, eventId, at: Date.now() - age, uuid: id, direct: true, planned: true,
    task: id === "om_first" ? "修复进度" : "修改文档", workflow: { name: "基础开发" }, workspace: { name: "Autoloop" },
  };
}

test("progress keeps a fixed thread across days, restart, approval and parallel tasks", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-progress-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runs = new Map([
    [1, { id: "first", record: executing, native: "running" }],
    [2, { id: "second", record: waiting, native: "done" }],
  ]);
  const sent = [], updated = [], uploaded = [];
  const transport = {
    async reply(id, text, uuid, card) {
      sent.push({ id, card });
      return { message_id: `om_card_${sent.length}` };
    },
    async sendCard(id, card) {
      sent.push({ id, card });
      return { message_id: `om_card_${sent.length}` };
    },
    async updateCard(id, card) { updated.push({ id, card }); },
    async uploadImage(image) { uploaded.push(image); return `img_v3_${uploaded.length}`; },
  };
  const desk = {
    home,
    async request(route) {
      if (route === "/v1/state") return { cards: [] };
      const run = runs.get(Number(route.split("/").at(-1)));
      return { routed: ["飞书"], runs: [{ run: Number(route.split("/").at(-1)), state: run.native, summary: "已结束" }] };
    },
    platform: {
      async snapshot() {
        return { runs: [...runs].map(([number, run]) => ({
          id: run.id, originAutoloopRun: number, name: workflow.name,
          state: run.record.status, hasWorkflow: true, summary: run.record.summary,
        })) };
      },
      async runRecord(id) { return [...runs.values()].find(run => run.id === id).record; },
      async runDetail() { return {}; },
    },
  };
  const start = async () => {
    const bridge = new FeishuConnection({ desk, renderGraph: async graph => Buffer.from(workflowGraphSvg(graph).svg) });
    await bridge.loaded;
    bridge.transport = transport;
    bridge.phase = "connected";
    return bridge;
  };
  let bridge = await start();
  const owner = "ou_owner", chat = "oc_chat";
  const oldFirst = { ...task("om_first", 1, 2 * day), doneAt: Date.now() - day, cardId: "om_old",
    cardStatus: "失败", cardSummary: "任务尚未返回结果，请在 Autoloop 查阅运行记录。" };
  await bridge.save({ ...bridge.settings, owner, chat, appId: "cli_test", deliveries: [oldFirst, task("om_second", 2)] });
  bridge = await start();
  await bridge.poll();
  assert.equal(sent.length, 1);
  assert.equal(updated[0].id, "om_old");
  assert.equal(updated[0].card.header, undefined);
  assert.deepEqual(updated[0].card.elements.map(element => element.tag), ["div", "img"]);
  assert.match(updated[0].card.elements[0].text.content, /任务编号 · #1$/);
  assert.equal(sent[0].card.header, undefined);
  assert.deepEqual(sent[0].card.elements.map(element => element.tag), ["div", "img"]);
  assert.match(sent[0].card.elements[0].text.content, /任务编号 · #2$/);
  assert.equal(bridge.settings.deliveries.every(item => !item.doneAt), true);
  assert.equal(uploaded.length, 2);

  bridge = await start();
  await bridge.poll();
  assert.equal(updated.length, 1);
  assert.equal(uploaded.length, 2);
  runs.get(1).record = { ...executing, nodes: { codex: { status: "completed" }, check: { status: "running" } } };
  await bridge.poll();
  assert.equal(updated.at(-1).id, "om_old");
  assert.equal(updated.at(-1).card.elements[1].img_key, "img_v3_3");
  assert.equal(uploaded.length, 3);

  const menu = { event_key: "autoloop_task_progress", operator: { operator_id: { open_id: "ou_other" } } };
  await bridge.receiveBotMenu(menu, bridge.generation);
  assert.equal(sent.length, 1);
  await bridge.receiveBotMenu({ ...menu, operator: { operator_id: { open_id: owner } } }, bridge.generation);
  assert.equal(sent[1].id, chat);
  assert.equal(sent[1].card.header.title.content, "任务进度");
  assert.deepEqual(sent[1].card.body.elements.filter(element => element.tag === "img").map(element => element.img_key),
    ["img_v3_3", "img_v3_2"]);
  assert.equal(uploaded.length, 3);
  const oldListAction = {
    operator: { open_id: owner }, context: { open_chat_id: chat, open_message_id: "om_card_2" },
    action: { value: { action: "view_task_progress" } },
  };
  assert.equal((await bridge.cardAction({ ...oldListAction, context: { ...oldListAction.context, open_chat_id: "oc_other" } }, bridge.generation)).toast.type, "error");

  bridge = await start();
  const beforeSync = updated.length;
  await bridge.poll();
  assert.equal(updated.length, beforeSync);
  runs.get(2).record = { ...waiting, status: "running", nodes: { ...waiting.nodes, review: { status: "running" } } };
  await bridge.poll();
  assert.equal(sent.length, 2);
  assert.deepEqual(updated.findLast(item => item.id === "om_card_2").card.body.elements
    .filter(element => element.tag === "img").map(element => element.img_key), ["img_v3_3", "img_v3_4"]);
  assert.equal(uploaded.length, 4, "reuse each upload between the live view and the task card");

  runs.get(1).record = { ...completed, summary: "**已修复**" };
  runs.get(1).native = "done";
  await bridge.poll();
  const final = updated.findLast(item => item.id === "om_old").card;
  assert.equal(final.header.title.content, "已完成");
  assert.match(final.elements[0].text.content, /任务编号 · #1/);
  assert.equal(final.elements.find(element => element.tag === "markdown").content, "**已修复**");
  assert.ok(bridge.settings.deliveries[0].doneAt);
  assert.equal(sent.length, 3);
  assert.equal(sent.at(-1).id, "om_old");
  assert.match(sent.at(-1).card.header.title.content, /已完成/);
  assert.match(sent.at(-1).card.body.elements[0].text.content, /已修复/);
  assert.deepEqual(updated.findLast(item => item.id === "om_card_2").card.body.elements
    .filter(element => element.tag === "img").map(element => element.img_key), ["img_v3_4"]);

  // A card outside Feishu's update window gets a replacement when its state changes.
  bridge.settings.deliveries[1].cardSentAt = Date.now() - 15 * day;
  runs.get(2).record = { ...completed, summary: "文档已更新" };
  await bridge.poll();
  assert.equal(sent.at(-1).id, chat);
  assert.equal(sent.at(-1).card.header.title.content, "已完成");
  assert.equal(bridge.settings.deliveries[1].cardId, "om_card_4");

  const command = {
    sender: { sender_type: "user", sender_id: { open_id: owner } },
    message: { chat_type: "p2p", chat_id: chat, message_id: "om_query", message_type: "text",
      create_time: String(Date.now()), content: JSON.stringify({ text: "做到哪了" }) },
  };
  await bridge.receive(command, bridge.generation);
  assert.equal(sent.at(-1).id, "om_query");
  assert.match(sent.at(-1).card.body.elements[0].text.content, /没有运行中/);
  runs.set(3, { id: "desktop", record: executing, native: "running" });
  await bridge.poll();
  assert.equal(updated.at(-1).id, "om_card_5");
  const desktopImages = updated.at(-1).card.body.elements.filter(element => element.tag === "img").map(element => element.img_key);
  assert.equal(desktopImages.length, 1);
  assert.match(desktopImages[0], /^img_v3_\d+$/);
  assert.equal(sent.length, 5);
});

test("task progress card pauses and resumes a task and stops its current run", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-progress-controls-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const owner = "ou_owner", chat = "oc_chat", appId = "cli_controls";
  const state = {
    cards: [],
    lines: [{ id: "飞书 · 控制", name: "飞书 · 控制", paused: null }],
    runs: [{ id: 12, rule: "飞书 · 控制", state: "claimed", attempts: 2, stopping: false }],
  };
  const record = { ...executing, id: "run_12", autoloopRun: 12, workflow: { name: "基础开发" } };
  const sent = [], updated = [], actions = [], stops = [];
  const transport = {
    async sendCard(id, card) {
      assert.equal(id, chat);
      sent.push(card);
      return { message_id: "om_progress_controls" };
    },
    async updateCard(id, card) { updated.push({ id, card }); },
    async uploadImage() { return "img_controls"; },
  };
  const desk = {
    home,
    async request(route) {
      if (route === "/v1/state") return structuredClone(state);
      throw new Error(`Unexpected request ${route}`);
    },
    async taskAction(input) {
      actions.push(input);
      state.lines[0].paused = input.action === "pause"
        ? { by: owner, reason: "飞书暂停", since: new Date().toISOString(), until: null, skipped: null }
        : null;
    },
    async stop(input) { stops.push(input); },
    platform: {
      async snapshot() {
        return { runs: [{
          id: record.id, autoloopRun: 12, originAutoloopRun: 12, name: "基础开发",
          state: record.status, hasWorkflow: true, test: false,
        }] };
      },
      async runRecord() { return record; },
    },
  };
  const bridge = new FeishuConnection({ desk, renderGraph: async graph => Buffer.from(workflowGraphSvg(graph).svg) });
  await bridge.loaded;
  bridge.transport = transport;
  bridge.phase = "connected";
  bridge.pollSoon = () => {};
  await bridge.save({
    ...bridge.settings, owner, chat, appId,
    deliveries: [{ id: "om_request", at: Date.now(), task: "核对驱动切换", cardRunId: record.id,
      workspace: { ruleName: "飞书 · 控制" }, workflow: { name: "基础开发" } }],
  });
  await bridge.openProgressView({ menuEventId: "menu_controls" });
  const button = (card, label) => card.body.elements.find(element =>
    element.tag === "button" && element.text?.content === label);
  const tap = (value, overrides = {}) => ({
    app_id: appId,
    operator: { open_id: owner },
    context: { open_chat_id: chat, open_message_id: "om_progress_controls" },
    action: { tag: "button", value },
    ...overrides,
  });

  let current = await bridge.settings.progressView;
  assert.equal(current.id, "om_progress_controls");
  assert.equal(current.graphs[0].taskName, "飞书 · 控制");
  assert.equal(current.graphs[0].paused, false);
  assert.deepEqual(current.graphs[0].stop, { runId: record.id, dispatchId: 12, attempt: 2 });
  let currentCard = sent.at(-1);
  const pause = button(currentCard, "暂停任务");
  assert(pause);
  assert(button(currentCard, "终止本次运行"));

  assert.equal((await bridge.cardAction(tap(pause.behaviors[0].value), bridge.generation)).toast.type, "success");
  assert.deepEqual(actions, [{ name: "飞书 · 控制", action: "pause" }]);
  assert.equal(state.lines[0].paused.reason, "飞书暂停");

  await bridge.syncProgressView(transport, (await desk.platform.snapshot()).runs, state);
  current = bridge.settings.progressView;
  currentCard = updated.at(-1).card;
  const resume = button(currentCard, "继续任务");
  assert(resume);
  assert.equal((await bridge.cardAction(tap(resume.behaviors[0].value), bridge.generation)).toast.type, "success");
  assert.deepEqual(actions.at(-1), { name: "飞书 · 控制", action: "resume" });
  assert.equal(state.lines[0].paused, null);

  const stop = button(currentCard, "终止本次运行");
  assert.equal((await bridge.cardAction(tap(stop.behaviors[0].value), bridge.generation)).toast.type, "success");
  assert.deepEqual(stops, [{ id: 12 }]);
  assert.equal((await bridge.cardAction(tap(pause.behaviors[0].value, {
    context: { open_chat_id: "oc_other", open_message_id: "om_progress_controls" },
  }), bridge.generation)).toast.type, "error");
});

test("Feishu continuation recognizes task numbers and keeps attachments on the selected task", async t => {
  const queued = [], replies = [], imageCalls = [];
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-continue-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const desk = { home, taskFollowups: {
    async candidates() { return [{ id: 33, name: "Autoloop 项目" }, { id: 32, name: "天气" }]; },
    async read(id) { return queued.find(request => request.id === id); },
    async enqueue(request) { queued.push(request); },
  } };
  const bridge = new FeishuConnection({ desk, recognize: async (_desk, _transport, images) => {
    imageCalls.push(images);
    if (images[0].key === "img_unreadable") throw new Error("fixture");
    return "截图显示测试失败";
  } });
  await bridge.loaded;
  await bridge.save({ ...bridge.settings, appId: "cli_test", owner: "ou_owner", chat: "oc_chat" });
  bridge.transport = { async reply(id, text) { replies.push({ id, text }); return { message_id: `om_reply_${id}` }; } };
  async function receive(id, text, { parent, image } = {}) {
    const post = text && image;
    await bridge.receive({
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: { chat_type: "p2p", chat_id: "oc_chat", message_id: id, parent_id: parent,
        message_type: post ? "post" : image ? "image" : "text", create_time: String(Date.now()),
        content: JSON.stringify(post ? { content: [[{ tag: "text", text }, { tag: "img", image_key: image }]] }
          : image ? { image_key: image } : { text }) },
    }, bridge.generation);
  }

  await receive("om_prefix", "＃33 继续，还有问题，我同意后并没有继续开始工作");
  assert.equal(queued[0].taskId, 33);
  assert.equal(queued[0].text, "还有问题，我同意后并没有继续开始工作");
  await receive("om_previous", "继续在上一个任务工作：核对ＡＰＩ");
  assert.match(replies.at(-1).text, /请选择要继续的任务[\s\S]*#33[\s\S]*#32/);
  assert.equal(queued.length, 1);
  await receive("om_selected", "继续 #３３");
  assert.equal(queued[1].taskId, 33);
  assert.equal(queued[1].text, "核对ＡＰＩ");
  await receive("om_selected", "继续 #３３");
  assert.equal(queued.length, 2);
  await receive("om_bare", "继续上一条任务");
  assert.match(replies.at(-1).text, /请选择要继续的任务/);
  await receive("om_bare_selection", "#33 继续");
  assert.equal(queued[2].taskId, 33);
  assert.match(queued[2].text, /已有上下文/);
  await receive("om_tight", "继续 #３３补测试");
  assert.equal(queued[3].taskId, 33);
  assert.equal(queued[3].text, "补测试");
  const photo = { parent: "om_reply_om_prefix", image: "img_fixture" };
  await receive("om_photo", "", photo);
  assert.equal(queued[4].taskId, 33);
  assert.match(queued[4].text, /截图显示测试失败/);
  await receive("om_photo", "", photo);
  assert.equal(imageCalls.length, 1);
  assert.equal(queued.length, 5);
  await receive("om_post", "继续 #32补测试", photo);
  assert.equal(queued[5].taskId, 32);
  assert.match(queued[5].text, /^补测试[\s\S]*截图显示测试失败/);
  await receive("om_unreadable", "", { ...photo, image: "img_unreadable" });
  assert.equal(queued.length, 6);
  assert.match(replies.at(-1).text, /请重发图片/);
  assert.deepEqual(bridge.settings.deliveries, []);
});

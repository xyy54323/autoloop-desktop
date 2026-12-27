import { mkdir, mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { DeskService } from "../backend/service.mjs";
import { createWorkflow } from "../shared/workflows.mjs";
import { FeishuConnection } from "../backend/feishu.mjs";
import { startToolService } from "../backend/tool-service.mjs";
import { feishuEvent, feishuSource } from "../shared/feishu.mjs";
const exec = promisify(execFile);
const home = await mkdtemp(path.join(tmpdir(), "autoloop-native-flow-"));
const core = process.env.AUTOLOOP_DESK_CORE || path.resolve(import.meta.dirname, "../core");
const cli = path.join(core, "bin/agent-autoloop.ts");
const env = { ...process.env, AGENT_AUTOLOOP_HOME: home, NO_COLOR: "1" };
delete env.ELECTRON_RUN_AS_NODE;
let child, feishu, closeTools, logs = "";
const closedPort = createServer();
await new Promise(resolve => closedPort.listen(0, "127.0.0.1", resolve));
const port = closedPort.address().port; await new Promise(resolve => closedPort.close(resolve));
async function until(read, predicate, label, timeout = 60000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) { const value = await read().catch(() => null); last = value; if (value && predicate(value)) return value; const failed = [...(value?.state?.runs || value?.runs || []), ...(value?.platform?.runs || [])].find(run => run.error); if (failed) throw new Error(`${label}执行失败：${failed.error}\n${logs.slice(-6000)}`); await new Promise(resolve => setTimeout(resolve, 300)); }
  throw new Error(`等待${label}超时\n${JSON.stringify((last?.state?.runs || last?.runs || []).map(({ state, error }) => ({ state, error })))}\n${logs.slice(-6000)}`);
}
try {
  await exec(process.execPath, [cli, "init", "--command", "node --version", "--no-service", "--port", String(port)], { env, windowsHide: true, timeout: 30000 });
  const configFile = path.join(home, "config.json"), rulesFile = path.join(home, "rules.json");
  const config = JSON.parse(await readFile(configFile)); config.channels = {};
  const rules = JSON.parse(await readFile(rulesFile)); rules.channels = {}; rules.rules = [];
  await writeFile(configFile, JSON.stringify(config)); await writeFile(rulesFile, JSON.stringify(rules));
  const desk = new DeskService({ home, root: core, node: process.execPath });
  const workflow = createWorkflow("", "code"); workflow.name = "原生调度验收";
  workflow.nodes[0].code = 'from pathlib import Path\np = Path("executions.txt")\np.write_text(p.read_text() + "x" if p.exists() else "x")\nreturn {"output": state["input"].strip()}';
  workflow.fields.push({ name: "approved", type: "boolean", default: false, reducer: "replace" });
  workflow.nodes.push({ id: "confirm", name: "人工确认", type: "approval", question: "原生流程是否继续？", options: ["继续", "取消"], outputField: "approved", x: 550, y: 90 }, { id: "finish", name: "完成", type: "python", code: 'return {"output": "原生调度与审批已完成" if state["approved"] else "已取消"}', x: 800, y: 90 });
  workflow.edges = [{ source: "__start__", target: "process" }, { source: "process", target: "confirm" }, { source: "confirm", target: "finish" }, { source: "finish", target: "__end__" }].map((edge, i) => ({ ...edge, id: String(i) }));
  await desk.saveWorkflow({ workflow, publish: true });
  child = spawn(process.execPath, [cli, "up"], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { logs = (logs + chunk).slice(-12000); });
  await until(() => desk.snapshot(), value => Boolean(value.state), "隔离调度器启动");
  await desk.setWorkflowEnabled({ id: workflow.id, enabled: false });
  const publishedBeforeTest = JSON.stringify((await desk.platform.read()).workflows[0].published);
  await desk.runWorkflow({ id: workflow.id, test: true, cwd: home, initialState: { input: "原生调用" } });
  const waiting = await until(() => desk.snapshot(), value => value.state?.cards.some(card => card.title === "原生流程是否继续？"), "LangGraph 人工确认卡片");
  const card = waiting.state.cards.find(card => card.title === "原生流程是否继续？");
  assert.equal((await readFile(path.join(home, "executions.txt"), "utf8")), "x");
  await desk.answer({ id: card.id, choice: 0 });
  const complete = await until(() => desk.getPlatform(), value => value.runs.some(run => run.state === "done"), "LangGraph 恢复完成");
  assert.equal(complete.runs[0].summary, "原生调度与审批已完成");
  assert.equal(complete.runs[0].dispatch.mode, "direct");
  assert.equal((await readFile(path.join(home, "executions.txt"), "utf8")), "x");
  assert(complete.runs[0].autoloopRun > 0);
  await until(() => desk.snapshot(), value => value.state?.runs.some(run => run.summary?.includes("原生调度与审批已完成")), "原生运行结果");
  console.log("PASS actual Autoloop queue → local bridge → LangGraph → native approval card → checkpoint resume → actual run result; no model calls");
  assert.equal((await desk.platform.read()).workflows[0].enabled, false);
  assert.equal(JSON.stringify((await desk.platform.read()).workflows[0].published), publishedBeforeTest);
  await desk.renameWorkflow({ id: workflow.id, name: "改名后的原生调度验收" });
  const repeat = await desk.runWorkflow({ id: workflow.id, test: true, cwd: home, initialState: { input: "新快照" } });
  const nextReview = await until(() => desk.snapshot(), snapshot => snapshot.platform.runs.some(run =>
    run.autoloopRun === repeat.run && run.state === "waiting") && snapshot.state.cards.some(item => item.title === card.title),
    "重命名后再次审核");
  const nextCard = nextReview.state.cards.find(item => item.title === card.title);
  const nextRecord = nextReview.platform.runs.find(run => run.autoloopRun === repeat.run);
  assert.equal(nextRecord.name, "改名后的原生调度验收");
  assert.equal(nextCard.text, "新快照");
  assert.equal((await desk.resolve({ id: nextCard.id, reason: "结束测试" })).changed, true);
  assert.equal((await desk.platform.runRecord(nextRecord.id)).status, "cancelled");
  console.log("PASS testing after rename uses the new snapshot and closing the card releases its waiting run");
  await desk.deleteWorkflow({ id: workflow.id });
  assert.equal((await desk.configuration()).rules.rules.length, 0);
  assert.equal((await desk.platform.read()).workflows.length, 0);
  assert((await desk.getPlatform()).runs.some(run => run.workflowId === workflow.id && run.state === "done"));
  await desk.saveWorkflow({ workflow, publish: true });
  console.log("PASS finished native test templates are cleaned when deleting a workflow; execution history remains");
  console.log("PASS draft test uses native approval/resume without enabling or publishing the workflow");
  const current = await desk.configuration();
  await desk.saveTask({ revision: current.revision, name: "人工分配验收", agent: Object.keys(current.rules.agents)[0], cwd: home, prompt: "请先选择流程", workflowId: "auto", schedule: "manual" });
  await desk.taskAction({ name: "人工分配验收", action: "pause" });
  const pausedTask = await desk.snapshot();
  const pausedLine = pausedTask.state.lines.find(line => line.name === "人工分配验收");
  assert(pausedLine.paused);
  const renamedTask = await desk.saveTask({ revision: pausedTask.revision, originalName: "人工分配验收", name: "改名后的分配任务", renameOnly: true });
  assert.equal(renamedTask.tasks.find(task => task.name === pausedLine.name).displayName, "改名后的分配任务");
  assert.deepEqual(renamedTask.state.lines.find(line => line.name === pausedLine.name).paused, pausedLine.paused);
  await desk.taskAction({ name: pausedLine.name, action: "resume" });
  await desk.taskAction({ name: "人工分配验收", action: "run" });
  const routed = await until(() => desk.snapshot(), value => value.state?.cards.some(card => card.title === "选择工作流"), "原生人工分配卡片");
  const routeCard = routed.state.cards.find(card => card.title === "选择工作流");
  assert.equal(routeCard.options.length, 2);
  await desk.answer({ id: routeCard.id, choice: 1 });
  await until(() => desk.getPlatform(), value => value.runs.some(run => run.state === "cancelled" && run.summary === "已取消本次工作流分配"), "取消人工分配");
  console.log("PASS native manual routing with one candidate and cancellation");
  workflow.nodes = [{ id: "long_step", name: "可停止步骤", type: "python", code: 'import time\ntime.sleep(60)\nreturn {"output": "不应完成"}' }];
  workflow.edges = [{ id: "long-start", source: "__start__", target: "long_step" }, { id: "long-end", source: "long_step", target: "__end__" }];
  await desk.saveWorkflow({ workflow, publish: true });
  await desk.runWorkflow({ id: workflow.id, cwd: home });
  const running = await until(() => desk.getPlatform(), value => value.runs.some(run => run.state === "running" && run.node === "long_step"), "可停止的运行");
  const run = running.runs.find(run => run.state === "running");
  await desk.stop({ id: run.autoloopRun });
  await until(() => desk.getPlatform(), value => value.runs.some(item => item.id === run.id && item.state === "cancelled"), "停止原生进程后同步工作流状态");
  console.log("PASS stopping the actual native process tree also marks the workflow stopped");

  const eventWorkflow = createWorkflow("", "code");
  eventWorkflow.name = "整理新笔记";
  eventWorkflow.fields.push({ name: "events", type: "list", default: [], reducer: "replace" });
  eventWorkflow.nodes[0].code = 'return {"output": state["events"][0]["detail"] if state["events"] else state["input"]}';
  await desk.saveWorkflow({ workflow: eventWorkflow, publish: true });
  async function saveEventTask(name, schedule = "event", originalName) {
    const { rules, revision } = await desk.configuration();
    return desk.saveTask({ name, originalName, revision, agent: Object.keys(rules.agents)[0], workflowId: eventWorkflow.id,
      cwd: home, prompt: "整理测试资料", schedule, eventSource: "local", eventTypes: "note.created" });
  }
  const eventTask = "收到新笔记";
  const eventInput = { name: eventTask, detail: "今天完成了事件触发验收。" };
  const savedEvent = await saveEventTask(eventTask);
  assert.deepEqual(savedEvent.tasks.find(task => task.name === eventTask).when, { source: "local", types: ["note.created"] });
  const emitted = await desk.sendTestEvent({ ...eventInput, revision: savedEvent.revision });
  assert.deepEqual(emitted.routed, [eventTask]);
  const eventRun = await until(() => desk.snapshot(), value => value.state?.runs.some(run => run.rule === eventTask && run.state === "done"), "从本机事件执行工作流");
  const nativeEventRun = eventRun.state.runs.find(run => run.rule === eventTask);
  const flow = eventRun.platform.runs.find(run => run.autoloopRun === nativeEventRun.id);
  assert.equal(nativeEventRun.events[0].type, "note.created");
  assert.equal(flow.events[0].type, "note.created");
  assert.equal(flow.summary, eventInput.detail);
  await desk.taskAction({ name: eventTask, action: "pause" });
  await assert.rejects(() => desk.sendTestEvent(eventInput), /任务已暂停/);
  await desk.taskAction({ name: eventTask, action: "resume" });
  await saveEventTask("同一事件的其他任务");
  await assert.rejects(() => desk.sendTestEvent(eventInput), /其他任务/);
  const manual = await saveEventTask(eventTask, "manual", eventTask);
  assert.match(manual.tasks.find(task => task.name === eventTask).when.types[0], /^desk\.[a-f0-9]{8}$/);
  await assert.rejects(() => desk.sendTestEvent(eventInput), /具体事件类型/);
  console.log("PASS real source credential → matching event rule → queue → LangGraph event data and overview metadata; pause, conflicts and manual conversion protected");

  const credentials = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value).reverse(),
    decryptString: value => Buffer.from(value).reverse().toString(),
  };
  const fixtureImage = Buffer.from("89504e470d0a1a0a", "hex");
  const fixtureGraph = Buffer.concat([fixtureImage, Buffer.from("workflow graph")]);
  let client; const replies = [], updates = [], recognized = [], screenshots = [], approvals = [], results = [], renderedGraphs = [];
  const taskForms = [];
  const elements = card => card?.elements || card?.body?.elements || [];
  const currentCard = delivery => ({ ...delivery, card: updates.findLast(item => item.messageId === delivery.messageId)?.card || delivery.card });
  const cardForRun = (id, status, originals = results) => originals.filter(item => item.card).map(currentCard).find(item =>
    (!status || item.card.header?.title.content === status) &&
    elements(item.card)[0]?.text?.content?.split("\n").includes(`运行编号 · #${id}`));
  const createTransport = options => {
    client = options;
    return {
      verify: async () => {},
      start: async () => options.onState("connected"),
      close() {},
      sendCard: async (chat, card, uuid) => {
        assert.equal(chat, "oc_example");
        if (card.header?.title.content === "发布任务") {
          const messageId = `om_form_${taskForms.length + 1}`;
          taskForms.push({ card, messageId });
          return { message_id: messageId };
        }
        if (card.header?.title.content !== "工作流待审核") {
          const messageId = `om_result_${results.length + 1}`;
          results.push({ card, messageId, uuid });
          return { message_id: messageId };
        }
        const messageId = `om_approval_${approvals.length + 1}`;
        approvals.push({ card, messageId, uuid });
        return { message_id: messageId };
      },
      reply: async (id, text, uuid, card) => {
        // Nested replies must not accumulate parent IDs beyond the transport's ID limit.
        const messageId = card ? `om_bot_${uuid.replaceAll("-", "")}` : `om_bot_${id}`;
        replies.push({ id, text, messageId, ...(card && { card }) });
        return { message_id: messageId };
      },
      updateCard: async (messageId, card) => updates.push({ messageId, card }),
      uploadImage: async bytes => {
        if (bytes.equals(fixtureGraph)) return "img_workflow_graph";
        assert.deepEqual(bytes, fixtureImage);
        return "img_uploaded";
      },
      replyImage: async (id, key) => replies.push({ id, key }),
    };
  };
  const feishuOptions = {
    desk, secureStorage: credentials, createTransport,
    renderGraph: async graph => {
      renderedGraphs.push(graph);
      return fixtureGraph;
    },
    recognize: async (_desk, _transport, images, text) => {
      recognized.push({ images, text });
      return "图片中有一个红色正方形";
    },
    capture: {
      windows: async name => {
        if (name === "微信") return [{ id: "window:app:0", name: "微信" }];
        if (name === "不存在") return [];
        return [{ id: "window:1:0", name: name + " 1" }, { id: "window:2:0", name: name + " 2" }];
      },
      window: async window => {
        screenshots.push(window.id);
        return fixtureImage;
      },
      primary: async () => {
        screenshots.push("primary");
        return fixtureImage;
      },
      page: async () => {
        screenshots.push("page");
        return fixtureImage;
      },
    },
  };
  feishu = new FeishuConnection(feishuOptions);
  const appId = "cli_integrationfixture", appSecret = "integration_fixture_secret";
  const connected = await feishu.connect({ appId, appSecret });
  assert.equal(connected.phase, "connected");
  assert.equal(connected.enabled, true);
  assert(!JSON.stringify(connected).includes(appSecret));
  assert(!(await readFile(feishu.file, "utf8")).includes(appSecret));
  assert((await desk.snapshot()).eventSources.some(source => source.id === feishuSource && source.name === "飞书"));
  const notification = (id, text, options = {}) => ({
    sender: { sender_type: options.senderType || "user", sender_id: { open_id: options.owner || "ou_example" } },
    message: { chat_type: options.chatType || "p2p", chat_id: options.chat || "oc_example", message_type: options.type || "text",
      message_id: `om_${id}`, parent_id: options.parent, content: JSON.stringify(options.content || { text }), create_time: String(options.timestamp ?? Date.now()) },
  });
  const taskMenu = (id, owner = "ou_example", application = client.appId) => ({
    header: { app_id: application, event_id: id },
    event: { event_key: "autoloop_task_create", operator: { operator_id: { open_id: owner } } },
  });
  await client.onMessage(notification("unbound", "连接前的消息"));
  await client.onBotMenu(taskMenu("unbound-menu"));
  assert.equal(taskForms.length, 0);
  const { code } = await feishu.pair();
  await client.onMessage(notification("groupPair", code, { chatType: "group" }));
  assert.equal((await feishu.status()).bound, false);
  await client.onMessage(notification("pair", code));
  assert.equal((await feishu.status()).bound, true);
  await client.onBotMenu(taskMenu("no-workspaces"));
  assert.match(elements(taskForms.at(-1).card)[0].text.content, /请先发送「设置工作区/);
  await client.onMessage(notification("outsider", "其他人的消息", { owner: "ou_outsider" }));
  await client.onMessage(notification("bot", "机器人消息", { senderType: "app" }));
  await client.onMessage(notification("otherChat", "未知私聊", { chat: "oc_outsider" }));
  assert.equal((await feishu.status()).pending, 0);

  const approvalFlow = createWorkflow("", "code");
  approvalFlow.name = "飞书接入验收";
  approvalFlow.fields.push({ name: "events", type: "list", default: [], reducer: "replace" }, { name: "approved", type: "boolean", default: false, reducer: "replace" });
  approvalFlow.nodes[0].code = 'return {"output": state["events"][0]["detail"] if state["events"] else state["input"]}';
  approvalFlow.nodes.push({ id: "review", name: "确认回复", type: "approval", question: "是否回复飞书？", options: ["回复", "停止"], outputField: "approved" });
  approvalFlow.edges = [{ id: "1", source: "__start__", target: "process" }, { id: "2", source: "process", target: "review" }, { id: "3", source: "review", target: "__end__" }];
  await desk.saveWorkflow({ workflow: approvalFlow, publish: true });
  const cfg = await desk.configuration();
  const feishuTask = "飞书消息验收";
  await desk.saveTask({ revision: cfg.revision, name: feishuTask, agent: Object.keys(cfg.rules.agents)[0], workflowId: approvalFlow.id,
    cwd: home, prompt: "回显收到的消息", schedule: "event", eventSource: feishuSource, eventTypes: feishuEvent });
  await until(() => desk.snapshot(), value => value.state?.lines.some(line => line.name === feishuTask), "飞书规则加载");
  const message = notification("text", "消息接入验收通过");
  await client.onMessage(message);
  await client.onMessage(message);
  const needsApproval = await until(() => desk.snapshot(), value => value.state?.cards.some(card => card.title === "是否回复飞书？"), "飞书任务等待确认");
  const nativeApproval = needsApproval.state.cards.find(card => card.title === "是否回复飞书？");
  const sentApproval = await until(async () => approvals[0], Boolean, "飞书收到审核卡片");
  await feishu.operations;
  assert.deepEqual(replies, []);
  assert.equal((await feishu.status()).pending, 1);
  const buttons = sent => sent.card.body.elements.find(item => item.tag === "form").elements.filter(item => item.tag === "button");
  assert.deepEqual(buttons(sentApproval).map(item => item.text.content), ["回复", "停止"]);
  assert(buttons(sentApproval).every(button => button.form_action_type === "submit"));
  assert.equal(sentApproval.card.body.elements[2].elements[0].required, false);
  assert.equal(sentApproval.card.body.elements.find(element => element.tag === "markdown").content, "消息接入验收通过");
  const tap = (sent, choice, overrides = {}) => ({
    event: {
      operator: { open_id: overrides.owner || "ou_example" },
      context: { open_chat_id: overrides.chat || "oc_example", open_message_id: overrides.messageId || sent.messageId },
      action: { tag: "button", value: { ...buttons(sent)[0].behaviors[0].value, choice },
        ...(overrides.comment !== undefined && { form_value: { comment: overrides.comment } }) },
    },
  });
  assert.equal((await client.onCardAction(tap(sentApproval, 0, { owner: "ou_outsider" }))).toast.type, "error");
  assert.equal((await client.onCardAction(tap(sentApproval, 0, { chat: "oc_outsider" }))).toast.type, "error");
  assert.equal((await client.onCardAction(tap(sentApproval, 0, { messageId: "om_original_message" }))).toast.type, "info");
  assert.equal((await client.onCardAction(tap(sentApproval, 9))).toast.type, "error");
  assert.equal((await client.onCardAction(tap(sentApproval, 0, { comment: "字".repeat(1001) }))).toast.type, "error");
  assert((await desk.request("/v1/state")).cards.some(card => card.id === nativeApproval.id));
  const legacyApproval = { ...feishu.settings.approvals[nativeApproval.id] };
  delete legacyApproval.formVersion;
  await feishu.queue(() => feishu.save({ ...feishu.settings, approvals: { ...feishu.settings.approvals, [nativeApproval.id]: legacyApproval } }));
  feishu.close();
  feishu = new FeishuConnection(feishuOptions);
  await feishu.startSaved();
  assert.equal((await feishu.status()).bound, true);
  await until(async () => updates.find(item => item.messageId === sentApproval.messageId && item.card.header.title.content === "工作流待审核"), Boolean, "旧版待审核卡片原位更新为意见表单");
  const approve = tap(sentApproval, 0, { comment: "  同意，保留原始格式。\n不要加标题。  " });
  const taps = await Promise.all([client.onCardAction(approve), client.onCardAction(approve)]);
  assert.deepEqual(taps.map(item => item.toast.type).sort(), ["info", "success"]);
  assert.equal(approvals.length, 1, "the approval should not be sent again after a restart");
  await until(async () => replies, value => value.length > 0, "从工作流结果回复飞书");
  const settled = await until(async () => updates.find(item => item.messageId === sentApproval.messageId && item.card.header.title.content === "审核已处理"), Boolean, "飞书同步审核状态");
  assert.equal(settled.card.header.title.content, "审核已处理");
  assert.equal(settled.card.body.elements[1].text.content, "已选择「回复」。\n审核意见：同意，保留原始格式。\n不要加标题。");
  assert(!settled.card.body.elements.some(item => item.tag === "form"));
  const reviewRecord = await desk.platform.runRecord(nativeApproval.about.split(":")[1]);
  assert.equal(reviewRecord.state.approved, true);
  assert.equal(reviewRecord.state.approval_comments.review, "同意，保留原始格式。\n不要加标题。");
  await feishu.operations;
  await client.onMessage(message);
  assert.deepEqual(replies, [{ id: "om_text", text: "消息接入验收通过", messageId: "om_bot_om_text" }]);
  assert.equal(results.length, 0, "Feishu-origin runs use their original reply only");
  assert.equal((await feishu.status()).pending, 0);
  console.log("PASS mocked Feishu transport → encrypted binding and scoped source → real Autoloop and LangGraph → approval and restart → one reply to the original message");

  const desktopRun = await desk.runWorkflow({ id: approvalFlow.id, cwd: home, input: "桌面手动启动的审核" });
  const localApproval = await until(async () => approvals[1], Boolean, "桌面启动的工作流向飞书发出审核");
  assert.equal(localApproval.card.body.elements.find(element => element.tag === "markdown").content, "桌面手动启动的审核");
  const localLive = await until(async () => cardForRun(desktopRun.run), Boolean, "桌面任务审核期间同步实时进度");
  assert(elements(localLive.card).some(element => element.alt?.content === "工作流进度图"));
  assert.notEqual(localLive.card.header?.title.content, "已完成");
  const localId = buttons(localApproval)[0].behaviors[0].value.approvalId;
  assert.equal((await desk.answer({ id: localId, choice: 1, text: "不通过，先核对来源。" })).changed, true);
  assert.equal((await client.onCardAction(tap(localApproval, 0))).toast.type, "info");
  const localSettled = await until(async () => updates.find(item => item.messageId === localApproval.messageId), Boolean, "桌面审核同步到飞书");
  assert.equal(localSettled.card.body.elements[1].text.content, "已选择「停止」。\n审核意见：不通过，先核对来源。");
  const localResult = await until(async () => cardForRun(desktopRun.run, "已完成"), Boolean, "桌面工作流结果更新原卡");
  assert.equal(localResult.messageId, localLive.messageId);
  assert.match(elements(localResult.card)[0].text.content, new RegExp(`运行编号 · #${desktopRun.run}$`));
  assert.equal(elements(localResult.card).find(element => element.tag === "markdown").content, "桌面手动启动的审核");
  await feishu.operations;
  feishu.close();
  feishu = new FeishuConnection(feishuOptions);
  await feishu.startSaved();
  await feishu.queue(() => feishu.poll());
  assert.equal(results.length, 1, "the same desktop workflow result survives reconnect without duplicating");
  const notices = () => replies.filter(item => item.id === localResult.messageId && item.card);
  await until(async () => notices().length, count => count > 0, "桌面任务完成通知引用进度卡");
  assert.equal(notices().length, 1);
  assert.match(notices()[0].card.header.title.content, /已完成$/);
  console.log("PASS native approval card → Feishu tap → checkpoint resume; desktop decisions close the same Feishu card");

  const cardFlow = createWorkflow("", "code");
  cardFlow.name = "卡片工作区验证";
  cardFlow.fields.push({ name: "events", type: "list", default: [], reducer: "replace" }, { name: "images", type: "list", default: [], reducer: "replace" });
  const waitForMarker = marker => `import time
for attempt in range(250):
    if Path("${marker}").exists():
        break
    time.sleep(0.2)
else:
    raise RuntimeError("验收等待超时")`;
  cardFlow.nodes[0].code = `from pathlib import Path
if state["input"].startswith("从飞书完成卡补充要求"):
${waitForMarker("continue-progress-ready").split("\n").map(line => "    " + line).join("\n")}
return {"output": Path.cwd().name + "｜" + state["events"][0]["detail"], "images": ["picture.png"]}`;
  const routerFixture = path.join(home, "router.mjs");
  await desk.platform.update(null, settings => {
    Object.assign(settings.agents.find(agent => agent.id === "dsh"), {
      enabled: true, callable: true, model: "", launch: { executable: process.execPath, args: [routerFixture] },
    });
    Object.assign(settings.router, { mode: "agent", agentId: "dsh" });
  });
  const workPath = path.join(home, "选中的 工作区");
  await mkdir(workPath);
  await writeFile(path.join(workPath, "picture.png"), fixtureImage);
  cardFlow.cwd = workPath;
  await desk.saveWorkflow({ workflow: cardFlow, publish: true });
  await feishu.updateWorkspace({ name: "其他工作区", cwd: home });
  const { workspaces } = await feishu.updateWorkspace({ name: "选中的工作区", cwd: workPath });
  const chosen = workspaces.find(workspace => workspace.cwd === workPath);
  const newPath = path.join(home, "新工作区 目录");
  await mkdir(newPath);
  await writeFile(routerFixture, `
const inputArg = process.argv.at(-1);
const prompt = inputArg === "-"
  ? await new Promise(resolve => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => { input += chunk; });
    process.stdin.on("end", () => resolve(input));
  })
  : inputArg;
const toolResults = prompt.split("\\n").find(line => line.startsWith("已返回的工具结果："));
if (toolResults) {
  const results = JSON.parse(toolResults.slice("已返回的工具结果：".length));
  const text = results.length ? results[0].text || results[0].error : '{"autoloop_tool":"task_progress"}';
  console.log(JSON.stringify({ type: "final", reason: { kind: "completed" }, text }));
  process.exit(0);
}
const message = JSON.parse(prompt.split("\\n").at(-1).slice("本条消息：".length));
const history = JSON.parse(prompt.split("\\n").find(line => line.startsWith("最近对话：")).slice("最近对话：".length));
const original = history.find(turn => turn.role === "user" && turn.text?.includes("执行手机任务验收"));
const task = { type: "task", text: "未经用户授权的改写", workflow_id: ${JSON.stringify(cardFlow.id)}, workspace_id: ${JSON.stringify(chosen.id)} };
const reply = { type: "reply", text: message === "你好" ? "你好，我是调度 Agent。" : "请选择工作区。" };
const setting = { type: "workspace", workspace_name: "笔记", workspace_path: ${JSON.stringify(newPath)} };
const choice = message.startsWith("设置") ? setting
  : message.endsWith("选中的工作区") && original ? { ...task, source_message: original.number }
  : message.includes("请求原文已丢失") ? { ...task, source_message: 99 }
  : message.includes("直接派发原文") ? task : reply;
console.log(JSON.stringify({ type: "final", reason: { kind: "completed" }, text: JSON.stringify(choice) }));
`);
  await feishu.setPrivateAccess({ appId, enabled: true });
  const privateApp = "cli_privatefixture";
  assert.equal((await feishu.connect({ appId: privateApp, appSecret })).privateAccess, false);
  await assert.rejects(() => feishu.setPrivateAccess({ appId, enabled: true }), /已变化/);
  const beforePrivateAccess = Date.now() - 1000;
  assert.equal((await feishu.connect({ appId: privateApp, personalApp: true })).privateAccess, true);
  await assert.rejects(() => feishu.pair(), /仅本人模式/);
  // Completion notices reply to existing bot cards, not to these incoming messages.
  const directCards = () => replies.filter(item => item.card &&
    item.id !== localResult.messageId && !replies.some(parent => parent.messageId === item.id));
  await client.onMessage(notification("stale", "发任务", { timestamp: beforePrivateAccess }));
  await client.onMessage(notification("group", "发任务", { chatType: "group" }));
  await client.onMessage(notification("botText", "发任务", { senderType: "app" }));
  assert.equal((await feishu.status()).bound, false);
  assert.equal((await feishu.status()).pending, 0);
  assert.equal(directCards().length, 0);
  await client.onMessage(notification("greeting", "你好"));
  await until(async () => replies.find(item => item.id === "om_greeting"), Boolean, "飞书聊天回复");
  assert.equal((await feishu.status()).bound, true);
  assert.equal(replies.find(item => item.id === "om_greeting").text, "你好，我是调度 Agent。");
  assert.equal(directCards().length, 0);
  await client.onMessage(notification("otherOwner", "发任务", { owner: "ou_outsider" }));
  await client.onMessage(notification("otherDirectChat", "发任务", { chat: "oc_outsider" }));
  await client.onMessage(notification("configureWithoutPath", "设置工作区"));
  await until(async () => replies.some(item => item.id === "om_configureWithoutPath"), Boolean, "拒绝模型自行指定目录");
  assert.equal((await desk.feishuWorkspaces()).length, 2);
  await client.onMessage(notification("configure", `设置工作区笔记 "${newPath}"`));
  await until(async () => replies.some(item => item.id === "om_configure" && item.text.includes("已设置")), Boolean, "从聊天设置工作区");
  assert.equal((await desk.feishuWorkspaces()).find(item => item.name === "笔记").cwd, newPath);

  const originalTask = '  执行手机任务验收 🚀\r\n  保留「原话」和 "引号"。\n  ';
  await client.onMessage(notification("task", originalTask));
  await until(async () => replies.some(item => item.id === "om_task" && item.text === "请选择工作区。"), Boolean, "询问工作区");
  const selectedWorkspace = "工作区权限：完全权限\n选中的工作区";
  const selection = notification("selection", selectedWorkspace);
  await client.onMessage(selection);
  await client.onMessage(selection);
  const finishedCard = await until(async () => {
    const delivery = replies.find(item => item.id === "om_selection" && item.card);
    const latest = delivery && currentCard(delivery);
    return latest?.card.header?.title.content === "已完成" && latest;
  }, Boolean, "同一张飞书任务卡片更新结果");
  const sent = directCards();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "om_selection");
  const initialCard = sent[0].card;
  assert.equal(finishedCard.messageId, sent[0].messageId);
  assert.match(finishedCard.card.elements[0].text.content, /执行手机任务验收.*选中的工作区.*卡片工作区验证/s);
  assert(!JSON.stringify(finishedCard.card).includes(workPath), "private paths must not be sent to Feishu");
  assert.equal(finishedCard.card.elements.find(element => element.tag === "markdown").content.trim(), (`选中的 工作区｜${originalTask}`).trim());
  assert.equal(finishedCard.card.elements.find(element => element.alt?.content === "结果图片 1").img_key, "img_uploaded");
  assert.equal(finishedCard.card.elements.find(element => element.alt?.content === "工作流进度图").img_key, "img_workflow_graph");
  const directRun = (await desk.snapshot()).state.runs.find(run => run.rule === chosen.ruleName);
  assert.equal(directRun.events[0].summary, selectedWorkspace);
  const firstRouted = await until(() => desk.platform.snapshot(), state => state.runs.some(run => run.autoloopRun === directRun.id && run.state === "done"), "查工作流原始输入");
  const firstRecord = await desk.platform.runRecord(firstRouted.runs.find(run => run.autoloopRun === directRun.id).id);
  const taskNumber = `任务编号 · #${firstRecord.taskId}`;
  if (initialCard.header) {
    assert(["已派发", "执行中", "已完成"].includes(initialCard.header.title.content));
  } else {
    assert.deepEqual(initialCard.elements.slice(0, 2).map(element => element.tag), ["div", "img"]);
    assert.equal(initialCard.elements[0].text.content, taskNumber);
    assert.equal(initialCard.elements[1].img_key, "img_workflow_graph");
  }
  assert(finishedCard.card.elements[0].text.content.split("\n").includes(taskNumber));
  assert.equal(firstRecord.input, originalTask);
  assert.equal(firstRecord.state.events[0].detail, originalTask);
  assert.equal(firstRecord.state.events[0].userRequest, selectedWorkspace);
  assert.equal(firstRecord.workspaceAccess, "full");
  await until(() => feishu.status(), status => status.pending === 0, "飞书结果已保存");
  assert(!replies.some(item => ["om_otherOwner", "om_otherDirectChat"].includes(item.id)));

  await client.onMessage(notification("missingOriginal", "请求原文已丢失"));
  await until(async () => replies.find(item => item.id === "om_missingOriginal"), Boolean, "引用无效时要求补原文");
  assert.match(replies.find(item => item.id === "om_missingOriginal").text, /再发一次/);
  await client.onMessage(notification("tooLong", "直接派发原文" + '"'.repeat(2500)));
  await until(async () => replies.find(item => item.id === "om_tooLong"), Boolean, "编码后超长的任务保持原文并告知用户");
  assert.match(replies.find(item => item.id === "om_tooLong").text, /超出派发长度上限/);
  assert.equal(directCards().length, 1, "unavailable and oversized originals must not be dispatched");

  async function confirmPermission(id, access) {
    const permission = await until(async () => replies.find(item =>
      item.id === id && item.card?.header?.title.content === "选择工作区权限"), Boolean, "派发前收到权限选择卡");
    const value = permission.card.body.elements.find(element => element.behaviors?.[0].value.access === access).behaviors[0].value;
    const event = { app_id: privateApp, operator: { open_id: "ou_example" }, context: { open_chat_id: "oc_example", open_message_id: permission.messageId },
      action: { tag: "button", value } };
    const answers = await Promise.all([client.onCardAction(event), client.onCardAction(event)]);
    assert.deepEqual(answers.map(answer => answer.toast.type).sort(), ["info", "success"]);
    return permission;
  }

  const exact = '  直接派发原文 🧪\r\n最后一行。  ';
  await client.onMessage(notification("exact", exact, { type: "post", content: {
    zh_cn: { content: [[{ tag: "text", text: exact }, { tag: "img", image_key: "img_exact" }]] },
  } }));
  const exactPermission = await confirmPermission("om_exact", "full");
  const exactSent = await until(async () => replies.find(item => item.id === "om_exact" && item.card &&
    item.messageId !== exactPermission.messageId), Boolean, "带图任务的原话派发");
  await until(async () => updates.find(item => item.messageId === exactSent.messageId && item.card.header?.title.content === "已完成"), Boolean, "带图任务完成");
  const exactFlow = await until(() => desk.platform.snapshot(), state => state.runs.some(run => run.state === "done" && run.events?.some(event => event.message === exact.trim())), "查带图任务");
  const exactRecord = await desk.platform.runRecord(exactFlow.runs.find(run => run.events?.some(event => event.message === exact.trim())).id);
  assert.equal(exactRecord.input, exact);
  assert.equal(exactRecord.state.events[0].detail, exact);
  assert.equal(exactRecord.state.events[0].imageNotes, "图片中有一个红色正方形");
  assert.equal(exactRecord.workspaceAccess, "full");
  recognized.length = 0;
  console.log("PASS original text survives router rewrites, workspace clarification, image context and oversized input");

  await client.onMessage(notification("queryProgress", "做到哪了"));
  const progress = await until(async () => replies.find(item => item.id === "om_queryProgress"), Boolean, "飞书用运行记录回复进度");
  assert.match(progress.card.body.elements[0].text.content, /没有运行中/);
  assert(!feishu.settings.deliveries.some(item => item.id === "om_queryProgress"));

  const toolFlow = createWorkflow("dsh");
  toolFlow.name = "节点工具验收";
  toolFlow.nodes[0].name = "验证进度查询";
  toolFlow.nodes[0].tools = ["task_progress"];
  closeTools = await startToolService(desk, {});
  await desk.saveWorkflow({ workflow: toolFlow, publish: true });
  await desk.runWorkflow({ id: toolFlow.id, cwd: workPath });
  const toolRun = await until(() => desk.platform.snapshot(), state => state.runs.find(run => run.workflowId === toolFlow.id && run.state === "done"), "由 Agent 节点实际调用工具");
  assert.match(toolRun.runs.find(run => run.workflowId === toolFlow.id).summary, /执行中 · 验证进度查询/);
  console.log("PASS Feishu queries real progress without dispatching and a LangGraph Agent node invokes its assigned tool");

  const image = { type: "image", content: { image_key: "img_fixture" } };
  await client.onMessage(notification("foreignImage", "", { ...image, owner: "ou_outsider" }));
  await client.onMessage(notification("foreignCapture", "截主屏", { chat: "oc_outsider" }));
  await client.onMessage(notification("photo", "", image));
  await until(async () => replies.find(item => item.id === "om_photo"), Boolean, "飞书图片送去识别并回复");
  assert.deepEqual(recognized, [{ text: "", images: [{ id: "om_photo", key: "img_fixture" }] }]);
  assert.equal(replies.find(item => item.id === "om_photo").text, "图片中有一个红色正方形");
  await client.onMessage(notification("captureWindow", "截一下 VS Code 窗口"));
  await until(async () => replies.find(item => item.id === "om_captureWindow"), Boolean, "多个窗口要求选择");
  assert.match(replies.find(item => item.id === "om_captureWindow").text, /1\. VS Code 1\n2\. VS Code 2/);
  assert.deepEqual(screenshots, []);
  await client.onMessage(notification("chooseWindow", "截窗口 2"));
  await until(async () => replies.find(item => item.id === "om_chooseWindow"), Boolean, "飞书回复选择的窗口图片");
  await client.onMessage(notification("captureApp", "截下autoloop应用"));
  await until(async () => replies.find(item => item.id === "om_captureApp"), Boolean, "飞书回复指定应用的截图");
  assert.equal(replies.find(item => item.id === "om_captureApp").key, "img_uploaded");
  await client.onMessage(notification("captureNamed", "截下微信应用"));
  await until(async () => replies.find(item => item.id === "om_captureNamed"), Boolean, "飞书回复指定的其他窗口");
  assert.equal(replies.find(item => item.id === "om_captureNamed").key, "img_uploaded");
  await client.onMessage(notification("missingApp", "截下不存在应用"));
  await until(async () => replies.find(item => item.id === "om_missingApp"), Boolean, "指定窗口找不到时提示");
  assert.match(replies.find(item => item.id === "om_missingApp").text, /找不到窗口/);
  assert.deepEqual(screenshots, ["window:2:0", "page", "window:app:0"]);
  await client.onMessage(notification("captureScreen", "帮我截图桌面"));
  await until(async () => replies.find(item => item.id === "om_captureScreen"), Boolean, "飞书回复主屏图片");
  assert.deepEqual(screenshots, ["window:2:0", "page", "window:app:0", "primary"]);
  assert.equal(replies.find(item => item.id === "om_chooseWindow").key, "img_uploaded");
  assert.equal(replies.find(item => item.id === "om_captureScreen").key, "img_uploaded");

  const taskStartedOnDesktop = await desk.runWorkflow({ id: approvalFlow.id, cwd: home, input: "由当前飞书应用收到的桌面任务" });
  const firstApproval = await until(() => desk.snapshot(), snapshot => snapshot.state?.cards.find(card => card.text === "由当前飞书应用收到的桌面任务"), "桌面任务进入审核");
  await desk.answer({ id: firstApproval.state.cards.find(card => card.text === "由当前飞书应用收到的桌面任务").id, choice: 0 });
  const desktopCard = await until(async () => cardForRun(taskStartedOnDesktop.run, "已完成"), Boolean, "当前飞书应用收到桌面任务卡");
  const continuation = "手机接着补充桌面任务";
  await client.onMessage(notification("continueDesktop", continuation, { parent: desktopCard.messageId }));
  assert.match(replies.find(item => item.id === "om_continueDesktop").text, new RegExp(`#${taskStartedOnDesktop.run}`));
  const followupDesk = new DeskService({ home, root: core, node: process.execPath });
  const queuedApproval = await until(async () => {
    await followupDesk.taskFollowups.tick();
    return desk.snapshot();
  }, snapshot => snapshot.platform.runs.some(run => run.taskId === taskStartedOnDesktop.run && run.originAutoloopRun !== taskStartedOnDesktop.run && run.state === "waiting") &&
    snapshot.state?.cards.some(card => card.text === continuation), "飞书续接桌面任务并进入原审核流程");
  const earlierTurn = queuedApproval.platform.runs.find(run => run.taskId === taskStartedOnDesktop.run && run.state === "waiting");
  const earlierRecord = await desk.platform.runRecord(earlierTurn.id);
  assert.equal(earlierRecord.input, continuation);
  assert.equal(earlierRecord.cwd, home);
  assert.equal(earlierRecord.workflow.id, approvalFlow.id);
  const fromDesktop = { taskId: taskStartedOnDesktop.run, text: "排在手机指令之后的桌面要求", requestId: randomUUID() };
  await desk.continueTask(fromDesktop);
  await desk.continueTask(fromDesktop);
  await followupDesk.taskFollowups.tick();
  assert.equal((await desk.platform.snapshot()).runs.filter(run => run.taskId === taskStartedOnDesktop.run).length, 2);
  const sourceReplies = () => replies.filter(item => item.id === "om_continueDesktop");
  const earlierLive = await until(async () => cardForRun(earlierTurn.originAutoloopRun, null, sourceReplies()), Boolean, "续接实时卡回复到本条飞书补充要求");
  await desk.answer({ id: queuedApproval.state.cards.find(card => card.text === continuation).id, choice: 0 });
  const replyCard = await until(async () => cardForRun(earlierTurn.originAutoloopRun, "已完成", sourceReplies()), Boolean, "续接结果更新原进度卡");
  assert.equal(replyCard.messageId, earlierLive.messageId);
  assert.match(elements(replyCard.card)[0].text.content, new RegExp(`任务编号 · #${taskStartedOnDesktop.run}`));
  const laterApproval = await until(async () => {
    await followupDesk.taskFollowups.tick();
    return desk.snapshot();
  }, snapshot => snapshot.state?.cards.some(card => card.text === fromDesktop.text), "审核完成后按序派发原任务下一轮");
  await desk.answer({ id: laterApproval.state.cards.find(card => card.text === fromDesktop.text).id, choice: 0 });
  await until(() => desk.platform.snapshot(), value => value.runs.filter(run => run.taskId === taskStartedOnDesktop.run && run.state === "done").length === 3, "同一正式任务完成三个独立运行");

  await desk.continueTask({ taskId: firstRecord.taskId, text: "电脑接着补充飞书任务", requestId: randomUUID() });
  const continued = await until(async () => {
    await followupDesk.taskFollowups.tick();
    return desk.platform.snapshot();
  }, snapshot => snapshot.runs.some(run => run.taskId === firstRecord.taskId && run.originAutoloopRun !== firstRecord.originAutoloopRun && run.state === "done"),
  "电脑续接飞书任务");
  const continuedFlow = continued.runs.find(run => run.taskId === firstRecord.taskId && run.originAutoloopRun !== firstRecord.originAutoloopRun);
  const continuedRecord = await desk.platform.runRecord(continuedFlow.id);
  assert.equal(continuedRecord.workspaceId, firstRecord.workspaceId);
  assert.equal(continuedRecord.taskContext, firstRecord.taskContext);
  assert.equal(continuedRecord.workspaceAccess, "full");
  assert.equal(continuedRecord.workflow.id, cardFlow.id);
  assert.equal(continuedRecord.summary, "选中的 工作区｜电脑接着补充飞书任务");
  await until(async () => cardForRun(continuedFlow.originAutoloopRun, "已完成"),
    Boolean, "电脑续接后的结果发到飞书");

  await client.onMessage(notification("fresh", "新开一个工作流 直接派发原文", { parent: sent[0].messageId }));
  await confirmPermission("om_fresh", "edit");
  const fresh = await until(() => desk.platform.snapshot(), snapshot => snapshot.runs.some(run =>
    run.workflowId === cardFlow.id && run.taskId !== firstRecord.taskId && run.state === "done" && run.workspaceId === firstRecord.workspaceId &&
    run.summary.includes("新开一个工作流")), "同工作区显式新建任务");
  const freshFlow = fresh.runs.find(run => run.summary.includes("新开一个工作流"));
  const freshRecord = await desk.platform.runRecord(freshFlow.id);
  assert.notEqual(freshRecord.taskContext, firstRecord.taskContext);
  assert.equal(freshRecord.taskId, freshRecord.originAutoloopRun);
  assert.equal(freshRecord.workspaceAccess, "edit");
  await client.onMessage(notification("ambiguous", "继续 再核对一遍"));
  assert.match(replies.find(item => item.id === "om_ambiguous").text, /请选择要继续的任务/);
  await until(() => feishu.status(), status => status.pending === 0, "等待新任务结果卡完成同步");
  console.log("PASS cross-entry continuation keeps task, workflow and workspace identity; approval gates sequential rounds; explicit new task stays independent");

  function continueFromCard(delivery, instruction, access, overrides = {}) {
    const { card, messageId } = delivery;
    const form = (card.elements || card.body.elements).find(element => element.name === "task_followup_form");
    const button = form.elements.find(element => element.tag === "button");
    const select = form.elements.find(element => element.name === "workspace_access");
    assert.equal(form.elements.find(element => element.name === "instruction").required, true);
    assert.deepEqual(select.options.map(option => option.value), ["inherit", "edit", "full"]);
    assert.equal(button.form_action_type || button.action_type, card.schema ? "submit" : "form_submit");
    return {
      app_id: feishu.settings.appId, event_id: randomUUID(), operator: { open_id: "ou_example" },
      context: { open_chat_id: "oc_example", open_message_id: messageId },
      action: { name: button.name, tag: button.tag, value: button.value || button.behaviors[0].value,
        form_value: { instruction, workspace_access: access } },
      ...overrides,
    };
  }
  async function cardFollowupResult(text, access, after) {
    const snapshot = await until(async () => {
      await followupDesk.taskFollowups.tick();
      return desk.platform.snapshot();
    }, value => value.runs.some(run => run.taskId === firstRecord.taskId && run.originAutoloopRun > after &&
      run.state === "done" && run.summary.endsWith(text)), "结果卡续接原任务");
    const run = snapshot.runs.find(run => run.taskId === firstRecord.taskId && run.summary.endsWith(text));
    const record = await desk.platform.runRecord(run.id);
    assert.equal(record.input, text);
    assert.equal(record.workspaceId, firstRecord.workspaceId);
    assert.equal(record.taskContext, firstRecord.taskContext);
    assert.equal(record.workflow.id, cardFlow.id);
    assert.equal(record.workspaceAccess, access);
    const delivery = await until(async () => cardForRun(run.originAutoloopRun, "已完成"), Boolean, "下一张可继续提交的结果卡");
    return { run, delivery };
  }
  const cardInstruction = "从飞书完成卡补充要求\n核对原话 🚀";
  const firstSubmit = continueFromCard(finishedCard, cardInstruction, "edit");
  assert.equal((await client.onCardAction({ ...firstSubmit, operator: { open_id: "ou_outsider" } })).toast.type, "error");
  assert.equal((await client.onCardAction({ ...firstSubmit, app_id: "cli_other_application" })).toast.type, "error");
  assert.equal((await client.onCardAction(continueFromCard(finishedCard, " ", "edit"))).toast.type, "error");
  assert.equal((await client.onCardAction(continueFromCard(finishedCard, cardInstruction, "invalid"))).toast.type, "error");
  const submissions = await Promise.all([client.onCardAction(firstSubmit), client.onCardAction({ ...firstSubmit, event_id: randomUUID() })]);
  assert.deepEqual(submissions.map(item => item.toast.type).sort(), ["info", "success"]);
  const cardLiveRun = await until(async () => {
    await followupDesk.taskFollowups.tick();
    return (await desk.platform.snapshot()).runs.find(run => run.taskId === firstRecord.taskId &&
      run.originAutoloopRun > continuedFlow.originAutoloopRun && run.state === "running");
  }, Boolean, "结果卡续接正在执行");
  const cardLive = await until(async () => cardForRun(cardLiveRun.originAutoloopRun), Boolean, "结果卡续接显示实时流程");
  assert(elements(cardLive.card).some(element => element.alt?.content === "工作流进度图"));
  await writeFile(path.join(workPath, "continue-progress-ready"), "");
  const cardTurn = await cardFollowupResult(cardInstruction, "edit", continuedFlow.originAutoloopRun);
  assert.equal(cardTurn.delivery.messageId, cardLive.messageId);
  assert.notEqual(cardLive.messageId, sent[0].messageId);
  const nextInstruction = "新结果卡继续，沿用上轮权限";
  const nextSubmit = continueFromCard(cardTurn.delivery, nextInstruction, "inherit");
  const { app_id: nextApp, event_id: nextEvent, ...nextAction } = nextSubmit;
  assert.equal((await client.onCardAction({ header: { app_id: nextApp, event_id: nextEvent }, event: nextAction })).toast.type, "success");
  const nextTurn = await cardFollowupResult(nextInstruction, "edit", cardTurn.run.originAutoloopRun);
  assert.equal((await desk.platform.snapshot()).runs.filter(run => run.taskId === firstRecord.taskId).length, 4);
  assert(elements(nextTurn.delivery.card).some(element => element.name === "task_followup_form"));
  console.log("PASS Feishu completion forms use the original task, workspace and workflow; permission changes, inheritance and duplicate callbacks are handled");

  await client.onMessage(notification("newTaskForm", "发任务"));
  const formDelivery = await until(async () => replies.find(item => item.id === "om_newTaskForm" && item.card), Boolean, "当前私聊收到新任务表单");
  const formFields = delivery => elements(delivery.card).find(element => element.name === "task_form").elements;
  const formElements = formFields(formDelivery);
  assert.deepEqual(formElements.find(item => item.name === "workspace_access").options.map(item => item.value), ["edit", "full"]);
  assert(formElements.find(item => item.name === "workflow").options.some(option => option.value === cardFlow.id));
  assert(formElements.find(item => item.name === "workspace").options.some(option => option.value === "workflow_default"));
  const formText = "表单用默认工作区";
  const submitForm = (delivery, { task, workflow, workspace, access }) => ({
    app_id: feishu.settings.appId, operator: { open_id: "ou_example" },
    context: { open_chat_id: "oc_example", open_message_id: delivery.messageId },
    action: { tag: "button", value: formFields(delivery).find(item => item.name === "submit_task").behaviors[0].value,
      form_value: { task, workflow, workspace, workspace_access: access } },
  });
  assert.equal((await client.onCardAction(submitForm(formDelivery,
    { task: formText, workflow: cardFlow.id, workspace: "workflow_default", access: "edit" }))).toast.type, "success");
  const formResult = await until(async () => results.map(currentCard).find(item =>
    item.card.header?.title.content === "已完成" &&
      elements(item.card).some(element => element.tag === "markdown" && element.content.endsWith(formText))),
  Boolean, "发布卡沿用所选工作流的默认工作区");
  assert.match(elements(formResult.card)[0].text.content, /工作区 · 选中的工作区/);

  const menuFlow = createWorkflow("", "code");
  menuFlow.name = "飞书菜单派发";
  menuFlow.nodes[0].code = 'from pathlib import Path\nreturn {"output": Path.cwd().name + "｜" + state["input"]}';
  await desk.saveWorkflow({ workflow: menuFlow, publish: true });
  const other = workspaces.find(workspace => workspace.cwd === home);
  const formsBeforeMenu = taskForms.length;
  await client.onBotMenu(taskMenu("foreign-user", "ou_outsider"));
  await client.onBotMenu(taskMenu("foreign-app", "ou_example", "cli_other"));
  assert.equal(taskForms.length, formsBeforeMenu);
  for (const [index, workspace, access] of [[1, chosen, "full"], [2, other, "edit"], [3, other, "edit"]]) {
    if (index === 3) {
      menuFlow.cwd = workPath;
      await desk.saveWorkflow({ workflow: menuFlow, publish: true });
    }
    const menu = taskMenu(`create-task-${index}`);
    const menuCallback = index === 2 ? { ...menu.header, ...menu.event } : menu;
    await client.onBotMenu(menuCallback);
    await client.onBotMenu(menuCallback);
    assert.equal(taskForms.length, formsBeforeMenu + index);
    const delivery = taskForms.at(-1);
    const fields = formFields(delivery);
    assert(fields.find(item => item.name === "workflow").options.some(option => option.value === menuFlow.id));
    assert(fields.find(item => item.name === "workspace").options.some(option => option.value === workspace.id));
    assert(!JSON.stringify(delivery.card).includes(workPath), "private paths must not be sent to Feishu");
    const task = `菜单派发验收 ${index}`;
    const submit = (workspaceId, permission = access) =>
      submitForm(delivery, { task, workflow: menuFlow.id, workspace: workspaceId, access: permission });
    if (index === 1) {
      assert.deepEqual((await client.onCardAction(submit("workflow_default"))).toast, {
        type: "error", content: "「飞书菜单派发」没有设置默认工作区。请在第二个下拉框里选一个工作区。",
      });
      assert.match((await client.onCardAction(submit(randomUUID()))).toast.content, /所选工作区已不可用/);
      assert.equal((await client.onCardAction(submit(workspace.id, "invalid"))).toast.type, "error");
      assert.equal((await client.onCardAction({ ...submit(workspace.id), app_id: "cli_other" })).toast.type, "error");
      assert.equal((await client.onCardAction({ ...submit(workspace.id), operator: { open_id: "ou_outsider" } })).toast.type, "error");
    }
    const clicks = await Promise.all([client.onCardAction(submit(workspace.id)), client.onCardAction(submit(workspace.id))]);
    assert.deepEqual(clicks.map(click => click.toast.type).sort(), ["info", "success"]);
    const expected = `${path.basename(workspace.cwd)}｜${task}`;
    const actual = await until(async () => (await desk.platform.snapshot({ all: true })).runs.find(run =>
      run.workflowId === menuFlow.id && run.state === "done" && run.summary?.split("\n", 1)[0] === expected), Boolean, task);
    assert.equal((await desk.platform.runRecord(actual.id)).workspaceAccess, access);
  }
  assert.equal((await desk.platform.snapshot({ all: true })).runs.filter(run => run.workflowId === menuFlow.id).length, 3);
  console.log("PASS Feishu task menu shares the form with the chat command; explicit workspaces and permissions reach the native runtime, with duplicate events and submissions handled");

  feishu.close();
  feishu = new FeishuConnection(feishuOptions);
  await feishu.startSaved();
  assert.equal((await feishu.status()).privateAccess, true);
  assert.equal((await feishu.status()).bound, true);
  assert.equal((await client.onCardAction(firstSubmit)).toast.type, "info");
  await client.onBotMenu(taskMenu("create-task-1"));
  assert.equal(taskForms.length, formsBeforeMenu + 3, "a replayed menu event stays deduplicated after reconnecting");
  console.log("PASS private Feishu chat → workspace clarification and setup → worker and LangGraph → in-place status card update");
  console.log("PASS Feishu image recognition, selected window and primary screen replies, and result card images");

  const failedFlow = structuredClone(cardFlow);
  failedFlow.nodes[0].code = `from pathlib import Path
count = Path("retry-prepared.txt")
count.write_text((count.read_text() if count.exists() else "") + "x")
return {"output": "准备完成"}`;
  failedFlow.nodes.push({ id: "finish_retry", name: "等待依赖", type: "python", code: `from pathlib import Path
if not Path("retry-ready.txt").exists():
    raise RuntimeError("重试测试缺少依赖 " + str(Path.cwd()))
${waitForMarker("retry-progress-ready")}
return {"output": state["output"] + "，飞书重试成功"}` });
  failedFlow.edges.find(edge => edge.target === "__end__").target = "finish_retry";
  failedFlow.edges.push({ id: "finish-retry-end", source: "finish_retry", target: "__end__" });
  await desk.saveWorkflow({ workflow: failedFlow, publish: true });
  await client.onMessage(notification("manualRetry", "工作区权限：工作区可写\n新开一个工作流 直接派发原文并测试失败重试"));
  const failureCard = await until(async () => [...updates, ...replies].find(item =>
    item.card?.header?.title.content === "失败" && item.card.elements?.some(element => element.tag === "action" &&
      element.actions.some(button => button.value?.action === "retry_workflow"))), Boolean, "收到包含失败节点的飞书重试卡");
  const failureButton = failureCard.card.elements.find(element => element.tag === "action").actions[0];
  assert.equal(failureButton.text.content, "重试失败步骤");
  const { runId: failedId } = failureButton.value;
  const failedRun = await desk.platform.runRecord(failedId);
  assert.equal(failedRun.status, "failed");
  assert.equal(failedRun.nodes.finish_retry.status, "failed");
  assert.equal((await desk.request("/v1/state")).runs.find(run => run.id === failedRun.originAutoloopRun).state, "done",
    "the workflow failure must not trigger the scheduler's automatic retry");
  assert.match(JSON.stringify(failureCard.card), /失败节点 · 等待依赖/);
  assert.match(JSON.stringify(failureCard.card), /重试测试缺少依赖/);
  assert(!JSON.stringify(failureCard.card).includes(workPath));
  await feishu.operations;
  feishu.close();
  feishu = new FeishuConnection(feishuOptions);
  await feishu.startSaved();
  const retryClick = {
    app_id: feishu.settings.appId, event_id: randomUUID(), operator: { open_id: "ou_example" },
    context: { open_chat_id: "oc_example", open_message_id: failureCard.messageId },
    action: { tag: "button", value: failureButton.value },
  };
  assert.equal((await client.onCardAction({ ...retryClick, operator: { open_id: "ou_outsider" } })).toast.type, "error");
  assert.equal((await client.onCardAction({ ...retryClick, action: { tag: "button",
    value: { ...failureButton.value, runId: firstRecord.id } } })).toast.type, "info");
  await writeFile(path.join(workPath, "retry-ready.txt"), "ready");
  const retryTaps = await Promise.all([client.onCardAction(retryClick), client.onCardAction({ ...retryClick, event_id: randomUUID() })]);
  assert.deepEqual(retryTaps.map(item => item.toast.type).sort(), ["info", "success"]);
  assert.equal((await desk.retryWorkflow({ id: failedId })).duplicate, true, "desktop and Feishu share the same retry queue");
  const retryLiveRun = await until(async () => {
    await followupDesk.taskFollowups.tick();
    return (await desk.platform.snapshot()).runs.find(run => run.taskId === failedRun.taskId && run.id !== failedId && run.state === "running");
  }, Boolean, "重试工作流进入运行中");
  const retryLive = await until(async () => cardForRun(retryLiveRun.originAutoloopRun), Boolean, "重试发送实时进度卡");
  assert(elements(retryLive.card).some(element => element.alt?.content === "工作流进度图"));
  await writeFile(path.join(workPath, "retry-progress-ready"), "");
  const retried = await until(async () => {
    await followupDesk.taskFollowups.tick();
    return (await desk.platform.snapshot()).runs.find(run => run.taskId === failedRun.taskId && run.id !== failedId && run.state === "done");
  }, Boolean, "从检查点恢复失败节点");
  const retryRecord = await desk.platform.runRecord(retried.id);
  assert.equal(retryRecord.retryOf, failedId);
  assert.equal(retryRecord.workspaceId, failedRun.workspaceId);
  assert.equal(retryRecord.workspaceAccess, failedRun.workspaceAccess);
  assert.equal(retryRecord.taskContext, failedRun.taskContext);
  assert.equal(await readFile(path.join(workPath, "retry-prepared.txt"), "utf8"), "x");
  const retriedCard = await until(async () => cardForRun(retried.originAutoloopRun, "已完成"), Boolean, "重试结果返回原私聊");
  assert.equal(retriedCard.messageId, retryLive.messageId);
  assert.notEqual(retriedCard.messageId, failureCard.messageId);
  assert.match(JSON.stringify(retriedCard.card), /准备完成，飞书重试成功/);
  console.log("PASS Feishu shows the failed node and reason, rejects another user, deduplicates manual retry and returns the recovered result");

  const stopFlow = structuredClone(cardFlow);
  stopFlow.nodes[0].name = "等待停止";
  stopFlow.nodes[0].code = 'import time\ntime.sleep(90)\nreturn {}';
  stopFlow.nodes.push({
    id: "after_stop", name: "停止后不应执行", type: "python",
    code: 'from pathlib import Path\nPath("after-stop.txt").touch()\nreturn {"output": "不应执行"}',
  });
  stopFlow.edges.find(edge => edge.target === "__end__").target = "after_stop";
  stopFlow.edges.push({ id: "after-stop-end", source: "after_stop", target: "__end__" });
  await desk.saveWorkflow({ workflow: stopFlow, publish: true });
  const stopMarker = replies.length, updateMarker = updates.length;
  await client.onMessage(notification("stopCurrent", "工作区权限：工作区可写\n新开一个任务 直接派发原文并验证停止"));
  const actionButton = card => card.elements?.find(element => element.tag === "action")
    ?.actions.find(button => button.value?.action === "stop_workflow");
  const liveCard = await until(async () => [...replies.slice(stopMarker), ...updates.slice(updateMarker)]
    .find(item => item.card && actionButton(item.card)), Boolean, "收到飞书运行卡片及停止按钮");
  const stopButton = actionButton(liveCard.card);
  assert.equal(stopButton.text.content, "停止任务");
  assert.equal(stopButton.confirm.title.content, "停止任务？");
  const target = await until(() => desk.platform.runRecord(stopButton.value.runId),
    record => record.nodes?.process?.status === "running", "停止验收节点实际开始");
  const cancel = {
    app_id: feishu.settings.appId, operator: { open_id: "ou_example" },
    context: { open_chat_id: "oc_example", open_message_id: liveCard.messageId },
    action: { tag: "button", value: stopButton.value },
  };
  const tapStop = event => client.onCardAction({ event_id: randomUUID(), ...event });
  assert.equal((await tapStop({ ...cancel, operator: { open_id: "ou_outsider" } })).toast.type, "error");
  assert.equal((await tapStop({ ...cancel, app_id: "cli_other" })).toast.type, "error");
  assert.equal((await tapStop({ ...cancel, context: { ...cancel.context, open_message_id: failureCard.messageId } })).toast.type, "info");
  for (const key of ["dispatchId", "attempt"]) {
    const wrongValue = String(Number(stopButton.value[key]) + 1);
    const mismatched = { ...cancel, action: { tag: "button", value: { ...stopButton.value, [key]: wrongValue } } };
    assert.equal((await tapStop(mismatched)).toast.type, "info", `the card must reject a mismatched ${key}`);
  }
  const stopNative = desk.stop.bind(desk);
  const requested = [];
  desk.stop = async input => {
    requested.push(input.id);
    const result = await stopNative(input);
    assert.equal((await desk.platform.runRecord(target.id)).status, "running",
      "a stop request does not mark the workflow cancelled");
    return result;
  };
  try {
    const [first, duplicate] = await Promise.all([tapStop(cancel), tapStop(cancel)]);
    assert.equal(first.toast.type, "success");
    assert.equal(duplicate.toast.type, "info");
    assert.deepEqual(requested, [target.autoloopRun]);
  } finally { desk.stop = stopNative; }
  const stoppedCard = await until(async () => updates.find(item => item.messageId === liveCard.messageId && item.card.header?.title.content === "已停止"),
    Boolean, "工作流停止后更新原飞书进度卡片");
  assert(!actionButton(stoppedCard.card));
  assert(stoppedCard.card.elements.some(element => element.alt?.content === "工作流进度图"));
  assert(stoppedCard.card.elements[0].text.content.includes(`任务编号 · #${target.taskId}`));
  const stoppedGraph = renderedGraphs.findLast(graph => graph.nodes.some(node => node.name === "等待停止"));
  assert.equal(stoppedGraph.nodes.find(node => node.name === "等待停止").status, "stopped");
  assert.equal(stoppedGraph.nodes.find(node => node.id === "after_stop").status, "pending");
  assert.equal((await desk.request("/v1/state")).runs.find(run => run.id === target.autoloopRun).state, "cancelled");
  assert.equal((await desk.getPlatform()).runs.find(run => run.id === target.id).state, "cancelled");
  assert.equal((await desk.platform.runRecord(target.id)).nodes.after_stop, undefined);
  await assert.rejects(stat(path.join(workPath, "after-stop.txt")), { code: "ENOENT" });
  assert.equal((await tapStop(cancel)).toast.type, "info");
  console.log("PASS the Feishu stop button confirms, checks the exact attempt, submits once and updates the original card after native cancellation");

  const startedLocally = await desk.runWorkflow({ id: stopFlow.id, cwd: workPath, input: "桌面运行由飞书停止" });
  const desktopProgress = await until(async () => {
    const item = cardForRun(startedLocally.run);
    return item && actionButton(item.card) && item;
  }, Boolean, "桌面启动的工作流在飞书显示停止按钮");
  const desktopStopButton = actionButton(desktopProgress.card);
  assert.equal(desktopStopButton.value.dispatchId, String(startedLocally.run));
  await until(() => desk.platform.runRecord(desktopStopButton.value.runId),
    record => record.nodes?.process?.status === "running", "桌面停止验收节点实际开始");
  const desktopStop = await tapStop({
    ...cancel, context: { ...cancel.context, open_message_id: desktopProgress.messageId },
    action: { tag: "button", value: desktopStopButton.value },
  });
  assert.equal(desktopStop.toast.type, "success");
  const desktopStopped = await until(async () => cardForRun(startedLocally.run, "已停止"), Boolean, "飞书停止桌面任务并更新原卡");
  assert.equal(desktopStopped.messageId, desktopProgress.messageId);
  assert(!actionButton(desktopStopped.card));
  assert.equal((await desk.getPlatform()).runs.find(run => run.id === desktopStopButton.value.runId).state, "cancelled");
  await assert.rejects(stat(path.join(workPath, "after-stop.txt")), { code: "ENOENT" });
  console.log("PASS a desktop-started run can be stopped from its one Feishu progress card");

  await feishu.disconnect();
  assert.equal((await feishu.status()).enabled, false);
  assert.equal((await feishu.status()).phase, "disconnected");
  await client.onMessage(notification("afterDisconnect", "不应接收"));
  assert.equal((await feishu.status()).pending, 0);

  const accessFixture = path.join(home, "node-access.mjs");
  await writeFile(accessFixture, `
const mode = process.argv.find(arg => arg.startsWith('sandbox_mode='));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: mode } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`);
  await desk.platform.update(null, settings => {
    Object.assign(settings.agents.find(agent => agent.id === "codex"), {
      enabled: true, callable: true, model: "", access: "read", launch: { executable: process.execPath, args: [accessFixture] },
    });
  });
  const permissionsFlow = createWorkflow("codex", "review");
  permissionsFlow.name = "逐节点工作区权限";
  permissionsFlow.nodes[0].workspaceAccess = "edit";
  permissionsFlow.nodes[1].workspaceAccess = "full";
  permissionsFlow.fields.push({ name: "inspection", type: "string", default: "", reducer: "replace" });
  permissionsFlow.nodes.push({ ...permissionsFlow.nodes[0], id: "inspect", name: "只读核对", outputField: "inspection", workspaceAccess: "read" });
  permissionsFlow.edges.find(edge => edge.target === "__end__").target = "inspect";
  permissionsFlow.edges.push({ id: "inspect-end", source: "inspect", target: "__end__" });
  await desk.saveWorkflow({ workflow: permissionsFlow, publish: true });
  for (const access of ["full", "edit"]) {
    const { rules, revision } = await desk.configuration();
    const name = `权限验收 ${access}`;
    await desk.saveTask({ name, revision, agent: Object.keys(rules.agents)[0], workflowId: permissionsFlow.id,
      cwd: home, prompt: "验证两个调用 Agent 节点的权限", schedule: "manual", workspaceAccess: access });
    const started = await desk.taskAction({ name, action: "run" });
    const snapshot = await until(async () => ({ runs: (await desk.platform.snapshot()).runs.filter(run =>
      run.originAutoloopRun === started.run) }), value => value.runs.some(run =>
      run.originAutoloopRun === started.run && run.state === "done"), "各节点权限传至 CLI");
    const run = snapshot.runs.find(entry => entry.originAutoloopRun === started.run);
    const record = await desk.platform.runRecord(run.id);
    assert.equal(record.state.output, 'sandbox_mode="workspace-write"');
    const expected = access === "edit" ? "workspace-write" : "danger-full-access";
    assert.equal(record.state.review, `sandbox_mode="${expected}"`);
    assert.equal(record.state.inspection, 'sandbox_mode="read-only"');
  }
  console.log("PASS per-node Agent permissions are enforced by the CLI and capped by the task setting");
} finally {
  closeTools?.();
  feishu?.close();
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once("exit", resolve));
    if (process.platform === "win32") await exec(path.join(process.env.SystemRoot || "C:/Windows", "System32/taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }).catch(() => {});
    else child.kill("SIGTERM");
    await exited;
  }
  // This directory was freshly created for this process, never the user's real home.
  assert(path.resolve(home).startsWith(path.resolve(tmpdir()) + path.sep));
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

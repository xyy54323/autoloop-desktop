import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { FeishuConnection } from "../backend/feishu.mjs";
import { matchFeishuAttachments } from "../backend/feishu-dispatch.mjs";
import { feishuDispatchPrefix } from "../shared/feishu.mjs";

const credentials = {
  client_id: "cli_registrationfixture",
  client_secret: "fixture_registration_secret",
  user_info: { open_id: "ou_scanner", tenant_brand: "feishu" },
};
const authorizationUrl = "https://open.feishu.cn/page/launcher?code=fixture";

async function setup(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "autoloop-feishu-qr-"));
  const sources = {};
  const secureStorage = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value).reverse(),
    decryptString: buffer => Buffer.from(buffer).reverse().toString(),
  };
  const desk = {
    home,
    feishuWorkspaces: async () => [],
    platform: { read: async () => ({ workflows: [] }), snapshot: async () => ({ runs: [] }) },
    request: async () => {},
    createFeishuSourceKey: async () => "fixture_source_key",
    configuration: async () => ({ rules: { sources }, revision: 1 }),
    mutate: async (_revision, update) => update({ sources }),
  };
  const registration = {};
  const transport = { attempts: [], menuSettings: [], publishAttempts: 0, privateCards: [], chatCards: [] };
  const options = {
    desk, secureStorage,
    registerApp: input => new Promise((resolve, reject) => {
      registration.input = input;
      registration.resolve = resolve;
      registration.reject = reject;
      input.onQRCodeReady({ url: authorizationUrl, expireIn: 600 });
    }),
    createTransport: async input => {
      transport.attempts.push([input.appId, input.appSecret]);
      return {
        verify: async () => { if (transport.verifyError) throw new Error(transport.verifyError); },
        configureMenus: async menus => { transport.menuSettings.push(menus); },
        publishMenus: async () => {
          transport.publishAttempts++;
          if (transport.publishError) throw new Error(transport.publishError);
        },
        sendCardToUser: async (openId, card, uuid) => {
          transport.privateCards.push({ openId, card, uuid });
          return { chat_id: "oc_scanner", message_id: "om_first_menu" };
        },
        sendCard: async (chat, card, uuid) => {
          transport.chatCards.push({ chat, card, uuid });
          return { message_id: "om_second_menu" };
        },
        start: () => input.onState("connected"),
        close: () => {},
      };
    },
  };
  const connection = new FeishuConnection(options);
  connection.pollSoon = () => {};
  t.after(async () => {
    connection.close();
    await rm(home, { recursive: true, force: true });
  });
  return { connection, registration, transport, options };
}


async function taskCardFixture(t, matchAttachments) {
  const { connection, options, transport } = await setup(t);
  connection.matchAttachments = matchAttachments;
  const workspace = { id: "e4e6d81a-8450-40d8-9ec0-94c59d6c5464", name: "工作区", cwd: options.desk.home };
  const workflow = { id: "attachment-flow", name: "处理附件", cwd: workspace.cwd };
  options.desk.feishuWorkspaces = async () => [workspace];
  options.desk.platform.read = async () => ({
    workflows: [{ id: workflow.id, enabled: true, published: workflow }],
    router: { mode: "agent", agentId: "codex" }, agents: [{ id: "codex", enabled: true, installed: true }],
  });
  await connection.loaded;
  await connection.save({
    enabled: true, owner: "ou_scanner", chat: "oc_scanner", appId: credentials.client_id,
    appSecret: connection.encrypt(credentials.client_secret), sourceKey: connection.encrypt("fixture_source_key"), deliveries: [],
  });
  await connection.startSaved();
  const forms = [];
  connection.transport.sendCard = async (_chat, card) => {
    const id = `om_task_${forms.length + 1}`;
    forms.push({ id, card });
    return { message_id: id };
  };
  const replies = [];
  connection.transport.reply = async (id, text) => { replies.push({ id, text }); return { message_id: "om_response" }; };
  const downloaded = [];
  connection.transport.downloadFile = async (id, key) => {
    downloaded.push(id);
    assert.equal(key, "file_v2_fixture");
    return Buffer.from(id);
  };
  const receive = (id, file_name, parent, owner = "ou_scanner", chat = "oc_scanner") => connection.receive({
    sender: { sender_type: "user", sender_id: { open_id: owner } },
    message: {
      chat_type: "p2p", message_type: "file", chat_id: chat, message_id: id, parent_id: parent,
      create_time: String(Date.now()), content: JSON.stringify({ file_key: "file_v2_fixture", file_name }),
    },
  }, connection.generation);
  const submit = (form, task, selected = workflow.id) => connection.cardAction({
    operator: { open_id: "ou_scanner" },
    context: { open_chat_id: "oc_scanner", open_message_id: form.id },
    action: {
      tag: "button",
      value: form.card.body.elements[0].elements.find(element => element.name === "submit_task").behaviors[0].value,
      form_value: { task, workflow: selected, workspace_access: "edit" },
    },
  }, connection.generation);
  const plan = async form => {
    const item = connection.settings.deliveries.find(item => item.id === form.id);
    assert(item?.attachmentCheckAt);
    await setTimeout(Math.max(0, item.attachmentCheckAt - Date.now()) + 5);
    await connection.planNextTaskAttachments();
    const planned = connection.settings.deliveries.find(item => item.id === form.id);
    return planned && JSON.parse(planned.dispatchDetail.slice(feishuDispatchPrefix.length));
  };
  return { connection, options, transport, forms, receive, submit, plan, replies, downloaded, workspace, workflow };
}

test("task submission matches native files without changing the selected workflow or using the newest card", async t => {
  const matches = [];
  const { connection, options, forms, receive, submit, plan, replies, downloaded, workflow } =
    await taskCardFixture(t, async ({ task, files }) => {
      matches.push({ task, files });
      return { ids: files.filter(file => task.includes(file.name)).map(file => file.id) };
    });
  await connection.sendTaskForm({ menuEventId: "attachment-card-a" });
  await connection.sendTaskForm({ menuEventId: "attachment-card-b" });
  await connection.sendTaskForm({ menuEventId: "attachment-card-a" });
  assert.equal(forms.length, 2);
  assert.equal(forms[0].card.body.elements.length, 1);
  assert.doesNotMatch(JSON.stringify(forms[0].card), /open_url|＋ → 文件|等待确认/);
  await receive("om_quote", "../报价单.xlsx");
  await receive("om_quote", "../报价单.xlsx");
  await receive("om_guide", "手册.pdf");
  await receive("om_other_user", "其他.txt", undefined, "ou_other");
  await receive("om_other_chat", "其他.txt", undefined, "ou_scanner", "oc_other");
  assert.deepEqual(connection.settings.taskFiles.map(file => file.name), ["报价单.xlsx", "手册.pdf"]);
  assert.deepEqual(downloaded, []);
  assert.deepEqual(replies, []);
  assert.equal((await submit(forms[0], "根据报价单.xlsx做比价")).toast.type, "success");
  const selected = await plan(forms[0]);
  assert.equal(selected.workflowId, workflow.id);
  assert.deepEqual(selected.attachments.map(file => file.name), ["报价单.xlsx"]);
  assert.equal(await readFile(selected.attachments[0].path, "utf8"), "om_quote");
  assert.equal((await submit(forms[1], "归纳手册.pdf的主要条款", "auto")).toast.type, "success");
  const automatic = await plan(forms[1]);
  assert.equal(automatic.workflowId, undefined);
  assert.deepEqual(automatic.attachments.map(file => file.name), ["手册.pdf"]);
  assert(automatic.routerHistory.some(turn => turn.text.includes("根据报价单.xlsx做比价")));
  assert.deepEqual(matches.map(match => match.files.map(file => file.name)), [["报价单.xlsx", "手册.pdf"], ["手册.pdf"]]);
  assert(matches.every(match => match.files.every(file => Object.keys(file).sort().join(",") === "id,name")));
  assert.deepEqual(downloaded, ["om_quote", "om_guide"]);
  assert.deepEqual(replies, []);

  connection.close();
  const restarted = new FeishuConnection(options);
  restarted.pollSoon = () => {};
  t.after(() => restarted.close());
  await restarted.startSaved();
  assert.deepEqual(restarted.settings.taskFiles.map(file => file.usedBy), forms.map(form => form.id));
});

test("asking what this is uses the only shared video without asking for a filename", async t => {
  const matchedTasks = [];
  const { connection, forms, receive, submit, plan, replies, downloaded, workflow } =
    await taskCardFixture(t, async ({ task }) => {
      matchedTasks.push(task);
      return task.includes("天气") ? { ids: [] } : { uncertain: true };
    });
  await connection.sendTaskForm({ menuEventId: "older-video-card" });
  await connection.sendTaskForm({ menuEventId: "weather-card" });
  await receive("om_video", "wx_camera_1795615845148.mp4");
  assert.equal((await submit(forms[1], "查询明天的天气")).toast.type, "success");
  assert.equal((await plan(forms[1])).attachments, undefined);
  assert.equal(connection.settings.deliveries.find(item => item.id === forms[1].id).attachmentInputCount, 0);
  assert.deepEqual(downloaded, []);

  assert.equal((await submit(forms[0], "这个是什么？")).toast.type, "success");
  const result = await plan(forms[0]);
  assert.equal(result.workflowId, workflow.id);
  assert.deepEqual(result.attachments.map(file => file.name), ["wx_camera_1795615845148.mp4"]);
  assert.equal(connection.settings.deliveries.find(item => item.id === forms[0].id).attachmentInputCount, 1);
  assert.equal(await readFile(result.attachments[0].path, "utf8"), "om_video");
  assert.deepEqual(matchedTasks, ["查询明天的天气"]);
  assert.deepEqual(replies, []);
});

test("ambiguous same-name attachments prompt only on ambiguity and allow explicit resubmission", async t => {
  let options;
  const { connection, forms, receive, submit, plan, replies, downloaded } =
    await taskCardFixture(t, async ({ files }) => { options = files; return { ids: [files[0].id] }; });
  await connection.sendTaskForm({ menuEventId: "attachment-ambiguous" });
  await receive("om_first", "报价单.xlsx");
  await receive("om_second", "报价单.xlsx");
  const [form] = forms;
  assert.equal((await submit(form, "这个是什么？")).toast.type, "success");
  assert.equal(await plan(form), undefined);
  assert.deepEqual(downloaded, []);
  assert.equal(connection.settings.taskForms[form.id].submitted, false);
  await connection.poll();
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, form.id);
  assert.match(replies[0].text, /你想用哪份/);
  assert(replies[0].text.includes(options[1].id));

  assert.equal((await submit(form, `根据报价单比价。附件编号 ${options[1].id}`)).toast.type, "success");
  const planResult = await plan(form);
  assert.deepEqual(planResult.attachments.map(file => file.name), ["报价单.xlsx"]);
  assert.deepEqual(downloaded, ["om_second"]);
  assert.equal(replies.length, 1);
});

test("a file explicitly replying to a task card stays with that card", async t => {
  const { connection, forms, receive, submit, plan, downloaded } = await taskCardFixture(t, async () => {
    throw new Error("quoted files do not require semantic matching");
  });
  await connection.sendTaskForm({ menuEventId: "quoted-card-a" });
  await connection.sendTaskForm({ menuEventId: "quoted-card-b" });
  await receive("om_targeted", "文件.txt", forms[0].id);
  assert.equal((await submit(forms[1], "处理另一个任务")).toast.type, "success");
  assert.equal((await plan(forms[1])).attachments, undefined);
  assert.deepEqual(downloaded, []);
  assert.equal((await submit(forms[0], "读取文件")).toast.type, "success");
  assert.deepEqual((await plan(forms[0])).attachments.map(file => file.name), ["文件.txt"]);
  assert.deepEqual(downloaded, ["om_targeted"]);
});

test("a chat reply continues the same card and attachment after a desktop restart", async t => {
  let matcherHistory;
  const { connection, options, forms, receive, submit, plan, replies } =
    await taskCardFixture(t, async ({ conversation }) => {
      matcherHistory = conversation;
      return { uncertain: true };
    });
  await connection.save({ ...connection.settings, conversation: [{ role: "user", text: "我在检查新买的设备" }] });
  await connection.sendTaskForm({ menuEventId: "shared-context-card" });
  await receive("om_device", "wx_camera_fixture.mp4");
  assert.equal((await submit(forms[0], "识别设备的型号")).toast.type, "success");
  assert.equal(await plan(forms[0]), undefined);
  assert(matcherHistory.some(turn => turn.text === "我在检查新买的设备"));
  await connection.poll();
  assert.match(replies[0].text, /你想用哪份/);
  connection.close();
  const restarted = new FeishuConnection(options);
  restarted.pollSoon = () => {};
  t.after(() => restarted.close());
  await restarted.startSaved();
  const downloaded = [];
  restarted.transport.downloadFile = async id => { downloaded.push(id); return Buffer.from("fixture-video"); };
  const reply = privateEvent("ou_scanner", "scoped_reply", "就这个文件提交就行");
  reply.message.chat_id = "oc_scanner";
  await restarted.receive(reply, restarted.generation);
  restarted.planNextMessage();
  for (let attempt = 0; restarted.planning && attempt < 100; attempt++) await setTimeout(10);
  await restarted.planNextTaskAttachments();
  const record = restarted.settings.deliveries.find(item => item.id === forms[0].id);
  const detail = JSON.parse(record.dispatchDetail.slice(feishuDispatchPrefix.length));
  assert.equal(detail.text, "识别设备的型号");
  assert.equal(detail.workflowId, "attachment-flow");
  assert.deepEqual(detail.attachments.map(file => file.name), ["wx_camera_fixture.mp4"]);
  assert.deepEqual(downloaded, ["om_device"]);
  assert(restarted.settings.conversation.some(turn => turn.text === "就这个文件提交就行"));
  assert(restarted.settings.conversation.some(turn => turn.text.includes("识别设备的型号")));
  assert(restarted.settings.conversation.some(turn => turn.text.includes("你想用哪份")));
  await restarted.receive(reply, restarted.generation);
  assert.equal(restarted.settings.deliveries.filter(item => item.id === forms[0].id).length, 1);
});

test("attachment matching uses the configured Agent and rejects IDs outside the inbox", async t => {
  const { options } = await setup(t);
  options.desk.platform.read = async () => ({
    router: { mode: "agent", agentId: "codex" },
    agents: [{ id: "codex", enabled: true, installed: true, access: "full", timeout: 30 }],
  });
  const input = {
    desk: options.desk, task: "分析报价单", files: [{ id: "AB123456", name: "报价单.xlsx" }], limit: 1,
    conversation: [{ role: "user", text: "先核对每家供应商的报价" }],
  };
  const run = text => async job => {
    assert.equal(job.agent.id, "codex");
    assert.equal(job.agent.access, "read");
    assert.match(job.prompt, /报价单\.xlsx/);
    assert.match(job.prompt, /先核对每家供应商的报价/);
    return { text };
  };
  assert.deepEqual(await matchFeishuAttachments(input, run('{"status":"matched","ids":["AB123456"]}')), { ids: ["AB123456"] });
  await assert.rejects(matchFeishuAttachments(input, run('{"status":"matched","ids":["AB999999"]}')), /无效的附件匹配结果/);
});

test("update keeps existing task attachments and drops the previous upload tokens", async t => {
  const { connection, options } = await setup(t);
  await connection.loaded;
  const issuedAt = Date.now();
  const files = [{ id: "e4e6d81a-8450-40d8-9ec0-94c59d6c5464", name: "旧附件.txt", size: 3 }];
  await connection.save({
    enabled: true, owner: "ou_scanner", chat: "oc_scanner", appId: credentials.client_id,
    appSecret: connection.encrypt(credentials.client_secret), sourceKey: connection.encrypt("fixture_source_key"), deliveries: [],
    taskUploads: {
      previous: { owner: "ou_scanner", chat: "oc_scanner", messageId: "om_legacy", issuedAt, files, token: "fixture_token" },
    },
  });
  const upgraded = new FeishuConnection(options);
  upgraded.pollSoon = () => {};
  t.after(() => upgraded.close());
  await upgraded.startSaved();
  assert.deepEqual(upgraded.settings.taskForms.om_legacy.files, files);
  assert.equal(upgraded.settings.taskForms.om_legacy.issuedAt, issuedAt);
  assert.doesNotMatch(await readFile(connection.file, "utf8"), /taskUploads|fixture_token/);
});

async function waitForStatus(connection, matches) {
  for (let i = 0; i < 100; i++) {
    const status = await connection.status();
    if (matches(status)) return status;
    await setTimeout(10);
  }
  assert.fail("Expected Feishu status did not arrive");
}

const privateEvent = (owner, id, text = "查一下项目进度") => ({
  sender: { sender_type: "user", sender_id: { open_id: owner } },
  message: {
    chat_type: "p2p", message_type: "text", chat_id: `oc_${id}`, message_id: `om_${id}`,
    create_time: String(Date.now()), content: JSON.stringify({ text }),
  },
});

test("Feishu QR creates an app with bot permissions and processes only the scanning account's private messages", async t => {
  const { connection, registration, transport, options } = await setup(t);
  await connection.startRegistration();
  const scan = await waitForStatus(connection, status => status.registration?.phase === "scan");
  assert.match(scan.registration.image, /^data:image\/png;base64,iVBORw/);
  assert(!JSON.stringify(scan).includes(authorizationUrl));
  assert.equal(registration.input.createOnly, true);
  assert.deepEqual(registration.input.addons.events.items.tenant, ["im.message.receive_v1", "application.bot.menu_v6"]);
  assert(registration.input.addons.scopes.tenant.includes("application:application:patch"));
  assert.deepEqual(registration.input.addons.callbacks.items, ["card.action.trigger"]);
  registration.resolve(credentials);
  const connected = await waitForStatus(connection, status => status.phase === "connected");
  assert.equal(connected.registration, null);
  assert.equal(connected.hasSecret, true);
  assert.equal(connected.needsQrVerification, false);
  assert.deepEqual(transport.menuSettings[0].map(menu => menu.name), ["任务进度", "任务发布", "新会话"]);
  assert.equal(transport.publishAttempts, 1);
  assert(!JSON.stringify(connected).includes(credentials.client_secret));
  assert.deepEqual(transport.attempts, [[credentials.client_id, credentials.client_secret]]);
  assert.equal(await connection.registeredBotUrl(), `https://applink.feishu.cn/client/bot/open?appId=${credentials.client_id}`);
  const saved = await readFile(connection.file, "utf8");
  assert(!saved.includes(credentials.client_secret));
  assert(!saved.includes(authorizationUrl));
  assert.equal(JSON.parse(saved).registeredOwner, "ou_scanner");

  await connection.disconnect();
  const restarted = new FeishuConnection(options);
  restarted.pollSoon = () => {};
  t.after(() => restarted.close());
  await restarted.connect();
  await restarted.receive(privateEvent("ou_stranger", "ignored"), restarted.generation);
  assert.equal((await restarted.status()).bound, false);
  // The scanner's first real request is dispatched as well as recording the chat.
  const original = "请在本机检查项目文件";
  await restarted.receive(privateEvent("ou_scanner", "sender", original), restarted.generation);
  assert.equal((await restarted.status()).bound, true);
  assert.equal(transport.publishAttempts, 1);
  assert.equal(restarted.settings.deliveries[0].text, original);
  assert.equal(restarted.settings.deliveries[0].direct, true);
});

test("turning off Feishu aborts scanning and discards a late result before saving anything", async t => {
  const { connection, registration, transport } = await setup(t);
  await connection.startRegistration();
  await waitForStatus(connection, status => status.registration?.phase === "scan");
  await connection.disconnect();
  assert.equal(registration.input.signal.aborted, true);
  registration.resolve(credentials);
  await setTimeout(0);
  assert.equal((await connection.status()).hasSecret, false);
  assert.deepEqual(transport.attempts, []);
  await assert.rejects(readFile(connection.file), { code: "ENOENT" });
});

test("an unreadable saved app can be replaced by QR while preserving the prior configuration in a backup", async t => {
  const { connection, options, registration, transport } = await setup(t);
  const oldCiphertext = Buffer.from("old-windows-key").toString("base64");
  const decrypt = options.secureStorage.decryptString;
  options.secureStorage.decryptString = buffer => {
    if (buffer.toString("base64") === oldCiphertext) throw new Error("ciphertext belongs to a different system");
    return decrypt(buffer);
  };
  const old = {
    enabled: true, appId: "cli_previousfixture", appSecret: oldCiphertext, sourceKey: oldCiphertext,
    owner: "ou_previous", chat: "oc_previous", deliveries: [{ doneAt: Date.now() }],
  };
  let issuedKeys = 0;
  options.desk.createFeishuSourceKey = async () => { issuedKeys++; return "current_source_key"; };
  await connection.loaded;
  await connection.save(old);
  await connection.startSaved();
  assert.match((await connection.status()).problem, /无法解密已保存的飞书凭据/);
  await connection.disconnect();
  const previousContents = await readFile(connection.file, "utf8");
  await connection.connect();
  await waitForStatus(connection, status => status.registration?.phase === "scan");
  await connection.disconnect();
  assert.equal(await readFile(connection.file, "utf8"), previousContents);
  assert.equal((await readdir(path.dirname(connection.file))).length, 1);

  await connection.connect();
  await waitForStatus(connection, status => status.registration?.phase === "scan");
  registration.resolve(credentials);
  await waitForStatus(connection, status => status.phase === "connected");
  assert.deepEqual(transport.attempts, [[credentials.client_id, credentials.client_secret]]);
  assert.equal(connection.settings.owner, undefined);
  assert.deepEqual(connection.settings.deliveries, []);
  assert.equal(connection.sourceKey, "current_source_key");
  assert.equal(issuedKeys, 1);
  const backup = (await readdir(path.dirname(connection.file))).find(name => name.endsWith(".bak"));
  assert(backup);
  assert.equal(await readFile(path.join(path.dirname(connection.file), backup), "utf8"), previousContents);
});

test("a valid saved Feishu app replaces an unreadable scheduler key without a new registration", async t => {
  const { connection, options, transport } = await setup(t);
  const decrypt = options.secureStorage.decryptString;
  options.secureStorage.decryptString = buffer => {
    if (buffer.toString() === "unreadable") throw new Error("old key");
    return decrypt(buffer);
  };
  await connection.loaded;
  await connection.save({
    enabled: true, appId: credentials.client_id, appSecret: connection.encrypt(credentials.client_secret),
    sourceKey: Buffer.from("unreadable").toString("base64"), deliveries: [], owner: "ou_scanner",
  });
  await connection.startSaved();
  assert.equal((await connection.status()).phase, "connected");
  assert.equal(connection.settings.owner, "ou_scanner");
  assert.equal(connection.sourceKey, "fixture_source_key");
  assert.deepEqual(transport.attempts, [[credentials.client_id, credentials.client_secret]]);
});

test("expired QR is removed, and a server connection failure after creation keeps credentials for retry", async t => {
  const { connection, registration, transport } = await setup(t);
  await connection.startRegistration();
  registration.reject({ code: "expired_token" });
  const expired = await waitForStatus(connection, status => status.phase === "failed");
  assert.match(expired.problem, /二维码已过期/);
  assert.equal(expired.registration, null);

  await connection.startRegistration();
  transport.verifyError = "应用不可用";
  registration.resolve(credentials);
  const failed = await waitForStatus(connection, status => status.phase === "failed");
  assert.equal(failed.hasSecret, true);
  assert.equal(failed.enabled, false);
  assert.match(failed.problem, /已保存扫码创建的应用/);
  assert.match(failed.problem, /应用不可用/);
  transport.verifyError = null;
  await connection.startRegistration();
  assert.equal((await connection.status()).registration, null);
  const retried = await connection.connect();
  assert.equal(retried.phase, "connected");
  assert.deepEqual(transport.attempts, Array(2).fill([credentials.client_id, credentials.client_secret]));
});

test("if Feishu omits the scanner identity, a private message needs explicit verification", async t => {
  const { connection, registration } = await setup(t);
  await connection.startRegistration();
  registration.resolve({ ...credentials, user_info: undefined });
  const status = await waitForStatus(connection, value => value.phase === "connected");
  assert.equal(status.needsQrVerification, true);
  await connection.receive(privateEvent("ou_other", "other"), connection.generation);
  assert.equal((await connection.status()).bound, false);
  const { code } = await connection.pair();
  await connection.receive(privateEvent("ou_scanner", "verified", code), connection.generation);
  const verified = await connection.status();
  assert.equal(verified.bound, true);
  assert.equal(verified.needsQrVerification, false);
  assert.equal(verified.code, "");
});

test("a menu publication failure retries the publish step with the same scanned app", async t => {
  const { connection, registration, transport } = await setup(t);
  transport.publishError = "应用正在审核";
  await connection.startRegistration();
  registration.resolve(credentials);
  const failed = await waitForStatus(connection, status => status.phase === "failed");
  assert.match(failed.problem, /原生菜单发布失败/);
  assert.equal(failed.hasSecret, true);
  assert.equal(JSON.parse(await readFile(connection.file, "utf8")).menuSetup, "publish");
  transport.publishError = null;
  assert.equal((await connection.connect()).phase, "connected");
  assert.equal(transport.menuSettings.length, 1);
  assert.equal(transport.publishAttempts, 2);
});

test("the scanner can click the first native menu without sending a private message first", async t => {
  const { connection, registration, transport } = await setup(t);
  await connection.startRegistration();
  registration.resolve(credentials);
  await waitForStatus(connection, status => status.phase === "connected");
  const menu = (sender, key, id) => ({
    header: { app_id: credentials.client_id, event_id: id },
    event: { event_key: key, operator: { operator_id: { open_id: sender } } },
  });
  const publish = "autoloop_task_create";
  const progress = "autoloop_task_progress";
  await connection.receiveBotMenu(menu("ou_stranger", publish, "wrong_sender"), connection.generation);
  assert.equal(transport.privateCards.length, 0);
  const click = menu("ou_scanner", publish, "first_click");
  await connection.receiveBotMenu(click, connection.generation);
  assert.equal(transport.privateCards.length, 1);
  assert.equal(transport.privateCards[0].openId, "ou_scanner");
  assert.equal((await connection.status()).bound, true);
  assert.equal(connection.settings.chat, "oc_scanner");
  await connection.receiveBotMenu(click, connection.generation);
  assert.equal(transport.chatCards.length, 0);
  await connection.receiveBotMenu(menu("ou_scanner", progress, "second_click"), connection.generation);
  assert.equal(transport.chatCards.length, 1);
  assert.equal(transport.chatCards[0].chat, "oc_scanner");
});

test("only the bound user's new conversation menu resets chat, attachments and pending questions", async t => {
  const { connection, options, transport, forms, receive, submit, plan } =
    await taskCardFixture(t, async () => ({ uncertain: true }));
  await connection.save({ ...connection.settings, registeredByQr: true });
  await connection.sendTaskForm({ menuEventId: "previous-context-card" });
  await receive("om_previous_file", "previous.pdf");
  assert.equal((await submit(forms[0], "请分析资料")).toast.type, "success");
  assert.equal(await plan(forms[0]), undefined);
  await connection.poll();
  const old = connection.settings.conversation;
  const event = owner => ({
    header: { app_id: credentials.client_id, event_id: "reset-1" },
    event: { event_key: "autoloop_new_conversation", operator: { operator_id: { open_id: owner } } },
  });
  await connection.receiveBotMenu(event("ou_elsewhere"), connection.generation);
  assert.deepEqual(connection.settings.conversation, old);
  const typed = privateEvent("ou_scanner", "typed_reset", "新会话");
  typed.message.chat_id = "oc_scanner";
  await connection.receive(typed, connection.generation);
  assert(connection.settings.conversation.length > old.length);
  await connection.receiveBotMenu(event("ou_scanner"), connection.generation);
  const contextId = connection.settings.contextId;
  assert(contextId);
  assert.deepEqual(connection.settings.conversation, []);
  assert.deepEqual(connection.settings.taskFiles, []);
  assert.equal((await submit(forms[0], "请分析资料")).toast.type, "error");
  const user = privateEvent("ou_scanner", "new-context", "这是新的问题");
  user.message.chat_id = "oc_scanner";
  user.message.create_time = String(connection.settings.contextStartedAt + 1);
  await connection.receive(user, connection.generation);
  await connection.receiveBotMenu(event("ou_scanner"), connection.generation);
  assert.equal(connection.settings.conversation[0].text, "这是新的问题");
  connection.close();
  const restarted = new FeishuConnection(options);
  restarted.pollSoon = () => {};
  t.after(() => restarted.close());
  await restarted.startSaved();
  assert.equal(restarted.settings.contextId, contextId);
  assert.equal(restarted.settings.conversation[0].text, "这是新的问题");
  assert.equal(restarted.settings.menuVersion, 2);
  assert.deepEqual(transport.menuSettings[0].map(item => item.name), ["任务进度", "任务发布", "新会话"]);
});

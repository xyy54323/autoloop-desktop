import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { FeishuConnection } from "../backend/feishu.mjs";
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

test("native Feishu files are saved before the original task card is quoted and survive a restart", async t => {
  const { connection, options } = await setup(t);
  const workspace = { id: "e4e6d81a-8450-40d8-9ec0-94c59d6c5464", name: "工作区", cwd: options.desk.home };
  const workflow = { id: "attachment-flow", name: "处理附件", cwd: workspace.cwd };
  options.desk.feishuWorkspaces = async () => [workspace];
  options.desk.platform.read = async () => ({ workflows: [{ id: workflow.id, enabled: true, published: workflow }] });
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
  const downloaded = [];
  connection.transport.reply = async (id, text, uuid, card) => {
    const messageId = `om_reply_${replies.length + 1}`;
    if (text.includes("已关联")) {
      const saved = JSON.parse(await readFile(connection.file, "utf8"));
      assert.ok(saved.taskForms[id].files.length);
      assert.equal(saved.deliveries.find(item => item.uuid === uuid)?.attachmentReplyTo, id);
    }
    replies.push({ id, text, card, messageId });
    return { message_id: messageId };
  };
  connection.transport.downloadFile = async (id, key) => {
    downloaded.push(id);
    assert.equal(key, "file_v2_fixture");
    return Buffer.from(id);
  };
  const receive = (id, parent, owner = "ou_scanner", chat = "oc_scanner") => connection.receive({
    sender: { sender_type: "user", sender_id: { open_id: owner } },
    message: {
      chat_type: "p2p", message_type: "file", chat_id: chat, message_id: id, parent_id: parent,
      create_time: String(Date.now()), content: JSON.stringify({ file_key: "file_v2_fixture", file_name: "../资料.txt" }),
    },
  }, connection.generation);
  const callback = (target, id, value, form_value) => target.cardAction({
    operator: { open_id: "ou_scanner" },
    context: { open_chat_id: "oc_scanner", open_message_id: id },
    action: { tag: "button", value, form_value },
  }, target.generation);
  const submit = (target, form) => callback(target, form.id,
    form.card.body.elements[0].elements.find(element => element.name === "submit_task").behaviors[0].value,
    { task: "读取材料", workflow: workflow.id, workspace_access: "edit" });

  await receive("om_before_card");
  await connection.poll();
  assert.match(replies.at(-1).text, /请先在当前私聊打开/);

  await connection.sendTaskForm({ menuEventId: "attachment-card-a" });
  assert.match(forms[0].card.body.elements[1].text.content, /＋ → 文件/);
  assert.doesNotMatch(JSON.stringify(forms[0].card), /open_url|127\.0\.0\.1/);
  await receive("om_other_user", undefined, "ou_other");
  await receive("om_other_chat", undefined, "ou_scanner", "oc_other");
  await receive("om_single");
  assert.match((await submit(connection, forms[0])).toast.content, /正在关联/);
  await connection.poll();
  assert.equal(replies.at(-1).id, forms[0].id);
  assert.match(replies.at(-1).text, /资料.txt.*已关联.*1 个附件/);

  await connection.sendTaskForm({ menuEventId: "attachment-card-b" });
  await connection.sendTaskForm({ menuEventId: "attachment-card-a" });
  assert.equal(forms.length, 2);

  await receive("om_ambiguous");
  await connection.poll();
  const choice = replies.at(-1);
  assert.equal(choice.id, "om_ambiguous");
  const buttons = choice.card.body.elements.filter(element => element.tag === "button");
  assert.equal(buttons.length, 2);
  assert.deepEqual(downloaded, ["om_single"]);
  const selectFirst = buttons.map(button => button.behaviors[0].value).find(value => value.cardId === forms[0].id);
  assert.match((await callback(connection, "om_wrong_choice", selectFirst)).toast.content, /选择已结束/);
  assert.match((await callback(connection, choice.messageId, selectFirst)).toast.content, /已收到选择/);
  await connection.poll();
  assert.equal(replies.at(-1).id, forms[0].id);
  assert.match(replies.at(-1).text, /2 个附件/);

  await receive("om_quoted", forms[0].id);
  await receive("om_quoted", forms[0].id);
  await connection.poll();
  assert.equal(replies.at(-1).id, forms[0].id);
  assert.match(replies.at(-1).text, /3 个附件/);
  assert.deepEqual(downloaded, ["om_single", "om_ambiguous", "om_quoted"]);

  connection.close();
  const restarted = new FeishuConnection(options);
  restarted.pollSoon = () => {};
  t.after(() => restarted.close());
  await restarted.startSaved();
  assert.match((await submit(restarted, forms[0])).toast.content, /已关联 3 个附件/);
  assert.equal((await submit(restarted, forms[1])).toast.type, "success");
  const [withFile, withoutFiles] = restarted.settings.deliveries.filter(item => item.dispatchDetail).map(item =>
    JSON.parse(item.dispatchDetail.slice(feishuDispatchPrefix.length)));
  assert.equal(withFile.attachments.length, 3);
  assert.equal(withFile.attachments[0].name, "资料.txt");
  assert.equal(path.dirname(withFile.attachments[0].path), path.join(options.desk.home, "desk", "feishu-attachments"));
  assert.equal(await readFile(withFile.attachments[0].path, "utf8"), "om_single");
  assert.equal(withoutFiles.attachments, undefined);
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
  assert.deepEqual(transport.menuSettings[0].map(menu => menu.name), ["任务进度", "任务发布"]);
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

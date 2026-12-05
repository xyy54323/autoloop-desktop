import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { FeishuConnection } from "../backend/feishu.mjs";
import { feishuUploadLinks } from "../backend/feishu-upload.mjs";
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
    desk, secureStorage, uploadPort: 0, uploadOrigin: "",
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
    await connection.closeUploads();
    await rm(home, { recursive: true, force: true });
  });
  return { connection, registration, transport, options };
}

test("task card uploads survive a desktop restart and attach only to the submitted card", async t => {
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
  await connection.sendTaskForm({ menuEventId: "attachment-card-a" });
  await connection.sendTaskForm({ menuEventId: "attachment-card-b" });
  await connection.sendTaskForm({ menuEventId: "attachment-card-a" });
  assert.equal(forms.length, 2);
  function uploadUrl(form) {
    const button = form.card.body.elements.find(element => element.text?.content === "上传附件");
    const behavior = button.behaviors[0];
    assert.equal(behavior.type, "open_url");
    assert.equal(behavior.android_url, "lark://msgcard/unsupported_action");
    const link = new URL(behavior.pc_url);
    assert.equal(link.searchParams.get("mode"), "sidebar-semi");
    return new URL(link.searchParams.get("url"));
  }
  const [first, second] = forms.map(uploadUrl);
  assert.equal(first.hostname, "127.0.0.1");
  assert.notEqual(first.pathname, second.pathname);
  const endpoint = page => page.href + "/files";
  const send = (page, name, body, origin = page.origin) => fetch(endpoint(page), {
    method: "POST", headers: { Origin: origin, "X-Autoloop-Upload": "1", "X-Autoloop-Filename": encodeURIComponent(name) }, body,
  });
  const page = await fetch(first);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /选择文件/);
  assert.equal((await send(first, "bad.txt", "wrong origin", "https://invalid.example")).status, 403);
  const saved = await send(first, "../资料.txt", "用于任务一的内容");
  assert.equal(saved.status, 201);
  const [file] = (await saved.json()).files;
  assert.equal(file.name, "资料.txt");
  assert.deepEqual((await (await fetch(endpoint(second))).json()).files, []);
  const throwaway = await send(second, "临时文件.txt", "second card");
  const [secondFile] = (await throwaway.json()).files;
  const removed = await fetch(`${endpoint(second)}/${secondFile.id}`, {
    method: "DELETE", headers: { Origin: second.origin, "X-Autoloop-Upload": "1" },
  });
  assert.deepEqual((await removed.json()).files, []);

  connection.close();
  await connection.closeUploads();
  const restarted = new FeishuConnection({ ...options, uploadPort: Number(first.port) });
  restarted.pollSoon = () => {};
  t.after(async () => { restarted.close(); await restarted.closeUploads(); });
  await restarted.startSaved();
  await restarted.taskUploadServer();
  assert.deepEqual((await (await fetch(endpoint(first))).json()).files, [file]);

  const submit = form => restarted.cardAction({
    operator: { open_id: "ou_scanner" },
    context: { open_chat_id: "oc_scanner", open_message_id: form.id },
    action: {
      tag: "button",
      value: form.card.body.elements[0].elements.find(element => element.name === "submit_task").behaviors[0].value,
      form_value: { task: "读取材料", workflow: workflow.id, workspace_access: "edit" },
    },
  }, restarted.generation);
  assert.match((await submit(forms[0])).toast.content, /已关联 1 个附件/);
  assert.equal((await send(first, "late.txt", "too late")).status, 404);
  assert.equal((await submit(forms[1])).toast.type, "success");
  const [withFile, withoutFiles] = restarted.settings.deliveries.map(item =>
    JSON.parse(item.dispatchDetail.slice(feishuDispatchPrefix.length)));
  assert.equal(withFile.attachments.length, 1);
  assert.equal(withFile.attachments[0].name, "资料.txt");
  assert.equal(path.dirname(withFile.attachments[0].path), path.join(options.desk.home, "desk", "feishu-attachments"));
  assert.equal(await readFile(withFile.attachments[0].path, "utf8"), "用于任务一的内容");
  assert.equal(withoutFiles.attachments, undefined);
});

test("mobile upload links use the reachable HTTPS origin when configured", () => {
  const links = feishuUploadLinks("http://127.0.0.1:53657", "https://upload.example", "fixture");
  for (const client of ["default_url", "pc_url", "android_url", "ios_url"])
    assert.equal(new URL(links[client]).searchParams.get("url"), "https://upload.example/feishu-upload/fixture");
  assert.equal(new URL(links.pc_url).searchParams.get("mode"), "sidebar-semi");
  assert.equal(new URL(links.android_url).searchParams.get("mode"), "window");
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

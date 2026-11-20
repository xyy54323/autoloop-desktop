import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { FeishuConnection } from "../backend/feishu.mjs";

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
    request: async () => {},
    createFeishuSourceKey: async () => "fixture_source_key",
    configuration: async () => ({ rules: { sources }, revision: 1 }),
    mutate: async (_revision, update) => update({ sources }),
  };
  const registration = {};
  const transport = { attempts: [] };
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
  assert.deepEqual(registration.input.addons.events.items.tenant, ["im.message.receive_v1"]);
  assert.deepEqual(registration.input.addons.callbacks.items, ["card.action.trigger"]);
  registration.resolve(credentials);
  const connected = await waitForStatus(connection, status => status.phase === "connected");
  assert.equal(connected.registration, null);
  assert.equal(connected.hasSecret, true);
  assert.equal(connected.needsQrVerification, false);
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
  await restarted.connect({ appId: connected.appId });
  await restarted.receive(privateEvent("ou_stranger", "ignored"), restarted.generation);
  assert.equal((await restarted.status()).bound, false);
  // The scanner's first real request is dispatched as well as recording the chat.
  const original = "请在本机检查项目文件";
  await restarted.receive(privateEvent("ou_scanner", "sender", original), restarted.generation);
  assert.equal((await restarted.status()).bound, true);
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
  const retried = await connection.connect({ appId: failed.appId });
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

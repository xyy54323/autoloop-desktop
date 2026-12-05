import test from "node:test";
import assert from "node:assert/strict";
import { feishuTransport } from "../backend/feishu-transport.mjs";
import { statusCard } from "../backend/feishu-cards.mjs";

const secret = "fixture_value_for_secret";

function verify(t, fetchImpl) {
  const transport = feishuTransport({
    appId: "cli_fixture",
    appSecret: secret,
    onMessage() {},
    onState() {},
    fetchImpl,
  });
  t.after(() => transport.close());
  return transport.verify();
}

test("Feishu verification identifies a rejected App Secret without displaying response text", async t => {
  await assert.rejects(verify(t, async () => Response.json({ code: 10015, msg: secret })), error => {
    assert.match(error.message, /App Secret 不正确.*10015/);
    assert(!error.message.includes(secret));
    return true;
  });
});

test("unrecognized Feishu errors preserve the numeric code without blaming the credentials", async t => {
  await assert.rejects(verify(t, async () => Response.json({ code: 98765, msg: secret })), {
    message: "飞书拒绝了请求（错误码 98765）。",
  });
});

test("Feishu native menus use the floating layout and publish the same application", async t => {
  const requests = [];
  const transport = feishuTransport({
    appId: "cli_fixture", appSecret: secret, onMessage() {}, onState() {},
    async fetchImpl(url, options) {
      requests.push({ url, method: options.method, body: options.body });
      return Response.json(requests.length === 1 ? { access_token: "fixture_token", expires_in: 7200 } : { code: 0, data: {} });
    },
  });
  t.after(() => transport.close());
  await transport.configureMenus([{ id: "menu_progress", name: "任务进度", eventKey: "autoloop_task_progress" }]);
  await transport.publishMenus();
  await transport.sendCardToUser("ou_scanner", { elements: [] }, "menu-click");
  assert.match(requests[1].url, /\/application\/v7\/applications\/cli_fixture\/ability$/);
  assert.equal(requests[1].method, "PATCH");
  assert.deepEqual(JSON.parse(requests[1].body), {
    bot: {
      enable: true, bot_menu_enable: true, bot_menu_display_strategy: 3,
      bot_menus: [{ menu_id: "menu_progress", parent_menu_id: "", sort: 1, default_name: "任务进度",
        i18n_name: { zh_cn: "任务进度" }, event_key: "autoloop_task_progress", menu_content_type: 2 }],
    },
  });
  assert.match(requests[2].url, /\/application\/v7\/applications\/cli_fixture\/publish$/);
  assert.equal(requests[2].method, "POST");
  assert.equal(JSON.parse(requests[2].body).mobile_default_ability, "bot");
  assert.match(requests[3].url, /\/im\/v1\/messages\?receive_id_type=open_id$/);
  assert.equal(JSON.parse(requests[3].body).receive_id, "ou_scanner");
});

test("HTTP, DNS, certificate and timeout failures remain distinct from credential errors", async t => {
  await assert.rejects(verify(t, async () => new Response("<html>Service unavailable</html>", { status: 503 })), /HTTP 503/);
  for (const [code, reason] of [["ENOTFOUND", /DNS/], ["SELF_SIGNED_CERT_IN_CHAIN", /HTTPS 证书/], ["UND_ERR_CONNECT_TIMEOUT", /超时/]]) {
    await assert.rejects(verify(t, async () => {
      throw new TypeError(secret, { cause: { code } });
    }), error => {
      assert.match(error.message, reason);
      assert(!error.message.includes(secret));
      return true;
    });
  }
});

test("Feishu verifies and sends interactive cards with the current OAuth endpoint", async t => {
  const requests = [];
  const transport = feishuTransport({
    appId: "cli_fixture", appSecret: secret, onMessage() {}, onState() {},
    async fetchImpl(url, options) {
      requests.push({ url, options });
    return Response.json(requests.length === 1 ? { access_token: "fixture_token", expires_in: 7200 } : { code: 0, data: { message_id: "om_fixture" } });
    },
  });
  t.after(() => transport.close());
  await transport.verify();
  const card = statusCard({ task: "查天气", workspace: "测试", workflow: "天气查询", status: "已完成", summary: '**结果**\n- [数据来源](https://example.com)\n<at id="all"></at>' });
  assert.deepEqual(card.elements[2], { tag: "markdown", content: '**结果**\n- [数据来源](https://example.com)\n&lt;at id="all">&lt;/at>' });
  assert.deepEqual(await transport.sendCard("oc_bound", card, "uuid-example"), { message_id: "om_fixture" });
  assert.equal(requests.length, 2, "reuse the verified token until it nears expiry");
  assert.equal(requests[0].url, "https://accounts.feishu.cn/oauth/v3/token");
  assert.deepEqual(Object.fromEntries(requests[0].options.body), {
    grant_type: "client_credentials", client_id: "cli_fixture", client_secret: secret,
  });
  assert.equal(requests[1].options.headers.Authorization, "Bearer fixture_token");
  assert.equal(requests[1].url, "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id");
  assert.deepEqual(JSON.parse(requests[1].options.body), {
    receive_id: "oc_bound", msg_type: "interactive", content: JSON.stringify(card), uuid: "uuid-example",
  });
  await transport.updateCard("om_fixture", card);
  assert.equal(requests[2].url, "https://open.feishu.cn/open-apis/im/v1/messages/om_fixture");
  assert.equal(requests[2].options.method, "PATCH");
  assert.deepEqual(JSON.parse(requests[2].options.body), { content: JSON.stringify(card) });
  const post = { zh_cn: { content: [[{ tag: "md", text: "## 结论\n\n| 论文 | 证据 |\n| --- | --- |\n| A | B |" }]] } };
  await transport.replyPost("om_fixture", post, "result-post");
  assert.match(requests[3].url, /\/im\/v1\/messages\/om_fixture\/reply$/);
  assert.deepEqual(JSON.parse(requests[3].options.body), {
    msg_type: "post", content: JSON.stringify(post), uuid: "result-post",
  });
});

test("Feishu access policy rejection includes its safe request ID", async t => {
  const logId = "20261118111213AABBCCDDEE";
  await assert.rejects(verify(t, async () => Response.json({ code: 21001, msg: secret }, {
    status: 403, headers: { "x-tt-logid": logId },
  })), error => {
    assert.match(error.message, /访问控制策略.*21001/);
    assert(error.message.includes(logId));
    assert(!error.message.includes(secret));
    return true;
  });
});

test("Feishu downloads image attachments, uploads results and replies with the returned image key", async t => {
  const bytes = Buffer.from("89504e470d0a1a0a", "hex");
  const transport = feishuTransport({
    appId: "cli_fixture", appSecret: secret, onMessage() {}, onState() {},
    async fetchImpl(url, options) {
      if (url.includes("/oauth/")) return Response.json({ access_token: "token", expires_in: 7200 });
      assert.equal(options.headers.Authorization, "Bearer token");
      if (url.endsWith("/om_in/resources/img_attachment?type=image")) {
        assert.equal(options.method, "GET");
        return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
      }
      if (url.endsWith("/im/v1/images")) {
        assert.equal(options.body.get("image_type"), "message");
        assert.equal(options.headers["Content-Type"], undefined);
        assert.deepEqual(Buffer.from(await options.body.get("image").arrayBuffer()), bytes);
        return Response.json({ code: 0, data: { image_key: "img_uploaded" } });
      }
      assert(url.endsWith("/om_in/reply"));
      assert.deepEqual(JSON.parse(options.body), {
        msg_type: "image", content: JSON.stringify({ image_key: "img_uploaded" }), uuid: "uuid-image",
      });
      return Response.json({ code: 0, data: { message_id: "om_out" } });
    },
  });
  t.after(() => transport.close());
  assert.deepEqual(await transport.downloadImage("om_in", "img_attachment"), { bytes, type: "image/png" });
  const key = await transport.uploadImage(bytes);
  assert.equal((await transport.replyImage("om_in", key, "uuid-image")).message_id, "om_out");
  assert.equal(statusCard({ task: "画图", workspace: "测试", workflow: "绘图", status: "已完成", imageKeys: [key] }).elements[1].img_key, key);
});

test("Feishu reports separate grant requirements for downloading and uploading", async t => {
  const transport = feishuTransport({
    appId: "cli_fixture", appSecret: secret, onMessage() {}, onState() {},
    fetchImpl: async url => url.includes("/oauth/")
      ? Response.json({ access_token: "token", expires_in: 7200 })
      : Response.json({ code: 99991672, msg: secret }, { status: 400 }),
  });
  t.after(() => transport.close());
  await assert.rejects(transport.downloadImage("om_in", "img_attachment"), /im:message:readonly/);
  await assert.rejects(transport.downloadFile("om_in", "file_v2_fixture"), /im:message:readonly/);
  await assert.rejects(transport.uploadImage(Buffer.from("89504e470d0a1a0a", "hex")), /im:resource/);
});

test("Feishu downloads native file messages as binary and enforces the file size limit", async t => {
  const bytes = Buffer.from('{"fixture":true}');
  const transport = feishuTransport({
    appId: "cli_fixture", appSecret: secret, onMessage() {}, onState() {},
    async fetchImpl(url, options) {
      if (url.includes("/oauth/")) return Response.json({ access_token: "token", expires_in: 7200 });
      assert.equal(options.headers.Authorization, "Bearer token");
      assert.equal(options.method, "GET");
      assert.match(url, /\/im\/v1\/messages\/om_in\/resources\/file_v2_(fixture|large)\?type=file$/);
      return new Response(bytes, { headers: {
        "content-type": "application/json", "content-disposition": 'attachment; filename="fixture.json"',
        "content-length": String(url.includes("v2_large") ? 20 * 1024 * 1024 + 1 : bytes.length),
      } });
    },
  });
  t.after(() => transport.close());
  assert.deepEqual(await transport.downloadFile("om_in", "file_v2_fixture"), bytes);
  await assert.rejects(transport.downloadFile("om_in", "file_v2_large"), /20 MB/);
});

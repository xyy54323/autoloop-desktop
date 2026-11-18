import test from "node:test";
import assert from "node:assert/strict";
import { feishuTransport } from "../backend/feishu-transport.mjs";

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

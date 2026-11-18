import { EventDispatcher, Domain, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";

const endpoint = "https://open.feishu.cn/open-apis";

export function feishuTransport({ appId, appSecret, onMessage, onState }) {
  let token;
  let tokenExpires = 0;
  async function post(route, data, authorization) {
    const response = await fetch(endpoint + route, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authorization && { Authorization: `Bearer ${authorization}` }),
      },
      body: JSON.stringify(data),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json();
    if (!response.ok || result.code !== 0) throw new Error("飞书 API 请求失败");
    return result;
  }
  async function tokenForApp() {
    if (token && Date.now() < tokenExpires) return token;
    const result = await post("/auth/v3/tenant_access_token/internal", { app_id: appId, app_secret: appSecret });
    if (typeof result.tenant_access_token !== "string" || !result.tenant_access_token)
      throw new Error("飞书未返回应用令牌");
    token = result.tenant_access_token;
    tokenExpires = Date.now() + Math.max(0, Number(result.expire) - 60) * 1000;
    return token;
  }
  const quiet = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
  const socket = new WSClient({
    appId, appSecret, domain: Domain.Feishu, logger: quiet, loggerLevel: LoggerLevel.error,
    handshakeTimeoutMs: 10000,
    onReady: () => onState("connected"),
    onReconnecting: () => onState("connecting"),
    onReconnected: () => onState("connected"),
    onError: () => onState("failed"),
  });
  const dispatcher = new EventDispatcher({ logger: quiet, loggerLevel: LoggerLevel.error })
    .register({ "im.message.receive_v1": onMessage });
  return {
    verify: tokenForApp,
    start: () => socket.start({ eventDispatcher: dispatcher }),
    close: () => socket.close({ force: true }),
    async reply(messageId, text, uuid) {
      try {
        await post(`/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
          msg_type: "text", content: JSON.stringify({ text }), uuid,
        }, await tokenForApp());
      } catch (error) {
        token = undefined;
        throw error;
      }
    },
  };
}

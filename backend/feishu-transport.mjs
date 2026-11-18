import { EventDispatcher, Domain, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";

const endpoint = "https://open.feishu.cn/open-apis";
const authRoute = "/auth/v3/tenant_access_token/internal";
const authErrors = new Map([
  [10003, "飞书拒绝了凭据参数，请核对 App ID 和 App Secret 是否来自同一个自建应用"],
  [10005, "飞书未授权此 App ID，请核对应用和所属组织"],
  [10013, "飞书无法签发应用令牌，请检查应用状态后重试"],
  [10014, "飞书应用不可用，请在开发者后台检查应用是否已启用"],
  [10015, "飞书判定 App Secret 不正确，请使用该应用当前的密钥"],
]);

function networkError(error) {
  const code = error?.cause?.code ?? error?.code;
  if (error?.name === "TimeoutError" || ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(code))
    return new Error("连接飞书超时，请检查网络后重试。");
  if (["ENOTFOUND", "EAI_AGAIN"].includes(code))
    return new Error("无法解析飞书接口域名，请检查 DNS 或网络。");
  if (typeof code === "string" && (code.startsWith("ERR_TLS_") || /CERT|ISSUER/.test(code)))
    return new Error("无法验证飞书接口的 HTTPS 证书，请检查系统时间和网络代理。");
  return new Error("无法访问飞书接口，请检查网络或代理。");
}

export function feishuTransport({ appId, appSecret, onMessage, onState, fetchImpl = globalThis.fetch }) {
  let token;
  let tokenExpires = 0;
  async function post(route, data, authorization) {
    let response;
    try {
      response = await fetchImpl(endpoint + route, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(authorization && { Authorization: `Bearer ${authorization}` }),
        },
        body: JSON.stringify(data),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
    } catch (error) {
      throw networkError(error);
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.code !== 0) {
      const code = result?.code;
      if (Number.isSafeInteger(code) && code !== 0) {
        const reason = route === authRoute ? authErrors.get(code) : null;
        throw new Error(`${reason || "飞书拒绝了请求"}（错误码 ${code}）。`);
      }
      if (!response.ok) throw new Error(`飞书接口返回 HTTP ${response.status}。`);
      throw new Error("飞书接口返回了无法读取的响应。");
    }
    return result;
  }
  async function tokenForApp() {
    if (token && Date.now() < tokenExpires) return token;
    const result = await post(authRoute, { app_id: appId, app_secret: appSecret });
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

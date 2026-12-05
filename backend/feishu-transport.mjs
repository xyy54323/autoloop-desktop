import { EventDispatcher, Domain, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import { boundedImage, boundedMedia, imageType, validImageKey } from "./feishu-media.mjs";
import { maxFileBytes, validFileKey } from "./feishu-attachments.mjs";

const endpoint = "https://open.feishu.cn/open-apis";
const authEndpoint = "https://accounts.feishu.cn/oauth/v3/token";
const uploadScope = "im:resource";
const downloadScope = "im:message:readonly";
const authErrors = new Map([
  [10003, "飞书拒绝了凭据参数，请核对 App ID 和 App Secret 是否来自同一个自建应用"],
  [10005, "飞书未授权此 App ID，请核对应用和所属组织"],
  [10013, "飞书无法签发应用令牌，请检查应用状态后重试"],
  [10014, "飞书应用不可用，请在开发者后台检查应用是否已启用"],
  [10015, "飞书判定 App Secret 不正确，请使用该应用当前的密钥"],
  [20048, "飞书找不到此应用，请核对 App ID"],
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

export function feishuTransport({ appId, appSecret, onMessage, onCardAction, onBotMenu, onState, fetchImpl = globalThis.fetch }) {
  let token;
  let tokenExpires = 0;
  async function exchange(url, data, authorization, method) {
    const oauth = url === authEndpoint;
    const multipart = data instanceof FormData;
    try {
      return await fetchImpl(url, {
        method,
        headers: {
          ...(data !== undefined && !multipart && { "Content-Type": oauth ? "application/x-www-form-urlencoded" : "application/json" }),
          ...(authorization && { Authorization: `Bearer ${authorization}` }),
        },
        body: oauth ? new URLSearchParams(data) : multipart ? data : JSON.stringify(data),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
    } catch (error) {
      throw networkError(error);
    }
  }
  async function readResult(response, oauth = false, scope) {
    const result = await response.json().catch(() => null);
    const success = result && (result.code === 0 || (oauth && result.code === undefined && !result.error));
    if (!response.ok || !success) {
      const code = result?.code;
      if (scope && (code === 99991672 || code === 99991663)) {
        const label = scope === uploadScope ? "获取与上传图片或文件资源" : "获取单聊、群组消息";
        throw Object.assign(new Error(`请在飞书开发者后台为应用开通「${label}」（${scope}），并发布应用。`), {
          code: "FEISHU_RESOURCE_PERMISSION",
        });
      }
      if (Number.isSafeInteger(code) && code !== 0) {
        if (code === 21001) {
          const logId = response.headers.get("x-tt-logid");
          const trace = /^[a-fA-F0-9]{16,64}$/.test(logId || "") ? ` 请求 ID ${logId}。` : "";
          throw Object.assign(
            new Error(`飞书访问控制策略拒绝请求（错误码 21001）。请在飞书开发者后台检查应用安全设置，并联系组织管理员核对访问策略。${trace}`),
            { code: "FEISHU_ACCESS_POLICY" },
          );
        }
        const reason = oauth && (authErrors.get(code) || (result.error === "invalid_client" && "飞书拒绝了应用凭据，请核对 App ID 和当前 App Secret"));
        throw new Error(`${reason || "飞书拒绝了请求"}（错误码 ${code}）。`);
      }
      if (!response.ok) throw new Error(`飞书接口返回 HTTP ${response.status}。`);
      throw new Error("飞书接口返回了无法读取的响应。");
    }
    return result;
  }
  async function request(url, data, authorization, method = "POST", scope) {
    return readResult(await exchange(url, data, authorization, method), url === authEndpoint, scope);
  }
  async function tokenForApp() {
    if (token && Date.now() < tokenExpires) return token;
    const result = await request(authEndpoint, { grant_type: "client_credentials", client_id: appId, client_secret: appSecret });
    if (typeof result.access_token !== "string" || !result.access_token)
      throw new Error("飞书未返回应用令牌");
    token = result.access_token;
    tokenExpires = Date.now() + Math.max(0, Number(result.expires_in) - 60) * 1000;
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
    .register({
      "im.message.receive_v1": onMessage,
      ...(onCardAction && { "card.action.trigger": onCardAction }),
      ...(onBotMenu && { "application.bot.menu_v6": onBotMenu }),
    });
  async function send(route, data, method) {
    try {
      const result = await request(endpoint + route, data, await tokenForApp(), method);
      return result.data;
    } catch (error) {
      token = undefined;
      throw error;
    }
  }
  return {
    verify: tokenForApp,
    start: () => socket.start({ eventDispatcher: dispatcher }),
    close: () => socket.close({ force: true }),
    configureMenus(menus) {
      return send(`/application/v7/applications/${encodeURIComponent(appId)}/ability`, {
        bot: {
          enable: true, bot_menu_enable: true, bot_menu_display_strategy: 3,
          bot_menus: menus.map(({ id, name, eventKey }, index) => ({
            menu_id: id, parent_menu_id: "", sort: index + 1, default_name: name, i18n_name: { zh_cn: name },
            event_key: eventKey, menu_content_type: 2,
          })),
        },
      }, "PATCH");
    },
    publishMenus() {
      return send(`/application/v7/applications/${encodeURIComponent(appId)}/publish`, {
        remark: "扫码接入 Autoloop，启用原生任务菜单",
        changelog: "新增任务进度与任务发布菜单",
        mobile_default_ability: "bot", pc_default_ability: "bot",
      }, "POST");
    },
    sendCard(chatId, card, uuid) {
      return send("/im/v1/messages?receive_id_type=chat_id", {
        receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card), uuid,
      });
    },
    sendCardToUser(openId, card, uuid) {
      return send("/im/v1/messages?receive_id_type=open_id", {
        receive_id: openId, msg_type: "interactive", content: JSON.stringify(card), uuid,
      });
    },
    reply(messageId, text, uuid, card) {
      return send(`/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
        msg_type: card ? "interactive" : "text", content: JSON.stringify(card || { text }), uuid,
      });
    },
    replyPost(messageId, post, uuid) {
      return send(`/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
        msg_type: "post", content: JSON.stringify(post), uuid,
      });
    },
    updateCard(messageId, card) {
      return send(`/im/v1/messages/${encodeURIComponent(messageId)}`, { content: JSON.stringify(card) }, "PATCH");
    },
    async downloadImage(messageId, key) {
      if (!validImageKey(key)) throw new Error("飞书图片编号无效。");
      const url = `${endpoint}/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=image`;
      const response = await exchange(url, undefined, await tokenForApp(), "GET");
      if (!response.ok || response.headers.get("content-type")?.includes("application/json")) {
        await readResult(response, false, downloadScope);
        throw new Error("飞书未返回图片。");
      }
      return boundedImage(response);
    },
    async downloadFile(messageId, key) {
      if (!validFileKey(key)) throw new Error("飞书文件编号无效。");
      const url = `${endpoint}/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=file`;
      const response = await exchange(url, undefined, await tokenForApp(), "GET");
      if (!response.ok || (!response.headers.has("content-disposition") && response.headers.get("content-type")?.includes("application/json"))) {
        await readResult(response, false, downloadScope);
        throw new Error("飞书未返回文件。");
      }
      return boundedMedia(response, maxFileBytes, () =>
        Object.assign(new Error("单个文件最多 20 MB。"), { code: "FEISHU_FILE_SIZE" }));
    },
    async uploadImage(bytes) {
      const type = imageType(bytes);
      const form = new FormData();
      form.set("image_type", "message");
      form.set("image", new Blob([bytes], { type }), `autoloop.${type.split("/")[1].replace("jpeg", "jpg")}`);
      const result = await request(endpoint + "/im/v1/images", form, await tokenForApp(), "POST", uploadScope);
      if (!validImageKey(result.data?.image_key)) throw new Error("飞书未返回上传图片的编号。");
      return result.data.image_key;
    },
    replyImage(messageId, imageKey, uuid) {
      return send(`/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
        msg_type: "image", content: JSON.stringify({ image_key: imageKey }), uuid,
      });
    },
  };
}

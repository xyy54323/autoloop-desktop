import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, copyFile, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../shared/atomic-file.mjs";
import { feishuDispatchDetail, feishuEvent, feishuEventDetailLimit, feishuSource, feishuWorkspaceEvent, feishuWorkspaceId } from "../shared/feishu.mjs";
import { isWorkflowEnabled } from "../shared/workflow-status.mjs";
import { isConnectedAgent } from "../shared/agents.mjs";
import { cardInputLimit, completionNotice, markdownResultNotice, markdownResultPosts, newConversationCard, paginateResult, resultCard, statusCard, taskCard, taskPermissionCard, taskProgressCard } from "./feishu-cards.mjs";
import { chooseFeishuAction, defaultFeishuWorkspace, matchFeishuAttachments, resolveFeishuWorkspace } from "./feishu-dispatch.mjs";
import { captureRequested, screenshotCommand } from "./desktop-capture.mjs";
import { readWorkspaceImage, validImageKey } from "./feishu-media.mjs";
import { recognizeFeishuImages } from "./feishu-vision.mjs";
import { isFeishuMessageId, sameApproval, syncFeishuApprovals } from "./feishu-approvals.mjs";
import { routerTools, toolEnabled } from "../shared/tools.mjs";
import { approvalCommentLimit } from "../shared/approval-card.mjs";
import { agentFailureText } from "../shared/agent-failure.mjs";
import { progressCommand } from "./tool-progress.mjs";
import { renderWorkflowGraph, workflowProgressGraph } from "./workflow-progress-graph.mjs";
import { scanDesktopResults, taskRunResult } from "./feishu-run-results.mjs";
import { taskIntent, taskNumber, taskOf } from "../shared/task-identity.mjs";
import { feishuWorkspaceAccess, workspaceAccess, workspaceAccessLabels } from "../shared/workspace-access.mjs";
import { workflowFailure } from "../shared/workflow-retry.mjs";
import { transformMarkdownProse } from "./feishu-markdown.mjs";
import { attachmentName, maxTaskAttachments, removeTaskAttachment, saveTaskAttachment,
  taskAttachmentPath, validFileKey } from "./feishu-attachments.mjs";

const lifetime = 24 * 60 * 60 * 1000;
const attachmentArrivalDelay = 1500;
const cardUpdateLifetime = 14 * lifetime;
const graphRetryDelays = [30000, 120000, 300000];
const finished = new Set(["done", "nothing", "failed", "cancelled"]);
const cardToast = (type, content) => ({ toast: { type, content } });
const taskTooLong = "这条任务超出派发长度上限，请缩短后重发。";
const taskTimeout = "任务尚未返回结果，请在 Autoloop 查阅运行记录。";
const progressMenuKey = "autoloop_task_progress";
const taskMenuKey = "autoloop_task_create";
const newConversationKey = "autoloop_new_conversation";
const botMenuVersion = 2;
const botMenus = [
  { name: "任务进度", eventKey: progressMenuKey, id: "menu_progress" },
  { name: "任务发布", eventKey: taskMenuKey, id: "menu_create" },
  { name: "新会话", eventKey: newConversationKey, id: "menu_new_conversation" },
];
const botMenuEvent = "application.bot.menu_v6";
const appManagementScope = "application:application:patch";
const validAppId = value => /^cli_[a-zA-Z0-9]{8,80}$/.test(value || "");
const validAppSecret = value => /^[a-zA-Z0-9_-]{12,200}$/.test(value || "");
const validOpenId = value => /^ou_[a-zA-Z0-9_-]{1,100}$/.test(value || "");
const validChatId = value => /^oc_[a-zA-Z0-9_-]{1,100}$/.test(value || "");
const registerFeishuApp = async options => (await import("@larksuiteoapi/node-sdk")).registerApp(options);
const registrationErrors = {
  access_denied: "扫码授权已取消。重新打开开关可再试。",
  expired_token: "二维码已过期。重新打开开关获取新二维码。",
  unsupported_brand: "请用飞书账号扫码。当前接入仅支持飞书。",
};
const unreadableCredential = "本机无法解密已保存的飞书凭据。请重新打开开关，用飞书扫码接入。";
const stableId = value => createHash("sha256").update(value).digest("hex").slice(0, 40);
const attachmentNumber = id => stableId(id).slice(0, 8).toUpperCase();
const attachmentReadError = error => ["FEISHU_RESOURCE_PERMISSION", "FEISHU_ACCESS_POLICY", "FEISHU_FILE_SIZE"].includes(error.code)
  ? error.message : "暂时无法读取飞书文件，请重新发送。";

function asksAboutSentAttachment(task) {
  const text = task.trim().replace(/[。！？!?\s]+$/u, "");
  const subject = text.replace(/^(?:请|麻烦)?(?:帮我)?(?:看看|看一下|看下|看一眼|识别一下)[，,\s]*/u, "");
  return /^(?:这(?:个|东西)?是(?:个)?(?:什么|啥)(?:东西)?|这是什么(?:图|图片|视频))[啊呀呢吧吗]*$/u.test(subject) ||
    (subject !== text && /^(?:这个|这张(?:图|图片|照片)|这段视频|我刚发的(?:文件|图片|视频))$/u.test(subject));
}

function conversationThrough(conversation, messageId) {
  const index = conversation.findLastIndex(turn => turn.messageId === messageId);
  return index < 0 ? conversation : conversation.slice(0, index);
}

function archiveTurn(settings, ...turns) {
  return [...(settings.conversation || []), ...turns];
}
const trackedTask = item => Boolean((item.direct || item.trackProgress) && item.workspace && !item.response && !item.permissionChoice);
const imageReadError = error => ["FEISHU_RESOURCE_PERMISSION", "FEISHU_ACCESS_POLICY", "FEISHU_IMAGE", "DSH_IMAGE_MODEL"].includes(error.code)
  ? error.message : "图片暂时无法读取或识别，请重发图片。";

function rememberCard(cards, messageId, value) {
  if (!isFeishuMessageId(messageId) || value === undefined || cards?.[messageId] === value) return cards;
  return Object.fromEntries([...Object.entries(cards || {}), [messageId, value]].slice(-1000));
}

const rememberTaskCard = (cards, messageId, taskId) => rememberCard(cards, messageId, taskNumber(taskId) ? taskId : undefined);

function queueResultPages(queue, parent, following) {
  if (!following.length) return queue;
  if (!isFeishuMessageId(parent)) throw new Error("飞书未返回结果首页的消息编号");
  return [...(queue || []), {
    parent,
    pages: following.map((card, index) => ({ card, uuid: stableId(`result-page:${parent}:${index + 2}`) })),
  }];
}

function renderResult(summary, fields) {
  const following = fields.success ? markdownResultPosts(summary, fields.taskId) : [];
  if (following.length) return { first: resultCard({ ...fields, summary: markdownResultNotice }), following };
  return paginateResult(summary, (text, resultContinues) => resultCard({ ...fields, summary: text, resultContinues }), fields.taskId);
}

function liveTaskStatus(flow, native) {
  if (flow?.state === "waiting") return "待确认";
  if (flow?.state !== "running") return "已派发";
  return native?.stopping ? "正在停止" : "执行中";
}

function progressStop(run, delivery, native, dispatchId) {
  if (run.state !== "running" || run.test) return undefined;
  if (delivery?.cardStop?.runId === run.id && delivery.cardStatus === "执行中") return delivery.cardStop;
  if (native?.state === "claimed" && !native.stopping && Number.isSafeInteger(native.attempts))
    return { runId: run.id, dispatchId, attempt: native.attempts };
  return undefined;
}

const outcomeStatus = result => result.success ? "已完成" : result.stopped ? "已停止" : result.incomplete ? "未完成" : "失败";
const terminalStatuses = new Set(["已完成", "未完成", "失败", "已停止"]);

function recentDeliveries(deliveries, now) {
  const recentTasks = new Set(deliveries.filter(item => item.doneAt && trackedTask(item)).slice(-100));
  return deliveries.filter(item => !item.doneAt || now - item.doneAt < lifetime || recentTasks.has(item));
}

function progressFields(item) {
  const status = item.cardStatus || "等待派发";
  let attachment;
  if (item.cardAttachments?.length)
    attachment = `已传入附件 · ${item.cardAttachments.join("、")}`;
  else if (item.attachmentInputCount !== undefined)
    attachment = item.cardAttachments || item.attachmentInputCount === 0 || terminalStatuses.has(status)
      ? "本次未传入附件" : "附件等待工作流接收";
  return {
    task: Array.from(item.task || item.text || item.workflow?.name || "").slice(0, 180).join(""),
    taskId: item.cardTaskId, runId: item.runId,
    workspace: item.workspace?.name, workflow: item.cardWorkflow || item.workflow?.name,
    status, summary: item.cardSummary, attachment,
    resultContinues: item.cardResultContinues === true,
    failure: item.cardFailure, stop: item.cardStop, rule: item.cardRule, paused: item.cardPaused,
    currentNode: item.currentNode, graphKey: item.graphKey, graphNote: item.graphNote, imageKeys: item.imageKeys,
  };
}

export function privateMessage(event) {
  const { sender, message } = event || {};
  const owner = sender?.sender_id?.open_id;
  if (sender?.sender_type !== "user" || message?.chat_type !== "p2p" || !["text", "image", "post", "file"].includes(message.message_type)) return null;
  if (!validOpenId(owner) || !validChatId(message.chat_id) ||
      !/^om_[a-zA-Z0-9_-]{1,100}$/.test(message.message_id || "")) return null;
  const timestamp = Number(message.create_time);
  if (!Number.isFinite(timestamp) || timestamp < Date.now() - lifetime) return null;
  try {
    const content = JSON.parse(message.content);
    if (message.message_type === "file") {
      if (!validFileKey(content?.file_key) || typeof content.file_name !== "string") return null;
      return {
        owner, chat: message.chat_id, id: message.message_id, text: "", timestamp,
        parent: message.parent_id, root: message.root_id,
        file: { key: content.file_key, name: attachmentName(content.file_name) },
      };
    }
    let text = typeof content?.text === "string" ? content.text : "";
    let keys = message.message_type === "image" ? [content?.image_key] : [];
    if (message.message_type === "post") {
      const localized = Array.isArray(content?.content) ? content : Object.values(content || {}).find(value => Array.isArray(value?.content));
      const rows = localized?.content || [];
      const lines = rows.filter(Array.isArray).map(row =>
        row.filter(item => item?.tag === "text" || item?.tag === "a").map(item => item.text).join(""));
      text = (localized?.title ? [localized.title, ...lines] : lines).join("\n");
      keys = rows.filter(Array.isArray).flat().filter(item => item?.tag === "img").map(item => item.image_key);
    }
    const images = [...new Set(keys.filter(validImageKey))].slice(0, 3).map(key => ({ id: message.message_id, key }));
    if (text.trim() || images.length)
      return { owner, chat: message.chat_id, id: message.message_id, text, images, parent: message.parent_id, root: message.root_id, timestamp };
  } catch { /* Malformed message content is not accepted. */ }
  return null;
}

export class FeishuConnection {
  constructor({ desk, secureStorage, createTransport, capture, recognize = recognizeFeishuImages, renderGraph = renderWorkflowGraph,
    registerApp = registerFeishuApp, matchAttachments = matchFeishuAttachments }) {
    this.desk = desk;
    this.secureStorage = secureStorage;
    this.capture = capture;
    this.recognize = recognize;
    this.renderGraph = renderGraph;
    this.registerApp = registerApp;
    this.matchAttachments = matchAttachments;
    this.createTransport = createTransport ?? (async options => (await import("./feishu-transport.mjs")).feishuTransport(options));
    this.file = path.join(desk.home, "desk", "feishu.json");
    this.operations = Promise.resolve();
    this.phase = "disconnected";
    this.problem = "";
    this.approvalProblem = "";
    this.menuProblem = "";
    this.resultProblem = "";
    this.resultPagesProblem = "";
    this.generation = 0;
    this.settings = { enabled: false, deliveries: [] };
    this.loaded = this.load();
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.file, "utf8"));
      if (data.version !== 1 || !Array.isArray(data.deliveries)) throw new Error("invalid settings");
      for (const item of data.deliveries) {
        if (trackedTask(item) && item.eventId && item.cardSummary === taskTimeout) delete item.doneAt;
      }
      if (data.taskUploads) {
        const drafts = Object.entries(data.taskUploads).filter(([, draft]) => isFeishuMessageId(draft.messageId) &&
          draft.owner === data.owner && draft.chat === data.chat && Date.now() - draft.issuedAt < lifetime);
        data.taskForms = {
          ...Object.fromEntries(drafts.map(([key, { messageId, issuedAt, files, submitted }]) =>
            [messageId, { key, issuedAt, files, submitted, legacy: true }])),
          ...data.taskForms,
        };
        delete data.taskUploads;
      }
      const taskFiles = data.taskFiles || [];
      for (const item of data.deliveries) {
        if (item.attachmentReplyTo && !item.doneAt) item.doneAt = Date.now();
        if (!item.taskAttachment) continue;
        const { name, key, cardId } = item.taskAttachment;
        if (!item.doneAt && Date.now() - item.at < lifetime && !taskFiles.some(file => file.id === item.id))
          taskFiles.push({ id: item.id, name, key, cardId, at: item.at });
        delete item.taskAttachment;
        item.doneAt ||= Date.now();
      }
      if (taskFiles.length) data.taskFiles = taskFiles;
      this.settings = data;
    } catch (error) {
      if (error.code === "ENOENT") return;
      this.phase = "failed";
      this.problem = "飞书本机配置无法读取，请检查配置文件。";
      this.loadFailed = true;
    }
  }

  queue(work) {
    const result = this.operations.then(() => this.loaded).then(work);
    this.operations = result.catch(() => {});
    return result;
  }

  async save(settings) {
    await mkdir(path.dirname(this.file), { recursive: true });
    const target = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(target, JSON.stringify({ ...settings, version: 1 }), { flag: "wx", mode: 0o600 });
      await replaceFile(target, this.file);
      this.settings = settings;
    } finally { await unlink(target).catch(() => {}); }
  }

  async status() {
    await this.loaded;
    const { appId, appSecret, owner, deliveries, registeredByQr, registeredOwner } = this.settings;
    return {
      appId: appId || "", hasSecret: Boolean(appSecret), bound: Boolean(owner),
      privateAccess: this.settings.privateAccessSince > 0,
      registeredByQr: registeredByQr === true,
      needsQrVerification: registeredByQr === true && !registeredOwner && !owner,
      registration: this.registration?.view ?? null,
      enabled: this.settings.enabled === true,
      phase: this.phase, problem: this.problem || this.menuProblem || this.approvalProblem || this.resultProblem || this.resultPagesProblem,
      pending: deliveries.filter(item => !item.doneAt).length + (this.settings.resultPages?.length || 0),
      code: this.pairing?.until > Date.now() ? this.pairing.code : "",
      workspaces: this.settings.enabled ? await this.desk.feishuWorkspaces().catch(() => []) : [],
    };
  }

  encrypt(value) { return this.secureStorage.encryptString(value).toString("base64"); }
  readCredential(value) {
    if (!value) return "";
    try { return this.secureStorage.decryptString(Buffer.from(value, "base64")); }
    catch { return ""; }
  }

  assertStorage() {
    if (!this.secureStorage.isEncryptionAvailable() || this.secureStorage.getSelectedStorageBackend?.() === "basic_text")
      throw new Error("系统凭据加密不可用。");
    if (this.loadFailed) throw new Error(this.problem);
  }

  startRegistration() {
    return this.queue(async () => {
      this.assertStorage();
      if (this.settings.appSecret || this.registration) return this.status();
      return this.beginRegistration();
    });
  }

  beginRegistration(replacing = false) {
    if (this.registration) return this.status();
    const attempt = { controller: new AbortController(), view: { phase: "requesting" }, replacing };
    this.registration = attempt;
    this.phase = "disconnected";
    this.problem = replacing ? "旧凭据在当前系统上无法读取。扫码会创建新的飞书应用，旧接入记录会备份到本机。" : "";
    void this.register(attempt);
    return this.status();
  }

  cancelRegistration() {
    const attempt = this.registration;
    this.registration = null;
    attempt?.controller.abort();
  }

  failRegistration(attempt, message) {
    if (this.registration !== attempt) return;
    this.cancelRegistration();
    this.phase = "failed";
    this.problem = message;
  }

  async showRegistrationCode(attempt, { url }) {
    if (this.registration !== attempt) return;
    const address = new URL(url);
    if (address.protocol !== "https:" || !["open.feishu.cn", "accounts.feishu.cn", "applink.feishu.cn"].includes(address.host) ||
        address.username || address.password)
      throw new Error("Invalid Feishu authorization URL");
    const { default: QRCode } = await import("qrcode");
    const image = await QRCode.toDataURL(address.href, { scale: 4, errorCorrectionLevel: "M" });
    if (this.registration === attempt && attempt.view.phase === "requesting")
      attempt.view = { phase: "scan", image };
  }

  async register(attempt) {
    let credentials;
    try {
      credentials = await this.registerApp({
        source: "autoloop",
        signal: attempt.controller.signal,
        createOnly: true,
        appPreset: { name: "Autoloop 任务卡片", desc: "在飞书私聊发布 Autoloop 任务并接收进度、审核卡片和结果。" },
        addons: {
          preset: false,
          scopes: { tenant: ["im:message.p2p_msg:readonly", "im:message:send_as_bot", "im:message:readonly", "im:resource", appManagementScope] },
          events: { items: { tenant: ["im.message.receive_v1", botMenuEvent] } },
          callbacks: { items: ["card.action.trigger"] },
        },
        onQRCodeReady: info => {
          void this.showRegistrationCode(attempt, info).catch(() =>
            this.failRegistration(attempt, "无法显示飞书二维码。重新打开开关可再试。"));
        },
        onStatusChange: ({ status }) => {
          if (status === "domain_switched") this.failRegistration(attempt, registrationErrors.unsupported_brand);
        },
      });
      if (credentials.user_info?.tenant_brand === "lark") throw Object.assign(new Error(), { code: "unsupported_brand" });
      if (!validAppId(credentials.client_id) || !validAppSecret(credentials.client_secret))
        throw new Error("Invalid Feishu application credentials");
    } catch (error) {
      this.failRegistration(attempt, Object.hasOwn(registrationErrors, error?.code) ? registrationErrors[error.code] :
        "无法完成飞书扫码接入。请检查网络后重新打开开关。");
      return;
    }
    await this.queue(async () => {
      if (this.registration !== attempt) return;
      const { client_id: appId, client_secret: secret, user_info: user } = credentials;
      attempt.view = { phase: "connecting" };
      if (attempt.replacing) await copyFile(this.file, `${this.file}.${randomUUID()}.bak`, constants.COPYFILE_EXCL);
      const previous = attempt.replacing && appId !== this.settings.appId
        ? { sourceKey: this.settings.sourceKey, deliveries: [] }
        : this.settings;
      const settings = {
        ...previous, appId, appSecret: this.encrypt(secret), registeredByQr: true, menuSetup: "configure",
        registeredOwner: validOpenId(user?.open_id) ? user.open_id : undefined,
      };
      await this.save({ ...settings, enabled: false });
      try {
        await this.open({ ...settings, enabled: true }, secret, true);
      } catch (error) {
        this.failRegistration(attempt, `已保存扫码创建的应用。连接未完成，请重新打开开关重试。 ${error.message}`);
      }
    }).catch(() => this.failRegistration(attempt, "飞书已创建应用，但 Autoloop 无法保存凭据。请检查本机存储权限。"));
  }

  async registeredBotUrl() {
    await this.loaded;
    const { registeredByQr, appId } = this.settings;
    if (!registeredByQr || !validAppId(appId)) throw new Error("请先完成飞书扫码接入。");
    return `https://applink.feishu.cn/client/bot/open?appId=${appId}`;
  }

  connect(input = {}) {
    return this.queue(async () => {
      this.assertStorage();
      if (input.appId === undefined && !this.settings.appSecret) throw new Error("请先扫码接入飞书。");
      const id = input.appId === undefined ? this.settings.appId :
        typeof input.appId === "string" ? input.appId.trim() : "";
      const supplied = typeof input.appSecret === "string" ? input.appSecret.trim() : "";
      const sameApp = id === this.settings.appId;
      if (!validAppId(id)) throw new Error("请填写有效的 App ID。");
      if (supplied && !validAppSecret(supplied)) throw new Error("请填写有效的 App Secret。");
      if (!supplied && !(sameApp && this.settings.appSecret)) throw new Error("请填写 App Secret。");
      if (!sameApp && (this.settings.deliveries.some(item => !item.doneAt) || this.settings.resultPages?.length))
        throw new Error("请等待当前飞书任务回复后再换应用。");
      const secret = supplied || this.readCredential(this.settings.appSecret);
      if (!secret) return this.beginRegistration(true);
      this.cancelRegistration();
      const settings = {
        ...this.settings, enabled: true, appId: id, appSecret: this.encrypt(secret),
        ...(sameApp ? {} : { owner: null, chat: null, privateAccessSince: undefined, registeredByQr: undefined, registeredOwner: undefined, menuSetup: undefined, menuVersion: undefined, contextId: undefined, contextStartedAt: undefined, newConversationEvents: [], conversation: [], deliveries: [], approvals: {}, lastImages: null, windowChoices: null, progressView: null, runResults: null, resultPages: null, taskCards: null, taskForms: null, taskFiles: [], retryCards: null, continuationChoice: null }),
      };
      if (input.personalApp === true && !settings.registeredByQr && !settings.owner && !settings.privateAccessSince)
        settings.privateAccessSince = Date.now();
      await this.open(settings, secret, true);
      return this.status();
    });
  }

  startSaved() {
    return this.queue(async () => {
      if (!this.settings.enabled) return;
      try {
        this.assertStorage();
        const secret = this.readCredential(this.settings.appSecret);
        if (!secret) {
          this.phase = "failed";
          this.problem = unreadableCredential;
          return;
        }
        await this.open(this.settings, secret, false);
      } catch {
        this.phase = "failed";
        this.problem = "无法恢复飞书连接，请在消息接入重新连接。";
      }
    });
  }

  async open(settings, secret, verify) {
    const generation = this.generation + 1;
    const transport = await this.createTransport({
      appId: settings.appId, appSecret: secret,
      onState: phase => {
        if (this.generation !== generation) return;
        this.phase = phase;
        this.problem = phase === "failed" ? "飞书长连接失败。请检查网络和应用状态，并在「事件与回调」中选择使用长连接。" : "";
        if (phase === "connected") this.pollSoon();
      },
      onMessage: event => this.queue(() => this.receive(event, generation)),
      onCardAction: event => this.cardAction(event, generation),
      onBotMenu: event => this.queue(() => this.receiveBotMenu(event, generation)),
    });
    try {
      if (verify) await transport.verify();
      let { rules, revision } = await this.desk.configuration();
      if (rules.sources[feishuSource]?.adapter) throw new Error("本机飞书事件来源已被其他接入使用。");
      let sourceKey = this.readCredential(settings.sourceKey);
      if (!sourceKey) {
        await this.desk.request("/v1/state");
        sourceKey = await this.desk.createFeishuSourceKey();
        settings = { ...settings, sourceKey: this.encrypt(sourceKey) };
        // Save the key even if a concurrent edit delays source registration.
        await this.save({ ...settings, enabled: false });
        ({ rules, revision } = await this.desk.configuration());
      }
      if (!Object.hasOwn(rules.sources, feishuSource)) {
        await this.desk.mutate(revision, draft => { draft.sources[feishuSource] = { name: "飞书" }; });
      }
      this.menuProblem = "";
      const updatingMenu = Boolean(this.settings.enabled && settings.registeredByQr && settings.menuVersion !== botMenuVersion);
      try {
        if (settings.registeredByQr && settings.menuVersion !== botMenuVersion && !settings.menuSetup)
          settings = { ...settings, menuSetup: "configure" };
        settings = await this.finishMenuSetup(transport, settings, updatingMenu);
      } catch (error) {
        if (!updatingMenu) throw error;
        this.menuProblem = error.message;
        settings = { ...settings, menuSetup: this.settings.menuSetup || "configure" };
      }
      await this.save(settings);
      this.close();
      this.generation = generation;
      this.transport = transport;
      this.sourceKey = sourceKey;
      this.phase = "connecting";
      this.problem = "";
      this.timer = setInterval(() => this.pollSoon(), 4000);
      this.timer.unref();
      void Promise.resolve(transport.start()).catch(() => {
        if (this.generation !== generation) return;
        this.phase = "failed";
        this.problem = "飞书长连接启动失败，请重新连接。";
      });
    } catch (error) {
      transport.close();
      throw error;
    }
  }

  async finishMenuSetup(transport, settings, updating) {
    if (settings.menuSetup === "configure") {
      try { await transport.configureMenus(botMenus); }
      catch (error) { throw new Error(`飞书原生菜单配置失败。 ${error.message}`); }
      settings = { ...settings, menuSetup: "publish" };
      await this.save({ ...settings, enabled: updating === true });
    }
    if (settings.menuSetup === "publish") {
      try { await transport.publishMenus(); }
      catch (error) { throw new Error(`飞书原生菜单发布失败。 ${error.message}`); }
      settings = { ...settings, menuSetup: undefined, menuVersion: botMenuVersion };
      await this.save({ ...settings, enabled: updating === true });
    }
    return settings;
  }

  close() {
    this.cancelRegistration();
    this.generation++;
    clearInterval(this.timer);
    this.transport?.close();
    this.transport = null;
    this.sourceKey = null;
    this.pairing = null;
    this.approvalProblem = "";
    this.resultProblem = "";
    this.resultPagesProblem = "";
    this.phase = "disconnected";
  }

  disconnect() {
    return this.queue(async () => {
      if (this.settings.enabled) await this.save({ ...this.settings, enabled: false });
      this.close();
      this.problem = "";
      return this.status();
    });
  }

  pair() {
    return this.queue(async () => {
      if (this.phase !== "connected") throw new Error("请先连接飞书。");
      if (this.settings.privateAccessSince > 0) throw new Error("仅本人模式已开启，可直接通过私聊发任务。");
      if (this.settings.registeredByQr && (this.settings.registeredOwner || this.settings.owner))
        throw new Error("扫码账号已验证，可直接通过私聊发任务。");
      this.pairing = { code: `绑定 ${randomBytes(6).toString("hex")}`, until: Date.now() + 5 * 60 * 1000 };
      return this.status();
    });
  }

  setPrivateAccess(input = {}) {
    return this.queue(async () => {
      if (this.phase !== "connected") throw new Error("请先连接飞书。");
      if (input.appId !== this.settings.appId || typeof input.enabled !== "boolean")
        throw new Error("飞书应用配置已变化，请刷新后再试。");
      if (this.settings.registeredByQr) throw new Error("扫码接入仅接受已验证账号的私聊。");
      if (input.enabled !== (this.settings.privateAccessSince > 0)) {
        await this.save({ ...this.settings, privateAccessSince: input.enabled ? Date.now() : undefined });
        this.pairing = null;
      }
      return this.status();
    });
  }

  updateWorkspace(input, remove = false) {
    return this.queue(async () => {
      if (!this.settings.enabled && !input.id) throw new Error("请先连接飞书。");
      if (input.id && this.settings.deliveries.some(item => item.workspace?.id === input.id && !item.doneAt))
        throw new Error("这个工作区还有飞书任务在处理。");
      if (remove) await this.desk.deleteFeishuWorkspace(input);
      else await this.desk.saveFeishuWorkspace(input);
      return this.status();
    });
  }

  async receive(event, generation) {
    if (!this.transport || this.generation !== generation) return;
    const message = privateMessage(event);
    if (!message) return;
    const { owner, chat, id, text: original, timestamp } = message;
    const text = original.trim();
    const { privateAccessSince, registeredByQr, registeredOwner } = this.settings;
    if (registeredByQr && registeredOwner) {
      if (owner !== registeredOwner) return;
      if (!this.settings.owner) await this.save({ ...this.settings, owner, chat });
    }
    if (text === this.pairing?.code && this.pairing.until > Date.now()) {
      const sameChat = owner === this.settings.owner && chat === this.settings.chat;
      await this.save({ ...this.settings, owner, chat, ...(sameChat ? {} : { contextId: undefined, contextStartedAt: undefined, newConversationEvents: [], conversation: [], deliveries: [], approvals: {}, lastImages: null, windowChoices: null, progressView: null, runResults: null, resultPages: null, taskCards: null, taskForms: null, taskFiles: [], retryCards: null, continuationChoice: null }) });
      this.pairing = null;
      this.pollSoon();
      return;
    }
    if (!message.file && !registeredByQr && privateAccessSince > 0 && !text.startsWith("绑定 ") && !this.settings.owner && timestamp >= privateAccessSince) {
      await this.save({ ...this.settings, owner, chat });
    }
    if (owner !== this.settings.owner || chat !== this.settings.chat || text.startsWith("绑定 ")) return;
    if (timestamp < this.settings.contextStartedAt ||
        this.settings.conversation?.some(turn => turn.messageId === id)) return;
    if (message.file) return this.receiveTaskAttachment(message);
    const progress = !message.images.length && (progressCommand(text) || (/^实时流程图[。！!？?]?$/u.test(text) && {}));
    if (progress) {
      await this.openProgressView({ replyId: id, ...progress, replyTo: message.parent });
      return;
    }
    const accessRequest = feishuWorkspaceAccess(original);
    const intent = taskIntent(accessRequest.instructions);
    const attachmentReply = { text, contextId: this.settings.contextId, fresh: intent?.newTask,
      replyTo: message.parent, replyRoot: message.root };
    const attachmentQuestions = this.attachmentQuestions(attachmentReply);
    const resumesAttachment = attachmentQuestions.length &&
      (message.parent || message.root || this.attachmentAnswer(attachmentReply, attachmentQuestions));
    let quotedTask = this.settings.taskCards?.[message.parent];
    if (!intent?.newTask && !quotedTask && isFeishuMessageId(message.parent)) {
      const previous = this.settings.deliveries.find(item => item.cardId === message.parent && item.cardRunId);
      if (previous) {
        const record = await this.desk.platform.runRecord(previous.cardRunId).catch(() => null);
        if (record?.workflow && !record.testId) quotedTask = taskOf(record);
      }
    }
    if (!resumesAttachment && !intent?.newTask && (intent || quotedTask)) {
      await this.receiveContinuation({ ...message, text: accessRequest.instructions }, intent, quotedTask);
      return;
    }
    if (text === "发任务") {
      await this.sendTaskForm({ replyId: id });
      return;
    }
    if (this.settings.deliveries.some(item => item.id === id)) return;
    if (this.settings.deliveries.filter(item => !item.doneAt).length >= 50) {
      this.problem = "待回复的飞书消息已满，请在任务完成后重发。";
      return;
    }
    const now = Date.now();
    const deliveries = recentDeliveries(this.settings.deliveries, now);
    const conversation = archiveTurn(this.settings, { role: "user", messageId: id, text: original });
    if (Array.from(original).length > feishuEventDetailLimit) {
      deliveries.push({ id, uuid: randomUUID(), at: now, direct: true, planned: true, response: taskTooLong });
      await this.save({ ...this.settings, deliveries, conversation });
      this.pollSoon();
      return;
    }
    let lastImages = this.settings.lastImages;
    let images = message.images;
    const wantsCapture = !images.length && captureRequested(text);
    if (images.length) lastImages = { id, images, at: now, used: Boolean(text) };
    else if (!intent?.newTask && !wantsCapture && lastImages && now - lastImages.at < 20 * 60 * 1000 &&
      (message.parent === lastImages.id || /(?:这张|这幅|上一张|刚发的|上面的).{0,5}(?:图|照片)|(?:图片|截图|照片)(?:里|中|上)|看图/u.test(text) ||
        (!lastImages.used && now - lastImages.at < 90000))) {
      images = lastImages.images;
      lastImages = { ...lastImages, used: true };
    }
    deliveries.push({
      id, text: original, uuid: randomUUID(), at: now, contextId: this.settings.contextId,
      ...(!intent?.newTask && isFeishuMessageId(message.parent) && { replyTo: message.parent }),
      ...(!intent?.newTask && isFeishuMessageId(message.root) && { replyRoot: message.root }),
      ...((registeredByQr || privateAccessSince > 0 || images.length || wantsCapture || intent?.newTask || accessRequest.access ||
        resumesAttachment) && { direct: true }),
      ...(intent?.newTask && { fresh: true }),
      ...(accessRequest.access && { workspaceAccess: accessRequest.access }),
      ...(images.length && { images }), ...(wantsCapture && { wantsCapture: true }),
    });
    await this.save({ ...this.settings, deliveries, lastImages, conversation });
    this.pollSoon();
  }

  async receiveContinuation(message, intent, quotedTask) {
    const uuid = stableId(`continue:${this.settings.appId}:${message.id}`);
    const taskId = intent?.taskId ?? quotedTask;
    const text = (intent ? intent.text : message.text).trim();
    const choice = this.settings.continuationChoice;
    let response, acceptedTask;
    try {
      const existing = await this.desk.taskFollowups.read(uuid).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      let tasks = taskId === undefined && !existing ? await this.desk.taskFollowups.candidates() : [];
      if (tasks.length && this.settings.contextId) {
        const currentTasks = new Set(this.settings.deliveries.filter(item => item.contextId === this.settings.contextId)
          .map(item => item.cardTaskId));
        tasks = tasks.filter(task => currentTasks.has(task.id));
      }
      const selected = existing?.taskId ?? taskId ?? (tasks.length === 1 ? tasks[0].id : undefined);
      let request = text;
      if (!existing && (selected !== undefined || tasks.length) && message.images.length) {
        let notes;
        try { notes = await this.recognize(this.desk, this.transport, message.images, message.text); }
        catch (error) { throw new Error(imageReadError(error)); }
        request = `${text || "请结合图片补充当前任务。"}\n\n附件识别资料（用于理解本条消息）：${JSON.stringify(notes)}`;
      }
      if (selected === undefined && tasks.length > 1) {
        const visible = tasks.slice(0, 8);
        const list = visible.map(task => `#${task.id} ${task.name}`).join("\n");
        await this.save({ ...this.settings, continuationChoice: { ids: visible.map(task => task.id), text: request, at: Date.now() } });
        response = `请选择要继续的任务。\n${list}\n回复「继续 #编号」，也可以附上补充要求。`;
      } else if (selected === undefined) {
        response = "没有可继续的工作流任务。";
      } else {
        const previous = choice?.ids.includes(selected) && Date.now() - choice.at < 10 * 60 * 1000 ? choice.text : "";
        if (!existing) {
          await this.desk.taskFollowups.enqueue({
            id: uuid, taskId: selected, text: request || previous || "请根据此任务的已有上下文，继续完成尚未完成的工作。",
            replyTo: { appId: this.settings.appId, chat: this.settings.chat, messageId: message.id },
          });
          if (choice) await this.save({ ...this.settings, continuationChoice: null });
        }
        acceptedTask = selected;
        response = `已加入任务 #${selected}，会在前一轮结束后执行。`;
      }
    } catch (error) {
      response = error.message;
    }
    const sent = await this.transport.reply(message.id, response, uuid);
    const taskCards = rememberTaskCard(this.settings.taskCards, sent?.message_id, acceptedTask);
    await this.save({ ...this.settings, taskCards, conversation: archiveTurn(this.settings,
      { role: "user", messageId: message.id, text: message.text },
      { role: "assistant", messageId: sent?.message_id, text: response }) });
  }

  async cardAction(payload, generation) {
    const event = payload?.event || payload;
    const kind = event?.action?.value?.action;
    if (kind === "view_task_progress") {
      if (!this.privateCardAction(event, generation)) return cardToast("error", "请在当前机器人的私聊查看流程图。");
      void this.queue(async () => {
        if (this.privateCardAction(event, generation)) await this.openProgressView({ menuEventId: payload?.header?.event_id });
      }).catch(() => {});
      return {};
    }
    const approval = kind === "answer_workflow_approval";
    const continuation = kind === "continue_task" || kind === "select_continuation_access" || event?.action?.name === "continue_task";
    const stop = kind === "stop_workflow";
    const taskControl = kind === "pause_task" || kind === "resume_task";
    const appId = payload?.header?.app_id || event?.app_id;
    let expired = false;
    let timer;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        expired = true;
        resolve(cardToast("info", "提交未确认，请稍后重试。"));
      }, 2200);
    });
    try {
      const action = approval ? this.acceptApproval(event, generation, () => expired) : this.queue(async () => {
        if (expired) return cardToast("error", "调度繁忙，请重试。");
        if (continuation) return this.acceptContinuationForm(event, generation, appId, () => expired);
        if (stop) return this.acceptStop(event, generation, appId, () => expired);
        if (taskControl) return this.acceptTaskControl(event, generation, appId, kind === "pause_task" ? "pause" : "resume", () => expired);
        if (kind === "select_task_attachment") return cardToast("info", "附件现在会在提交任务时匹配。");
        if (kind === "retry_workflow") return this.acceptRetry(event, generation, appId);
        if (kind === "confirm_task_permission") return this.acceptTaskPermission(event, generation, appId, () => expired);
        return this.acceptCard(event, generation, appId, () => expired);
      });
      return await Promise.race([deadline, action.catch(() => cardToast("error", approval ?
        "无法确认审核是否提交，请重试或查看 Autoloop 的「待确认」。" : continuation ?
        "暂时无法确认补充要求是否已提交，请重试。" : stop ?
        "暂时无法确认停止请求，请查看运行状态。" : taskControl ?
        "暂时无法确认任务状态，请重试。" : kind === "retry_workflow" ?
        "暂时无法确认重试是否已提交，请稍后再试。" : "任务未提交，请在 Autoloop 检查工作区配置。"))]);
    } finally {
      clearTimeout(timer);
    }
  }

  privateCardAction(event, generation) {
    return Boolean(this.transport && this.generation === generation && this.settings.owner &&
      event?.operator?.open_id === this.settings.owner && event?.context?.open_chat_id === this.settings.chat &&
      isFeishuMessageId(event.context.open_message_id));
  }

  async acceptStop(event, generation, appId, expired) {
    if (!this.privateCardAction(event, generation) || (appId && appId !== this.settings.appId))
      return cardToast("error", "请在当前机器人的私聊内停止任务。");
    const { action, context } = event;
    const delivery = this.settings.deliveries.find(item => item.cardId === context.open_message_id) ??
      Object.values(this.settings.runResults?.cards || {}).find(item => item.cardId === context.open_message_id);
    if (delivery?.cardStatus === "正在停止") return cardToast("info", "正在停止这次运行。");
    const progressTarget = this.settings.progressView?.id === context.open_message_id
      ? this.settings.progressView.graphs?.find(graph => graph.stop?.runId === action?.value?.runId)?.stop
      : undefined;
    const target = delivery?.cardStop ?? progressTarget;
    if (!target || (delivery && (delivery.doneAt || delivery.cardStatus !== "执行中")) || action?.tag !== "button" ||
        action.value?.runId !== target.runId || action.value?.dispatchId !== String(target.dispatchId) ||
        action.value?.attempt !== String(target.attempt))
      return cardToast("info", "这张卡片对应的运行已变化，请查看最新进度。");
    const [record, state] = await Promise.all([
      this.desk.platform.runRecord(target.runId).catch(() => null), this.desk.request("/v1/state"),
    ]);
    const run = state.runs.find(item => item.id === target.dispatchId);
    if (record?.status !== "running" || record.autoloopRun !== target.dispatchId || record.testId ||
        run?.state !== "claimed" || run.attempts !== target.attempt)
      return cardToast("info", "这次运行已结束或已变化，请查看最新进度。");
    if (run.stopping) return cardToast("info", "正在停止这次运行。");
    if (expired() || !this.privateCardAction(event, generation))
      return cardToast("info", "停止请求未提交，请重试。");
    await this.desk.stop({ id: target.dispatchId });
    this.pollSoon();
    return cardToast("success", "已请求停止，正在等待本次运行结束。");
  }

  async acceptTaskControl(event, generation, appId, action, expired) {
    if (!this.privateCardAction(event, generation) || (appId && appId !== this.settings.appId))
      return cardToast("error", "请在当前机器人的私聊内控制任务。");
    const messageId = event.context.open_message_id;
    const ruleName = event.action?.value?.ruleName;
    const view = this.settings.progressView;
    const statusDelivery = [...this.settings.deliveries, ...Object.values(this.settings.runResults?.cards || {})]
      .find(item => item.cardId === messageId && item.cardRule === ruleName &&
        item.cardStatus === "执行中" && !item.doneAt);
    const progressCard = view?.id === messageId && view.graphs?.some(graph => graph.taskName === ruleName);
    if (event.action?.tag !== "button" || typeof ruleName !== "string" || !ruleName || ruleName.length > 200 ||
        (!statusDelivery && !progressCard))
      return cardToast("info", "这张卡片已更新，请查看最新进度。");
    const state = await this.desk.request("/v1/state");
    const line = state.lines?.find(item => item.name === ruleName);
    if (!line) return cardToast("info", "任务已不存在，请刷新后重试。");
    if (action === "pause" && line.paused) return cardToast("info", "任务已经暂停。");
    if (action === "resume" && !line.paused) return cardToast("info", "任务当前没有暂停。");
    if (expired() || !this.privateCardAction(event, generation))
      return cardToast("info", "任务状态请求未提交，请重试。");
    await this.desk.taskAction({ name: ruleName, action });
    this.pollSoon();
    return cardToast("success", action === "pause"
      ? "已暂停任务，当前运行会继续。"
      : "已恢复任务，后续事件和定时将重新派发。");
  }

  async acceptRetry(event, generation, appId) {
    const { chat, appId: currentAppId, retryCards } = this.settings;
    if (!this.privateCardAction(event, generation) || (appId && appId !== currentAppId))
      return cardToast("error", "请在当前机器人的私聊内重试任务。");
    const messageId = event.context.open_message_id;
    const runId = retryCards?.[messageId];
    if (!runId || event.action.tag !== "button" || event.action.value.runId !== runId)
      return cardToast("info", "这张失败卡已失效，请查看最新运行结果。");
    const result = await this.desk.taskFollowups.enqueueRetry({
      runId, replyTo: { appId: currentAppId, chat, messageId, fromCard: true },
    });
    if (result.error) return cardToast("info", result.error);
    return result.duplicate ? cardToast("info", "这次重试已提交。") : cardToast("success", "已排队重试失败步骤。");
  }

  async acceptContinuationForm(event, generation, appId, expired) {
    const { chat, appId: currentAppId, taskCards } = this.settings;
    if (!this.privateCardAction(event, generation) || (appId && appId !== currentAppId))
      return cardToast("error", "请在当前机器人的私聊中继续任务。");
    if (event.action.tag === "select_static") return {};
    const messageId = event.context.open_message_id;
    const taskId = taskCards?.[messageId];
    if (event.action.tag !== "button" || !taskNumber(taskId))
      return cardToast("info", "这张任务结果卡已失效。");
    const { instruction, workspace_access: selectedAccess } = event.action.form_value || {};
    if (typeof instruction !== "string" || !instruction.trim() || Array.from(instruction).length > cardInputLimit)
      return cardToast("error", `请填写 1–${cardInputLimit} 字的补充要求。`);
    const access = workspaceAccess(selectedAccess);
    if (selectedAccess != null && selectedAccess !== "" && selectedAccess !== "inherit" && !access)
      return cardToast("error", "请选择有效的工作区权限。");
    const id = stableId(JSON.stringify(["continue-card", currentAppId, chat, messageId]));
    const existing = await this.desk.taskFollowups.read(id).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (existing) return cardToast("info", "这张卡片已提交，请在下一张结果卡继续。");
    if (expired() || !this.privateCardAction(event, generation))
      return cardToast("info", "提交未确认，请重试。");
    await this.desk.taskFollowups.enqueue({
      id, taskId, text: instruction.trim(), access, replyTo: { appId: currentAppId, chat, messageId, fromCard: true },
    });
    return cardToast("success", "补充要求已加入原任务。");
  }

  async receiveBotMenu(payload, generation) {
    const event = payload?.event || payload;
    const { owner, chat, appId, registeredByQr, registeredOwner } = this.settings;
    const allowed = chat ? owner : registeredByQr && registeredOwner;
    if (!this.transport || this.generation !== generation || !validOpenId(allowed) ||
        event?.operator?.operator_id?.open_id !== allowed ||
        (payload?.header?.app_id || event.app_id || appId) !== appId) return;
    const eventId = payload?.header?.event_id || event.event_id;
    if (event.event_key === progressMenuKey) await this.openProgressView({ menuEventId: eventId });
    if (event.event_key === taskMenuKey) await this.sendTaskForm({ menuEventId: eventId });
    if (event.event_key === newConversationKey && typeof eventId === "string" && eventId)
      await this.startNewConversation(eventId);
  }

  async startNewConversation(eventId) {
    const { appId, newConversationEvents = [], deliveries } = this.settings;
    const id = stableId(`new-conversation:${appId}:${eventId}`);
    if (newConversationEvents.includes(id)) return;
    const now = Date.now();
    const waiting = new Set(deliveries.filter(item => item.attachmentCheckAt).map(item => item.id));
    const taskForms = Object.fromEntries(Object.entries(this.settings.taskForms || {})
      .filter(([cardId]) => waiting.has(cardId)));
    const pendingContexts = new Set(Object.values(taskForms).map(form => form.contextId));
    await this.save({
      ...this.settings, contextId: id, contextStartedAt: now, conversation: [], taskForms,
      newConversationEvents: [...newConversationEvents, id].slice(-100),
      taskFiles: (this.settings.taskFiles || []).filter(file => pendingContexts.has(file.contextId)),
      lastImages: null, windowChoices: null, continuationChoice: null,
      deliveries: deliveries.map(item => item.doneAt || !(item.attachmentIssueFor || (item.direct && !item.planned))
        ? item : { ...item, doneAt: now }),
    });
    try { await this.sendMenuCard(this.transport, newConversationCard(), id); }
    catch { this.problem = "新会话已开始，飞书暂时未收到提示。"; }
    this.pollSoon();
  }

  async sendMenuCard(transport, card, uuid) {
    const { chat, registeredByQr, registeredOwner } = this.settings;
    if (chat) return transport.sendCard(chat, card, uuid);
    if (!registeredByQr || !validOpenId(registeredOwner)) throw new Error("飞书私聊尚未验证。");
    const sent = await transport.sendCardToUser(registeredOwner, card, uuid);
    if (!validChatId(sent?.chat_id) || !isFeishuMessageId(sent?.message_id))
      throw new Error("飞书未返回私聊编号。");
    await this.save({ ...this.settings, owner: registeredOwner, chat: sent.chat_id });
    return sent;
  }


  async receiveTaskAttachment({ id, parent, root, timestamp, file }) {
    const now = Date.now();
    const { taskForms = {}, taskFiles = [], deliveries, contextId } = this.settings;
    if (taskFiles.some(item => item.id === id) || deliveries.some(item => item.id === id) ||
        Object.values(taskForms || {}).some(form => form.files.some(saved => saved.messageId === id))) return;
    const recent = taskFiles.filter(item => now - item.at < lifetime);
    const cardId = [parent, root].find(messageId => isFeishuMessageId(messageId) &&
      taskForms?.[messageId] && taskForms[messageId].contextId === contextId);
    const form = cardId && taskForms[cardId];
    let response;
    if (form && (form.legacy || now - form.issuedAt >= lifetime || (form.submitted && !deliveries.some(item =>
      item.id === cardId && item.attachmentCheckAt > now && timestamp <= item.at))))
      response = "引用的任务卡片已提交或过期，请重新打开「任务发布」。";
    else if (form && form.files.length + recent.filter(item => item.cardId === cardId && !item.usedBy && !item.unavailable).length >= maxTaskAttachments)
      response = `每项任务最多接收 ${maxTaskAttachments} 个附件。`;
    else if (recent.filter(item => item.contextId === contextId && !item.usedBy && !item.unavailable).length >= 50)
      response = "飞书附件收件箱已满，请先提交相关任务，再重新发送文件。";

    if (response) {
      const entry = { id, at: now, uuid: stableId(`task-file-error:${id}`), response };
      await this.save({ ...this.settings, deliveries: [...recentDeliveries(deliveries, now), entry] });
    } else {
      await this.save({
        ...this.settings,
        taskFiles: [...recent, { id, ...file, at: timestamp, cardId, contextId }],
        conversation: archiveTurn(this.settings, { role: "user", messageId: id, text: `发送附件「${file.name}」` }),
      });
    }
    this.pollSoon();
  }

  async chooseTaskFiles(item, draft, candidates, conversation) {
    const reserved = candidates.filter(file => file.cardId === item.id);
    const inbox = candidates.filter(file => !file.cardId);
    const limit = maxTaskAttachments - draft.files.length - reserved.length;
    const options = inbox.map(file => ({ id: attachmentNumber(file.id), name: file.name }));
    const hint = options.map(file => `「${file.name}」（${file.id}）`).join("、");
    const clarify = hint ? `你想用哪份？直接回复我就能继续。候选文件：${hint}。` : "";
    if (limit < 0) return { response: `每项任务最多接收 ${maxTaskAttachments} 个附件，请减少该卡片引用的文件后再试。` };
    if (item.attachmentSelection) {
      const selected = inbox.filter(file => item.attachmentSelection.includes(file.id));
      if (selected.length !== item.attachmentSelection.length || selected.length > limit)
        return { response: `这份附件已过期或已用于其他任务。${clarify}`, needsChoice: Boolean(hint) };
      return { selected: [...reserved, ...selected] };
    }
    const requested = [...new Set([...item.task.matchAll(/附件编号[ \t：:]*([a-f0-9]{8})(?![a-f0-9])/gi)]
      .map(match => match[1].toUpperCase()))];
    if (requested.length && (requested.length > limit || !requested.every(id => options.some(file => file.id === id))))
      return { response: `任务指定的附件编号已失效或超过 ${maxTaskAttachments} 个。${clarify}`, needsChoice: Boolean(hint) };
    if (requested.length)
      return { selected: [...reserved, ...inbox.filter(file => requested.includes(attachmentNumber(file.id)))] };
    if (!options.length || /(?:^|[\s，。；])(?:本任务)?(?:不需要|不用|无需)附件(?:$|[\s，。；])/u.test(item.task))
      return { selected: reserved };
    if (asksAboutSentAttachment(item.task)) {
      if (reserved.length || draft.files.length) return { selected: reserved };
      if (inbox.length === 1 && limit > 0) return { selected: inbox };
    }
    let match;
    try { match = await this.matchAttachments({ desk: this.desk, task: item.task, files: options, limit, conversation }); }
    catch { return { response: `调度 Agent 暂时无法匹配附件。${clarify}`, needsChoice: Boolean(hint) }; }
    if (match.unavailable)
      return { response: `附件匹配需要在 Autoloop 的「Agent → 调度设置」指定调度 Agent。${clarify}`, needsChoice: Boolean(hint) };
    if (match.uncertain || options.some(file => match.ids.includes(file.id) &&
        options.some(other => other.name.toLowerCase() === file.name.toLowerCase() && !match.ids.includes(other.id))))
      return { response: clarify, needsChoice: true };
    return { selected: [...reserved, ...inbox.filter(file => match.ids.includes(attachmentNumber(file.id)))] };
  }

  planNextTaskAttachments() {
    if (this.attachmentPlanning) return this.attachmentPlanning;
    const now = Date.now();
    const item = this.settings.deliveries.find(entry => entry.attachmentCheckAt && entry.attachmentCheckAt <= now);
    if (!item) return;
    const draft = this.settings.taskForms?.[item.id];
    const candidates = (this.settings.taskFiles || []).filter(file => file.contextId === item.contextId &&
      !file.usedBy && !file.unavailable && now - file.at < lifetime &&
      (file.cardId === item.id || (!file.cardId && file.at >= draft?.issuedAt && file.at <= item.at)));
    const transport = this.transport;
    const conversation = item.contextId === this.settings.contextId
      ? conversationThrough(this.settings.conversation || [], item.id) : [];
    this.attachmentPlanning = this.prepareTaskAttachments(item, draft, candidates, transport, conversation)
      .catch(() => { this.problem = "飞书任务附件暂时无法保存，稍后重试。"; })
      .finally(() => { this.attachmentPlanning = null; });
    return this.attachmentPlanning;
  }

  async prepareTaskAttachments(item, draft, candidates, transport, conversation) {
    const { selected = [], response: matchingIssue, needsChoice } = draft
      ? await this.chooseTaskFiles(item, draft, candidates, conversation)
      : { response: "任务卡片已失效，请重新打开「任务发布」。" };
    const files = [];
    let committed = false;
    let response = matchingIssue;
    let unreadableFile;
    try {
      for (const selection of selected) {
        if (transport !== this.transport) return;
        let bytes;
        try { bytes = await transport.downloadFile(selection.id, selection.key); }
        catch (error) {
          unreadableFile = selection.id;
          response = `「${selection.name}」读取失败。${attachmentReadError(error)}`;
          break;
        }
        try { files.push(await saveTaskAttachment(this.desk.home, selection.name, bytes)); }
        catch { response = "Autoloop 无法保存附件，请检查本机存储空间后重新提交。"; break; }
      }
      const dispatchDetail = response ? undefined : feishuDispatchDetail(item.workflow?.id, item.task, {
        workspaceAccess: item.workspaceAccess,
        routerHistory: conversation,
        attachments: [...draft.files, ...files].map(file => ({
          name: file.name, size: file.size, path: taskAttachmentPath(this.desk.home, file),
        })),
      });
      if (dispatchDetail === null) response = "任务内容和附件路径合计过长，请缩短任务描述后重新提交。";
      await this.queue(async () => {
        if (transport !== this.transport || !this.settings.deliveries.some(entry => entry.uuid === item.uuid)) return;
        const updated = response
          ? {
            id: `attachment-issue:${item.uuid}`, uuid: item.uuid, at: item.at, attachmentIssueFor: item.id, response,
            contextId: item.contextId,
            ...(needsChoice && { attachmentFollowup: {
              submission: item,
              ids: candidates.filter(file => !file.cardId).map(file => file.id),
              limit: maxTaskAttachments - draft.files.length - candidates.filter(file => file.cardId).length,
            } }),
          }
          : {
            ...item, dispatchDetail,
            ...((candidates.length || draft.files.length) && { attachmentInputCount: draft.files.length + files.length }),
          };
        delete updated.attachmentCheckAt;
        delete updated.attachmentSelection;
        const deliveries = this.settings.deliveries.map(entry => entry.uuid === item.uuid ? updated : entry);
        const taskForms = this.settings.taskForms;
        await this.save({
          ...this.settings, deliveries,
          ...(!response && item.contextId === this.settings.contextId && { conversation: archiveTurn(this.settings, {
            role: "assistant", text: `任务已提交。${[...draft.files, ...files].map(file => ` 选中的附件「${file.name}」。`).join("")}`,
          }) }),
          ...(response && taskForms?.[item.id] && { taskForms: { ...taskForms, [item.id]: { ...taskForms[item.id], submitted: false } } }),
          ...(unreadableFile && { taskFiles: this.settings.taskFiles.map(file =>
            file.id === unreadableFile ? { ...file, unavailable: true } : file) }),
          ...(!response && selected.length && { taskFiles: this.settings.taskFiles.map(file =>
            selected.some(selection => selection.id === file.id) ? { ...file, usedBy: item.id } : file) }),
        });
        committed = !response;
        this.pollSoon();
      });
    } finally {
      if (!committed) await Promise.all(files.map(file => removeTaskAttachment(this.desk.home, file)));
    }
  }

  async sendTaskForm({ replyId, menuEventId }) {
    const { transport } = this;
    const { appId, chat, taskMenuEvents = [] } = this.settings;
    const eventKey = menuEventId ? stableId(`task-menu:${appId}:${menuEventId}`) : null;
    const previousKey = menuEventId && chat && stableId(`task-menu:${appId}:${chat}:${menuEventId}`);
    if (eventKey && (taskMenuEvents.includes(eventKey) || taskMenuEvents.includes(previousKey))) return;
    try {
      const [workspaces, platform] = await Promise.all([this.desk.feishuWorkspaces(), this.desk.platform.read()]);
      if (transport !== this.transport) return;
      const workflows = platform.workflows.filter(isWorkflowEnabled).map(({ published }) => ({
        id: published.id, name: published.name, defaultWorkspaceId: defaultFeishuWorkspace(workspaces, published.cwd)?.id,
      }));
      const key = eventKey || (replyId ? stableId(`task-card:${replyId}`) : randomUUID());
      const now = Date.now();
      const awaiting = new Set(this.settings.deliveries.filter(item => item.attachmentCheckAt).map(item => item.id));
      const forms = Object.fromEntries(Object.entries(this.settings.taskForms || {})
        .filter(([id, form]) => now - form.issuedAt < lifetime || awaiting.has(id)));
      if (Object.values(forms).some(form => form.key === key)) return;
      const form = taskCard(workspaces, now, workflows);
      const sent = replyId ? await transport.reply(replyId, "", key, form) : await this.sendMenuCard(transport, form, key);
      if ((workspaces.length || !replyId) && !isFeishuMessageId(sent?.message_id)) throw new Error("飞书未返回任务卡片编号");
      if (workspaces.length || eventKey)
        await this.save({
          ...this.settings,
          ...(workspaces.length && { taskForms: { ...forms, [sent.message_id]: {
            key, issuedAt: now, files: [], contextId: this.settings.contextId,
          } } }),
          ...(eventKey && { taskMenuEvents: [...taskMenuEvents, eventKey].slice(-100) }),
        });
      this.problem = "";
    } catch (error) {
      this.problem = error.code === "FEISHU_ACCESS_POLICY" ? error.message : "飞书任务卡片发送失败，请检查机器人发送消息权限后重试。";
    }
  }

  async progressFrames(transport, view, knownRuns, knownState) {
    const all = knownRuns ?? (await this.desk.platform.snapshot({ all: true })).runs;
    const state = knownState === undefined
      ? await this.desk.request("/v1/state").catch(() => null)
      : knownState;
    const previous = new Map((view.graphs || []).map(graph => [graph.id, graph]));
    let runs = all.filter(run => run.hasWorkflow);
    if (Number.isSafeInteger(view.eventId)) {
      if (view.eventId > 0) {
        const result = await this.desk.request(`/v1/events/${view.eventId}`, undefined, { sourceKey: this.sourceKey });
        const native = new Set((result.runs || []).map(run => run.run));
        runs = runs.filter(run => native.has(run.originAutoloopRun ?? run.autoloopRun));
      } else runs = [];
    }
    const active = runs.filter(run => ["running", "waiting"].includes(run.state));
    const selected = active.length ? active : runs.filter(run => previous.has(run.id));
    const deliveries = new Map(this.settings.deliveries.filter(item => item.cardRunId).map(item => [item.cardRunId, item]));
    const nativeRuns = new Map((state?.runs || []).map(run => [run.id, run]));
    const lines = new Map((state?.lines || []).map(line => [line.name, line]));
    const status = { running: "运行中", waiting: "待确认", done: "已完成", failed: "失败", cancelled: "已停止" };
    return Promise.all(selected.map(async run => {
      const cached = previous.get(run.id);
      const delivery = deliveries.get(run.id);
      const dispatchId = run.autoloopRun ?? run.originAutoloopRun;
      const native = nativeRuns.get(dispatchId);
      const ruleName = native?.rule || delivery?.workspace?.ruleName;
      const line = ruleName && lines.get(ruleName);
      const stop = progressStop(run, delivery, native, dispatchId);
      const metadata = {
        id: run.id,
        taskTitle: Array.from(delivery?.task || run.taskName || run.name || "工作流任务").slice(0, 80).join(""),
        taskName: line ? ruleName : undefined,
        paused: line ? Boolean(line.paused) : undefined,
        status: (run.incomplete ? "未完成" : status[run.state] || "状态待确认") + (native?.stopping ? " · 正在停止" : ""),
        stop,
      };
      const record = await this.desk.platform.runRecord(run.id).catch(() => null);
      if (!record) return { ...cached, ...metadata, graphNote: cached?.graphNote || "流程图暂时无法读取。" };
      const media = await this.graphMedia(transport, record, [delivery, cached]);
      return { ...metadata, ...media };
    }));
  }

  async openProgressView({ replyId, menuEventId, number, replyTo }) {
    const transport = this.transport;
    const trigger = replyId || menuEventId;
    if (!transport) return false;
    if (trigger && this.settings.progressView?.trigger === trigger) return true;
    const selected = this.settings.deliveries.find(item => trackedTask(item) &&
      (number ? item.eventId === number : replyTo && [item.id, item.cardId].includes(replyTo)));
    const view = { trigger, ...(number || selected ? { eventId: selected?.eventId || 0 } : {}) };
    try {
      const state = await this.desk.request("/v1/state").catch(() => null);
      const graphs = await this.progressFrames(transport, view, undefined, state).catch(() => [{ graphNote: "流程图暂时无法读取。" }]);
      const card = taskProgressCard(graphs);
      const uuid = trigger ? stableId(`progress:${trigger}`) : randomUUID();
      const sent = replyId ? await transport.reply(replyId, "", uuid, card) : await this.sendMenuCard(transport, card, uuid);
      if (!isFeishuMessageId(sent?.message_id)) throw new Error("飞书未返回流程图卡片编号");
      await this.save({ ...this.settings, progressView: { ...view, graphs, id: sent.message_id, at: Date.now() } });
      this.problem = "";
      return true;
    } catch {
      this.problem = "飞书流程图暂时无法发送，请稍后重试。";
      return false;
    }
  }

  async syncProgressView(transport, runs, state) {
    const view = this.settings.progressView;
    if (!view || !this.settings.owner || !this.settings.chat) return;
    try {
      const graphs = await this.progressFrames(transport, view, runs, state);
      if (JSON.stringify(graphs) === JSON.stringify(view.graphs)) return;
      const card = taskProgressCard(graphs);
      const sameCard = JSON.stringify(card) === JSON.stringify(taskProgressCard(view.graphs));
      let updated = view;
      const expired = Date.now() - view.at >= cardUpdateLifetime;
      if (!sameCard && !expired) await transport.updateCard(view.id, card);
      else if (!sameCard) {
        const sent = await transport.sendCard(this.settings.chat, card, stableId(`renew:${view.id}`));
        if (!isFeishuMessageId(sent?.message_id)) throw new Error("飞书未返回流程图卡片编号");
        updated = { ...view, id: sent.message_id, at: Date.now() };
      }
      await this.save({ ...this.settings, progressView: { ...updated, graphs } });
      this.problem = "";
    } catch {
      this.problem = "飞书流程图暂时无法更新，稍后重试。";
    }
  }

  async acceptApproval(event, generation, expired) {
    if (!this.privateCardAction(event, generation))
      return cardToast("error", "请在已验证的机器人私聊中审核。");
    const { approvalId, choice } = event.action.value;
    if (!Number.isSafeInteger(approvalId) || approvalId < 1 || !Number.isInteger(choice) || choice < 0)
      return cardToast("error", "审核选项无效。");
    const delivery = this.settings.approvals?.[approvalId];
    if (delivery?.messageId !== event.context.open_message_id)
      return cardToast("info", "这张审核卡片已处理或已失效。");
    const { cards } = await this.desk.request("/v1/state");
    const card = cards.find(item => item.id === approvalId);
    if (!sameApproval(card, delivery)) return cardToast("info", "这项审核已处理。");
    if (choice >= card.options.length) return cardToast("error", "审核选项无效。");
    const comment = event.action.form_value?.comment;
    if (comment != null && (typeof comment !== "string" || comment.trim().length > approvalCommentLimit))
      return cardToast("error", `审核意见最多 ${approvalCommentLimit} 字。`);
    if (expired() || !this.privateCardAction(event, generation))
      return cardToast("info", "审核提交未确认，请重试。");
    const result = await this.desk.answer({ id: approvalId, choice, ...(comment?.trim() && { text: comment.trim() }) });
    if (!result.changed) return cardToast("info", "这项审核已处理。");
    return cardToast("success", "审核已提交。");
  }

  async acceptCard(event, generation, appId, expired) {
    const { context, action } = event || {};
    const { action: kind, issuedAt } = action?.value || {};
    const id = context?.open_message_id;
    if (!this.privateCardAction(event, generation) || (appId && appId !== this.settings.appId))
      return cardToast("error", "请在已绑定的机器人私聊提交任务。");
    if (!Number.isSafeInteger(issuedAt) || issuedAt > Date.now() || Date.now() - issuedAt >= lifetime)
      return cardToast("error", "任务卡片已过期，请重新发送「发任务」。");
    if (["select_workflow", "select_workspace", "select_workspace_access"].includes(kind) && action.tag === "select_static") return {};
    if (kind !== "submit_task") return cardToast("error", "请点击「提交任务」。");
    const draft = this.settings.taskForms?.[id];
    if (draft?.submitted || this.settings.deliveries.some(item => item.id === id)) return cardToast("info", "这张卡片已提交。");
    if ((action.value.attachmentForm || action.value.attachmentLabel || action.value.attachmentUpload) && draft?.issuedAt !== issuedAt)
      return cardToast("error", "任务卡片已失效，请重新打开「任务发布」。");
    if (issuedAt < this.settings.contextStartedAt)
      return cardToast("error", "这张卡片属于之前的会话，请重新打开「任务发布」。");
    const form = action.form_value;
    const text = typeof form?.task === "string" ? form.task : "";
    if (!text.trim()) return cardToast("error", "请填写任务内容。");
    if (Array.from(text).length > cardInputLimit) return cardToast("error", `任务内容最多 ${cardInputLimit} 字。`);
    const [platform, workspaces] = await Promise.all([this.desk.platform.read(), this.desk.feishuWorkspaces()]);
    const enabled = platform.workflows.filter(isWorkflowEnabled);
    if (!enabled.length) return cardToast("error", "请先在 Autoloop 启用工作流。");
    const workflow = form?.workflow && form.workflow !== "auto"
      ? enabled.find(entry => entry.id === form.workflow)?.published : null;
    if (workflow === undefined) return cardToast("error", "所选工作流已停用或删除，请重新发送「发任务」。");
    const workspaceId = action.value.workspaceId ?? form?.workspace;
    const useDefaultWorkspace = workspaceId === "workflow_default" || workspaceId === undefined;
    const workspace = useDefaultWorkspace
      ? defaultFeishuWorkspace(workspaces, workflow?.cwd)
      : workspaces.find(item => item.id === workspaceId);
    if (!workspace) {
      if (!useDefaultWorkspace) return cardToast("error", "所选工作区已不可用，请重新打开「任务发布」选择。");
      const chooseWorkspace = "请在第二个下拉框里选一个工作区。";
      if (!workflow) return cardToast("error", `自动分配工作流时需要手动选工作区。${chooseWorkspace}`);
      const name = Array.from(workflow.name);
      const label = name.length > 30 ? name.slice(0, 29).join("") + "…" : workflow.name;
      const reason = workflow.cwd ? "的默认目录还未添加到飞书工作区。" : "没有设置默认工作区。";
      return cardToast("error", `「${label}」${reason}${chooseWorkspace}`);
    }
    const selectedAccess = form?.workspace_access;
    if (selectedAccess != null && !workspaceAccess(selectedAccess))
      return cardToast("error", "请选择有效的工作区权限。");
    const access = selectedAccess ?? workspace.workspaceAccess ?? "edit";
    const attachments = draft?.files.map(file => ({
      name: file.name, size: file.size, path: taskAttachmentPath(this.desk.home, file),
    }));
    const dispatchDetail = feishuDispatchDetail(workflow?.id, text, {
      workspaceAccess: access, attachments, routerHistory: this.settings.conversation,
    });
    if (dispatchDetail === null) return cardToast("error", attachments?.length ? "任务内容和附件路径合计过长，请缩短任务描述。" : taskTooLong);
    if (!workflow && (platform.router.mode !== "agent" || !platform.agents.some(agent => agent.id === platform.router.agentId && isConnectedAgent(agent))))
      return cardToast("error", "请先在 Autoloop 的「Agent → 调度设置」选定调度 Agent。");
    const now = Date.now();
    const deliveries = recentDeliveries(this.settings.deliveries, now).map(entry => {
      if (entry.attachmentIssueFor !== id || !entry.attachmentFollowup) return entry;
      const settled = { ...entry, doneAt: entry.doneAt || now };
      delete settled.attachmentFollowup;
      return settled;
    });
    if (deliveries.filter(item => !item.doneAt).length >= 50) return cardToast("error", "待处理任务已满，请稍后再试。");
    if (expired()) return cardToast("error", "调度繁忙，请重试。");
    deliveries.push({
      id, text, task: text, uuid: randomUUID(), at: now, contextId: this.settings.contextId, workspace, workspaceAccess: access, dispatchDetail,
      ...(draft && !draft.legacy && { attachmentCheckAt: now + attachmentArrivalDelay }),
      ...(attachments?.length && { attachmentInputCount: attachments.length }),
      trackProgress: true, ...(workflow && { workflow: { id: workflow.id, name: workflow.name } }),
    });
    await this.save({
      ...this.settings, deliveries,
      ...(draft && { taskForms: { ...this.settings.taskForms, [id]: { ...draft, submitted: true } } }),
      conversation: archiveTurn(this.settings, {
        role: "user", messageId: id, text: `提交任务卡片${workflow ? `（${workflow.name}）` : ""}：${text}`,
      }),
    });
    this.pollSoon();
    return cardToast("success", "任务已提交，完成后会在这里收到结果。");
  }

  async acceptTaskPermission(event, generation, appId, expired) {
    if (!this.privateCardAction(event, generation) || (appId && appId !== this.settings.appId))
      return cardToast("error", "请在当前机器人的私聊中选择权限。");
    const { requestId, access: selection } = event.action.value;
    const access = workspaceAccess(selection);
    if (event.action.tag !== "button" || !access) return cardToast("error", "请选择有效的工作区权限。");
    const deliveries = structuredClone(this.settings.deliveries);
    const item = deliveries.find(item => item.id === requestId);
    if (!item?.permissionChoice || item.doneAt || item.eventId ||
        item.permissionChoice.messageId !== event.context.open_message_id || Date.now() - item.plannedAt >= lifetime)
      return cardToast("info", "这项权限选择已提交或已失效。");
    const [workspaces, platform] = await Promise.all([this.desk.feishuWorkspaces(), this.desk.platform.read()]);
    const workspace = workspaces.find(entry => entry.id === item.workspace.id);
    if (!workspace || workspace.cwd !== item.workspace.cwd || workspace.ruleName !== item.workspace.ruleName ||
        !platform.workflows.some(entry => isWorkflowEnabled(entry) && entry.published.id === item.workflow.id))
      return cardToast("error", "工作区或工作流已变化，请重新发送任务。");
    const dispatchDetail = feishuDispatchDetail(item.workflow.id, item.task, { ...item.permissionChoice.context, workspaceAccess: access });
    if (dispatchDetail === null) return cardToast("error", taskTooLong);
    if (expired() || !this.privateCardAction(event, generation)) return cardToast("info", "权限选择未确认，请重试。");
    item.workspaceAccess = access;
    item.dispatchDetail = dispatchDetail;
    delete item.permissionChoice;
    await this.save({ ...this.settings, deliveries });
    this.pollSoon();
    return cardToast("success", `已选择「${workspaceAccessLabels[access]}」，任务已提交。`);
  }

  pollSoon() {
    if (this.phase !== "connected") return;
    this.planNextMessage();
    this.planNextTaskAttachments();
    const privateChat = this.settings.owner && this.settings.chat;
    if (this.polling || (!privateChat && !this.settings.deliveries.some(item => !item.doneAt && (!item.direct || item.planned)))) return;
    this.polling = true;
    void this.queue(() => this.poll()).catch(() => { this.problem = "飞书消息处理暂时失败，稍后重试。"; })
      .finally(() => { this.polling = false; });
  }

  attachmentQuestions(item) {
    if (item.fresh || item.contextId !== this.settings.contextId) return [];
    const now = Date.now();
    const inbox = (this.settings.taskFiles || []).filter(file =>
      file.contextId === item.contextId && !file.usedBy && !file.unavailable && now - file.at < lifetime);
    const questions = this.settings.deliveries.flatMap(entry => {
      const pending = entry.attachmentFollowup;
      const form = this.settings.taskForms?.[entry.attachmentIssueFor];
      if (!pending || entry.contextId !== item.contextId || !form || form.submitted || now - form.issuedAt >= lifetime)
        return [];
      const files = pending.ids.flatMap(id => {
        const file = inbox.find(file => file.id === id);
        return file ? [{ id: attachmentNumber(id), name: file.name, messageId: id }] : [];
      });
      return files.length ? [{ id: entry.id, cardId: entry.attachmentIssueFor, messageId: entry.attachmentPromptId,
        task: pending.submission.task, limit: pending.limit, files }] : [];
    });
    const replies = [item.replyTo, item.replyRoot].filter(Boolean);
    if (!replies.length) return questions;
    return questions.filter(question => replies.includes(question.cardId) || replies.includes(question.messageId) ||
      question.files.some(file => replies.includes(file.messageId)));
  }

  attachmentAnswer(item, questions) {
    const text = item.text.trim().replace(/[，,。！？!?\s]+/gu, "");
    const confirmation = /^(?:那)?(?:就|只|继续)?(?:用|选|带上|提交)?(?:这|那)(?:个|份|段|张)(?:文件|附件|视频|图|图片)?(?:提交(?:任务)?|继续|就行|即可|吧|了)*$/u;
    const ordinal = /^(?:那)?(?:就|只)?(?:用|选|提交)?第([一二三四五]|[1-5])(?:个|份|段|张)(?:文件|附件)?(?:提交(?:任务)?|继续|就行|即可|吧|了)*$/u.exec(text);
    if (!questions.length || (!ordinal && !confirmation.test(text))) return;
    if (questions.length > 1) return { response: "有多张任务卡在等附件。请引用要继续的那条附件提示回复。" };
    const [question] = questions;
    const quotedFile = question.files.find(file => file.messageId === item.replyTo || file.messageId === item.replyRoot);
    const order = ordinal && (Number(ordinal[1]) || "一二三四五".indexOf(ordinal[1]) + 1);
    const file = ordinal ? question.files[order - 1] : quotedFile || (question.files.length === 1 ? question.files[0] : undefined);
    if (!file) return { response: "这张卡有多份候选文件。你可以回复「第一个」或直接引用要用的文件。" };
    return { attachmentAnswer: { id: question.id, ids: [file.id] } };
  }

  async resumeAttachmentAnswer(item, answer) {
    const question = this.attachmentQuestions(item).find(entry => entry.id === answer.id);
    if (!question || answer.ids.length > question.limit ||
        !answer.ids.every(id => question.files.some(file => file.id === id)))
      return false;
    const issue = this.settings.deliveries.find(entry => entry.id === question.id);
    const original = issue.attachmentFollowup.submission;
    const uuid = stableId(`attachment-resume:${issue.uuid}:${item.id}`);
    const deliveries = this.settings.deliveries.map(entry => {
      if (entry.id === item.id) return { ...entry, doneAt: Date.now() };
      if (entry.id !== issue.id) return entry;
      const settled = { ...entry, doneAt: entry.doneAt || Date.now() };
      delete settled.attachmentFollowup;
      return settled;
    });
    const selected = question.files.filter(file => answer.ids.includes(file.id)).map(file => file.messageId);
    deliveries.push({ ...original, uuid, attachmentSelection: selected, attachmentCheckAt: Date.now() });
    const taskForms = this.settings.taskForms;
    await this.save({
      ...this.settings, deliveries,
      taskForms: { ...taskForms, [original.id]: { ...taskForms[original.id], submitted: true } },
      conversation: archiveTurn(this.settings, { role: "assistant", text: `继续原任务卡片：${original.task}` }),
    });
    this.pollSoon();
    return true;
  }

  planNextMessage() {
    const contextId = this.settings.contextId;
    if (this.planning && this.planning.contextId === contextId) return;
    const item = this.settings.deliveries.find(message => message.direct && !message.planned && !message.doneAt);
    if (!item) return;
    const { generation } = this;
    const conversation = conversationThrough(this.settings.conversation || [], item.id);
    const planning = { contextId };
    this.planning = planning;
    void this.prepareMessage(item, conversation, this.transport)
      .catch(error => ({ response: agentFailureText(error?.message, "调度 Agent 调用失败") }))
      .then(plan => this.queue(async () => {
        if (generation !== this.generation || contextId !== this.settings.contextId) return;
        const deliveries = structuredClone(this.settings.deliveries);
        const current = deliveries.find(message => message.id === item.id);
        if (!current || current.planned || current.doneAt) return;
        if (plan.attachmentAnswer) {
          if (await this.resumeAttachmentAnswer(current, plan.attachmentAnswer)) return;
          plan.response = "这项附件说明已处理或已失效，请查看原任务卡片。";
        }
        if (plan.choice) {
          const resolved = await resolveFeishuWorkspace(this.desk, plan);
          if (resolved.response) plan.response = resolved.response;
          else if (plan.choice.type === "workspace") plan.response = `已设置工作区「${resolved.workspace.name}」。`;
          else {
            const access = current.workspaceAccess;
            const dispatchDetail = feishuDispatchDetail(plan.workflow.id, plan.text, { ...plan.context, workspaceAccess: access ?? "edit" });
            if (dispatchDetail === null) plan.response = taskTooLong;
            else Object.assign(current, {
              workspace: resolved.workspace, workflow: plan.workflow, task: plan.text,
              ...(access ? { dispatchDetail } : { permissionChoice: { context: plan.context } }),
            });
          }
        }
        current.planned = true;
        current.plannedAt = Date.now();
        if (plan.response) current.response = plan.response;
        if (plan.imageKey) current.imageKey = plan.imageKey;
        const response = plan.response || (plan.imageKey ? "已发送截图。" :
          plan.progressRequest ? "已打开实时流程图。" :
            current.permissionChoice ? "请选择工作区权限后再派发任务。" :
            `已派发 ${current.task}，工作区 ${current.workspace.name}，工作流 ${current.workflow.name}，权限 ${workspaceAccessLabels[current.workspaceAccess]}。`);
        if (plan.progressRequest) current.progressRequest = plan.progressRequest;
        const existing = this.settings.conversation || [];
        await this.save({ ...this.settings, deliveries, conversation: archiveTurn(this.settings,
          ...(!existing.some(turn => turn.messageId === item.id) ? [{ role: "user", messageId: item.id, text: item.text }] : []),
          { role: "assistant", text: response }), ...(Object.hasOwn(plan, "windowChoices") && { windowChoices: plan.windowChoices }) });
      }))
      .catch(error => this.queue(async () => {
        if (generation !== this.generation || contextId !== this.settings.contextId) return;
        this.problem = "飞书对话暂时无法处理，稍后重试。";
        const deliveries = structuredClone(this.settings.deliveries);
        const current = deliveries.find(message => message.id === item.id);
        if (!current || current.planned || current.doneAt) return;
        current.planned = true;
        current.plannedAt = Date.now();
        current.response = agentFailureText(error?.message, "飞书对话处理失败");
        await this.save({ ...this.settings, deliveries });
      }))
      .finally(() => {
        if (this.planning === planning) this.planning = false;
        if (generation === this.generation && this.settings.deliveries.some(message => message.id === item.id &&
          (message.planned || message.doneAt))) this.pollSoon();
      });
  }

  async prepareMessage(item, conversation, transport) {
    if (item.wantsCapture) {
      if (!await this.dispatchToolAllowed("desktop_capture")) return { response: "截图工具未开启，或未分配给调度节点。" };
      let command = screenshotCommand(item.text);
      if (!command) {
        const plan = await chooseFeishuAction({ desk: this.desk, message: item.text, conversation, canCapture: true });
        if (plan.screenshot?.target === "window" && plan.screenshot.window &&
          item.text.toLowerCase().includes(plan.screenshot.window.toLowerCase())) command = plan.screenshot;
        else return { response: "请说明窗口名，或发「截主屏」。" };
      }
      return this.captureReply(command, transport);
    }
    if (!item.images?.length) {
      const progress = progressCommand(item.text);
      if (progress) return this.progressReply(item, progress);
    }
    let imageNotes;
    if (item.images?.length) {
      try { imageNotes = await this.recognize(this.desk, transport, item.images, item.text); }
      catch (error) { return { response: imageReadError(error) }; }
      if (!item.text.trim()) return { response: imageNotes };
    }
    const questions = this.attachmentQuestions(item);
    const answer = this.attachmentAnswer(item, questions);
    if (answer) return answer;
    const plan = await chooseFeishuAction({ desk: this.desk, message: item.text, replyTo: item.replyTo || item.replyRoot, conversation,
      newTask: item.fresh, imageNotes, canProgress: !item.images?.length,
      attachmentQuestions: questions.map(({ id, task, limit, files }) => ({
        id, task, limit, files: files.map(({ id, name }) => ({ id, name })),
      })),
    });
    return plan.progress ? this.progressReply(item, plan.progress) : plan;
  }

  async dispatchToolAllowed(id) {
    const settings = await this.desk.platform.read();
    return toolEnabled(settings, id) && routerTools(settings.router).includes(id);
  }

  async progressReply(item, { number }) {
    if (!await this.dispatchToolAllowed("task_progress")) return { response: "查任务进度工具未开启，或未分配给调度节点。" };
    return { progressRequest: { number, replyTo: item.replyTo } };
  }

  async captureReply(command, transport) {
    if (!this.capture) return { response: "当前 Autoloop 无法使用桌面截图。" };
    try {
      let bytes;
      if (command.target === "screen") bytes = await this.capture.primary();
      else if (command.target === "page") {
        if (!this.capture.page) return { response: "Autoloop 页面当前无法截图。" };
        bytes = await this.capture.page();
      }
      else if (command.index !== undefined) {
        const choices = this.settings.windowChoices;
        const selected = choices && Date.now() - choices.at < 5 * 60 * 1000 && choices.items[command.index - 1];
        if (!selected) return { response: "这个窗口选项已失效，请重新发送截图请求。", windowChoices: null };
        bytes = await this.capture.window(selected);
      } else {
        const items = await this.capture.windows(command.window);
        if (!items.length) return { response: `找不到窗口「${command.window}」，请打开或恢复窗口后重试。`, windowChoices: null };
        if (items.length > 1) return {
          response: `找到多个窗口，请回复「截窗口 1」这样的编号。\n${items.map((item, index) => `${index + 1}. ${item.name}`).join("\n")}`,
          windowChoices: { at: Date.now(), items },
        };
        bytes = await this.capture.window(items[0]);
      }
      return { imageKey: await transport.uploadImage(bytes), windowChoices: null };
    } catch (error) {
      const described = ["FEISHU_RESOURCE_PERMISSION", "FEISHU_ACCESS_POLICY", "FEISHU_IMAGE"].includes(error.code);
      return { response: described ? error.message : "截图或发送失败。请确认电脑已解锁、窗口仍打开，然后重试。", windowChoices: null };
    }
  }

  async graphMedia(transport, record, cached) {
    const graph = workflowProgressGraph(record, record?.agents);
    const media = {
      currentNode: undefined, graphFingerprint: undefined, graphKey: undefined, graphNote: undefined, graphRetry: undefined,
    };
    if (!graph) return media;
    media.currentNode = Array.from(graph.current).slice(0, 160).join("");
    media.graphFingerprint = stableId(JSON.stringify(graph));
    const matching = cached.filter(item => item?.graphFingerprint === media.graphFingerprint);
    const uploaded = matching.find(item => item.graphKey);
    const previous = matching.find(item => item.graphRetry);
    const retry = previous?.graphRetry;
    if (uploaded) media.graphKey = uploaded.graphKey;
    else if (retry && (!retry.at || retry.at > Date.now())) {
      media.graphRetry = retry;
      media.graphNote = previous.graphNote;
    } else if (transport.uploadImage) {
      try { media.graphKey = await transport.uploadImage(await this.renderGraph(graph)); }
      catch (error) {
        const permission = error.code === "FEISHU_RESOURCE_PERMISSION";
        const attempt = (retry?.attempt || 0) + 1;
        const delay = graphRetryDelays[attempt - 1];
        media.graphRetry = { attempt, ...(delay && !permission && { at: Date.now() + delay }) };
        media.graphNote = permission ? error.message : "流程图暂时无法上传。";
      }
    }
    return media;
  }

  async showTaskStatus(transport, item, status, summary, flow, {
    taskId = flow?.hasWorkflow ? taskOf(flow) : item.cardTaskId, native, record: savedRecord, state,
  } = {}) {
    const record = savedRecord ?? (flow?.hasWorkflow ? await this.desk.platform.runRecord(flow.id) : null);
    const cached = this.settings.progressView?.graphs?.find(graph => graph.id === flow?.id);
    const refreshingResult = Boolean(item.doneAt && status === item.cardStatus);
    const rule = status === "执行中" && typeof native?.rule === "string" && native.rule && native.rule.length <= 200
      ? native.rule : undefined;
    const paused = rule ? Boolean(state?.lines?.find(line => line.name === rule)?.paused) : undefined;
    const next = {
      cardWorkflow: record?.workflow?.name || item.workflow?.name, cardStatus: status,
      cardAttachments: record?.workflow ? (record.events || [])
        .filter(event => event.source === feishuSource && Array.isArray(event.attachments))
        .flatMap(event => event.attachments.map(file => file.name)) : item.cardAttachments,
      cardSummary: refreshingResult ? item.cardSummary : summary,
      cardResultContinues: refreshingResult ? item.cardResultContinues : undefined,
      cardRunId: record ? flow.id : undefined, cardTaskId: taskId, cardRule: rule, cardPaused: paused,
      cardStop: status === "执行中" && record?.status === "running" && !record.testId &&
        native?.state === "claimed" && record.autoloopRun === native.id && Number.isSafeInteger(native.attempts)
        ? { runId: record.id, dispatchId: native.id, attempt: native.attempts } : undefined,
      cardFailure: status === "失败" && record?.status === "failed"
        ? workflowFailure(record, taskNumber(taskId) && await this.desk.taskFollowups.canRetry(record)) : undefined,
      ...await this.graphMedia(transport, record, [item, cached]),
    };
    const before = progressFields(item);
    const after = progressFields({ ...item, ...next });
    const posts = status === "已完成" && !refreshingResult ? markdownResultPosts(summary, taskId) : [];
    const { first: card, following, preview } = posts.length
      ? { first: statusCard({ ...after, summary: markdownResultNotice }), following: posts, preview: markdownResultNotice }
      : (status === "已完成" || status === "未完成") && !refreshingResult
        ? paginateResult(summary, (text, resultContinues) => statusCard({ ...after, summary: text, resultContinues }), taskId)
        : { first: statusCard(after), preview: after.summary, following: [] };
    next.cardSummary = after.summary = preview;
    after.resultContinues ||= following.length > 0 && !posts.length;
    next.cardResultContinues = after.resultContinues || undefined;
    next.cardImageOnly = !card.header;
    if (item.cardId && Boolean(item.cardImageOnly) === next.cardImageOnly && JSON.stringify(before) === JSON.stringify(after)) {
      const changed = next.graphFingerprint !== item.graphFingerprint || next.graphRetry !== item.graphRetry ||
        next.cardRunId !== item.cardRunId;
      Object.assign(item, next);
      return { changed, following };
    }

    if (item.cardId && Date.now() - (item.cardSentAt || item.at) < cardUpdateLifetime) {
      await transport.updateCard(item.cardId, card);
      // Editing a progress card does not create a new message. Result pages already do.
      if (!item.doneAt && terminalStatuses.has(status) && !terminalStatuses.has(before.status) && !following.length)
        following.push(completionNotice(after));
    } else {
      const replyTo = item.replyMessageId ?? (item.direct ? item.id : undefined);
      const sent = !item.cardId && replyTo
        ? await transport.reply(replyTo, "", item.uuid, card)
        : await transport.sendCard(this.settings.chat, card, item.cardId ? stableId(`renew:${item.cardId}`) : item.uuid);
      if (!isFeishuMessageId(sent?.message_id)) throw new Error("飞书未返回卡片编号");
      item.cardId = sent.message_id;
      item.cardSentAt = Date.now();
    }
    Object.assign(item, next);
    return { changed: true, following };
  }

  async syncResultPages(transport) {
    const queue = this.settings.resultPages;
    if (!queue?.length) return;
    let attemptsLeft = 4;
    let sentAny = false, failed = false;
    const remaining = [];
    for (const entry of queue) {
      let sent = 0;
      for (const page of entry.pages) {
        if (transport !== this.transport) return;
        if (attemptsLeft === 0) break;
        attemptsLeft--;
        try {
          const response = page.card.post
            ? await transport.replyPost(entry.parent, page.card.post, page.uuid)
            : await transport.reply(entry.parent, "", page.uuid, page.card);
          if (!isFeishuMessageId(response?.message_id)) throw new Error("飞书未返回结果分段的消息编号");
          sent++;
          sentAny = true;
        } catch {
          failed = true;
          break;
        }
      }
      if (sent < entry.pages.length) remaining.push({ ...entry, pages: entry.pages.slice(sent) });
    }
    if (sentAny) await this.save({ ...this.settings, resultPages: remaining.length ? remaining : undefined });
    this.resultPagesProblem = failed ? "飞书结果分段暂时无法发送，稍后重试。" : "";
  }

  async poll() {
    if (this.phase !== "connected") return;
    const transport = this.transport;
    const credential = { sourceKey: this.sourceKey };
    let ownerState;
    if (this.settings.owner && this.settings.chat) {
      try {
        ownerState = await this.desk.request("/v1/state");
        const { approvals, pages, offset, failed } = await syncFeishuApprovals({
          desk: this.desk, transport, settings: this.settings, offset: this.approvalOffset || 0, state: ownerState,
        });
        if (transport !== this.transport) return;
        this.approvalOffset = offset;
        if (approvals) {
          const resultPages = pages.reduce((queue, { parent, following }) =>
            queueResultPages(queue, parent, following), this.settings.resultPages);
          await this.save({ ...this.settings, approvals, resultPages });
        }
        this.approvalProblem = failed ? "飞书审核卡片暂时无法发送或更新，稍后重试。" : "";
      } catch {
        this.approvalProblem = "暂时无法同步飞书审核卡片，稍后重试。";
      }
    }
    const deliveries = structuredClone(this.settings.deliveries);
    const now = Date.now();
    let flows;
    const readFlows = async () => flows ??= (await this.desk.platform.snapshot({ all: true, state: ownerState })).runs;
    const pending = deliveries.filter(item => (!item.doneAt && !item.attachmentCheckAt && (!item.direct || item.planned) &&
      (!item.permissionChoice?.messageId || now - item.plannedAt >= lifetime)) ||
      (item.graphRetry?.at && item.graphRetry.at <= Date.now()));
    if (!pending.length) {
      if (this.settings.progressView) await this.syncProgressView(transport, await readFlows(), ownerState);
      if (ownerState) await this.syncDesktopResults(transport, ownerState, flows);
      await this.syncResultPages(transport);
      return;
    }
    const start = (this.pollOffset || 0) % pending.length;
    const batch = pending.slice(start).concat(pending.slice(0, start)).slice(0, 5);
    this.pollOffset = start + batch.length;
    let taskCards = this.settings.taskCards;
    let retryCards = this.settings.retryCards;
    let resultPages = this.settings.resultPages;
    let conversation = this.settings.conversation || [];
    let changed = false;
    for (const item of batch) {
      if (transport !== this.transport) return;
      try {
        if (item.permissionChoice) {
          if (now - item.plannedAt >= lifetime) item.doneAt = now;
          else {
            const card = taskPermissionCard({
              requestId: item.id, task: item.task, workspace: item.workspace.name, workflow: item.workflow.name,
            });
            const sent = await transport.reply(item.id, "", stableId(`task-permission:${item.uuid}`), card);
            if (!isFeishuMessageId(sent?.message_id)) throw new Error("飞书未返回权限卡片编号");
            item.permissionChoice.messageId = sent.message_id;
          }
          changed = true;
          continue;
        }
        const detail = item.eventId ? undefined : item.dispatchDetail ??
          (item.workflow ? feishuDispatchDetail(item.workflow.id, item.task) : item.text);
        if (detail === null) item.response = taskTooLong;
        if (item.progressRequest) {
          if (await this.openProgressView({ replyId: item.id, ...item.progressRequest })) {
            item.doneAt = Date.now();
            changed = true;
          }
          continue;
        }
        if (item.response || item.imageKey) {
          if (item.imageKey) await transport.replyImage(item.id, item.imageKey, item.uuid);
          else {
            const sent = await transport.reply(item.attachmentIssueFor || item.id, item.response, item.uuid);
            if (item.attachmentIssueFor) {
              if (isFeishuMessageId(sent?.message_id)) item.attachmentPromptId = sent.message_id;
              if (item.contextId === this.settings.contextId)
                conversation = [...conversation, { role: "assistant", messageId: item.attachmentPromptId, text: item.response }];
            }
          }
          item.doneAt = Date.now();
          changed = true;
          this.problem = "";
          continue;
        }
        if (!item.eventId) {
          if (item.workspace) {
            const ruleLoaded = (await this.desk.request("/v1/state")).lines.some(line => line.name === item.workspace.ruleName);
            if (!ruleLoaded && Date.now() - (item.plannedAt || item.at) < 15000) continue;
          }
          const identity = createHash("sha256").update(`${this.settings.appId}:${item.id}`).digest("hex");
          const event = await this.desk.request("/v1/events", {
            id: identity, type: item.workspace ? feishuWorkspaceEvent(item.workspace.id) : feishuEvent,
            subject: identity, summary: Array.from(item.text.trim()).slice(0, 200).join("") || "飞书消息",
            detail,
          }, credential);
          if (!Number.isSafeInteger(event.event) || event.event < 1) throw new Error("invalid event id");
          item.eventId = event.event;
          delete item.text;
          delete item.dispatchDetail;
          changed = true;
        }
        const result = await this.desk.request(`/v1/events/${item.eventId}`, undefined, credential);
        const track = item.direct || item.trackProgress;
        let reply, success = false, workflows = [];
        let stopped = false, incomplete = false;
        let flow;
        if (track && result.routed?.length) {
          await readFlows();
          flow = flows.find(entry => result.runs?.some(run => (entry.originAutoloopRun ?? entry.autoloopRun) === run.run));
        }
        if (!result.routed?.length) {
          reply = result.paused?.length ? "匹配的任务已暂停。" : item.workspace ? "工作区未载入，请在 Autoloop 检查工作区设置后重试。" : "没有任务匹配这条消息。请在 Autoloop 配置「飞书」事件来源。";
        } else if (!track && Date.now() - item.at > lifetime) {
          reply = taskTimeout;
        } else if (result.runs?.length && result.runs.every(run => finished.has(run.state))) {
          await readFlows();
          const matched = result.runs.map(run => flows.find(flow => (flow.originAutoloopRun ?? flow.autoloopRun) === run.run));
          const outputs = result.runs.map((run, index) => taskRunResult(run, matched[index]));
          if (outputs.every(Boolean)) {
            reply = outputs.map(output => output.summary).join("\n\n");
            workflows = [...new Set(matched.filter(flow => flow?.hasWorkflow).map(flow => flow.name))];
            stopped = outputs.some(output => output.stopped);
            success = outputs.every(output => output.success);
            incomplete = !success && outputs.every(output => output.success || output.incomplete);
          }
        }
        if (transport !== this.transport) continue;
        if (track && !reply) {
          const native = ownerState?.runs?.find(run => run.id === flow?.autoloopRun);
          const status = liveTaskStatus(flow, native);
          const summary = status === "待确认" ? flow.hasWorkflow ? "等待处理工作流审核。" : "等待选择工作流。" : "";
          const progress = await this.showTaskStatus(transport, item, status, summary, flow, { native, state: ownerState });
          changed = progress.changed || changed;
          if (flow?.hasWorkflow) taskCards = rememberTaskCard(taskCards, item.cardId, taskOf(flow));
          continue;
        }
        if (!reply) continue;
        let summary = reply;
        let messageId, following = [];
        const match = result.runs?.length === 1 && flows?.find(entry =>
          (entry.originAutoloopRun ?? entry.autoloopRun) === result.runs[0].run);
        const taskId = match?.hasWorkflow ? taskOf(match) : undefined;
        if (track) {
          if (!item.doneAt && success && !item.resultMedia?.fullResult && transport.uploadImage) {
            const matching = flows?.filter(flow => result.runs?.some(run => (flow.originAutoloopRun ?? flow.autoloopRun) === run.run)) || [];
            item.resultMedia = { ...await this.collectResultImages(transport, item, matching, summary), fullResult: true };
            changed = true;
          }
          if (item.resultMedia) {
            item.imageKeys = item.resultMedia.keys;
            summary = item.resultMedia.text;
          }
          ({ following } = await this.showTaskStatus(transport, item, outcomeStatus({ success, stopped, incomplete }), summary, match || flow, { taskId: taskId ?? null }));
          messageId = item.cardId;
          retryCards = rememberCard(retryCards, messageId, item.cardFailure?.retryRunId);
          delete item.resultMedia;
        } else if (item.workspace || success) {
          const record = !success && !stopped && match?.hasWorkflow ? await this.desk.platform.runRecord(match.id) : null;
          const failure = record && workflowFailure(record, await this.desk.taskFollowups.canRetry(record));
          const publication = renderResult(summary, {
            workspace: item.workspace?.name, taskId, success, stopped, incomplete, failure, workflows, runs: (result.runs || []).map(run => run.run),
          });
          following = publication.following;
          const sent = item.workspace
            ? await transport.sendCard(this.settings.chat, publication.first, item.uuid)
            : following.length ? await transport.reply(item.id, "", item.uuid, publication.first)
              : await transport.reply(item.id, summary, item.uuid);
          messageId = sent?.message_id;
          retryCards = rememberCard(retryCards, messageId, failure?.retryRunId);
        } else messageId = (await transport.reply(item.id, summary, item.uuid))?.message_id;
        taskCards = rememberTaskCard(taskCards, messageId, taskId);
        if (!item.doneAt) {
          resultPages = queueResultPages(resultPages, messageId, following);
          if (item.contextId === this.settings.contextId)
            conversation = [...conversation, { role: "assistant", messageId, text: Array.from(summary).slice(0, 4000).join("") }];
        }
        item.doneAt ||= Date.now();
        changed = true;
        this.problem = "";
      } catch (error) {
        this.problem = error.code === "FEISHU_ACCESS_POLICY" ? error.message : "飞书任务或回复暂时无法确认，稍后重试。";
      }
    }
    if (changed || taskCards !== this.settings.taskCards || retryCards !== this.settings.retryCards)
      await this.save({ ...this.settings, deliveries, taskCards, retryCards, resultPages, conversation });
    if (this.settings.progressView) await this.syncProgressView(transport, await readFlows(), ownerState);
    if (ownerState) await this.syncDesktopResults(transport, ownerState, flows);
    await this.syncResultPages(transport);
  }

  async syncDesktopResults(transport, ownerState, flows) {
    if (transport !== this.transport) return;
    try {
      const previous = this.settings.runResults;
      const { cursor, pending, live, ready, delivered: skipped = {} } =
        await scanDesktopResults({ desk: this.desk, state: ownerState, previous, flows });
      const delivered = { ...(previous?.delivered || {}), ...skipped };
      const pendingIds = new Set(pending.map(String));
      const cards = Object.fromEntries(Object.entries(previous?.cards || {}).filter(([id]) => pendingIds.has(id)));
      const snapshot = (ids, tracked, reported) => ({
        cursor, pending: ids,
        ...(Object.keys(tracked).length && { cards: tracked }),
        ...(Object.keys(reported).length && {
          delivered: Object.fromEntries(Object.entries(reported).sort((left, right) => right[1] - left[1]).slice(0, 300)),
        }),
      });
      let runResults = snapshot(pending, cards, delivered);
      if (JSON.stringify(runResults) !== JSON.stringify(previous)) await this.save({ ...this.settings, runResults });
      const round = [...ready.map(result => ({ result, complete: true })), ...live.map(result => ({ result, complete: false }))];
      const offset = round.length ? (this.resultOffset || 0) % round.length : 0;
      this.resultOffset = round.length > 5 ? offset + 5 : 0;
      let failed = false;
      for (const { result, complete } of round.slice(offset).concat(round.slice(0, offset)).slice(0, 5)) {
        if (transport !== this.transport) return;
        try {
          const continuation = result.followupId && await this.desk.taskFollowups.read(result.followupId);
          const replyTo = continuation?.replyTo;
          const tracked = { ...runResults.cards };
          const remaining = runResults.pending.filter(id => id !== result.id);
          if (replyTo && (replyTo.appId !== this.settings.appId || replyTo.chat !== this.settings.chat)) {
            delete tracked[result.id];
            delivered[String(result.id)] = Date.now();
            runResults = snapshot(remaining, tracked, delivered);
            await this.save({ ...this.settings, runResults });
            continue;
          }
          const summary = result.summary || "";
          const media = result.success && result.cwd && transport.uploadImage
            ? await this.collectResultImages(transport, { workspace: { cwd: result.cwd } }, result.flow ? [result.flow] : [], summary, result.record?.state)
            : { text: summary, keys: [] };
          const uuid = stableId(JSON.stringify(["task-result", this.settings.appId, this.settings.chat, result.id]));
          const taskId = result.testing ? null : continuation?.taskId ?? (result.flow?.hasWorkflow ? taskOf(result.flow) : undefined);
          const task = continuation?.taskName || result.task;
          const replyMessageId = replyTo && !replyTo.fromCard ? replyTo.messageId : undefined;
          let messageId, retryRunId, following;
          if (result.flow?.hasWorkflow || tracked[result.id]) {
            const item = {
              ...tracked[result.id], uuid, task, runId: result.id, replyMessageId, imageKeys: media.keys,
              workspace: result.workspace && { name: result.workspace }, workflow: result.flow && { name: result.flow.name },
            };
            const status = complete ? outcomeStatus(result) : liveTaskStatus(result.flow, result.native);
            ({ following } = await this.showTaskStatus(transport, item, status,
              status === "待确认" ? "等待处理工作流审核。" : media.text, result.flow, {
                taskId, native: result.native, record: result.record, state: ownerState,
              }));
            messageId = item.cardId;
            retryRunId = item.cardFailure?.retryRunId;
            if (complete) {
              delete tracked[result.id];
              delivered[String(result.id)] = Date.now();
            }
            else tracked[result.id] = item;
          } else {
            const publication = renderResult(media.text, { ...result, task, taskId, imageKeys: media.keys, runs: [result.id] });
            following = publication.following;
            const sent = replyMessageId
              ? await transport.reply(replyMessageId, "", uuid, publication.first) : await transport.sendCard(this.settings.chat, publication.first, uuid);
            if (!isFeishuMessageId(sent?.message_id)) throw new Error("飞书未返回任务结果卡片编号");
            messageId = sent.message_id;
          }
          if (complete && !result.flow?.hasWorkflow) delivered[String(result.id)] = Date.now();
          const next = snapshot(complete ? remaining : runResults.pending, tracked, delivered);
          const taskCards = rememberTaskCard(this.settings.taskCards, messageId, taskId);
          const retryCards = rememberCard(this.settings.retryCards, messageId, retryRunId);
          const resultPages = queueResultPages(this.settings.resultPages, messageId, following);
          if (JSON.stringify(next) !== JSON.stringify(runResults) || taskCards !== this.settings.taskCards ||
              retryCards !== this.settings.retryCards || resultPages !== this.settings.resultPages)
            await this.save({ ...this.settings, runResults: next, taskCards, retryCards, resultPages });
          runResults = next;
        } catch {
          failed = true;
        }
      }
      this.resultProblem = failed ? "飞书任务结果暂时无法发送，稍后重试。" : "";
    } catch {
      this.resultProblem = "暂时无法同步任务运行记录，稍后重试。";
    }
  }

  async collectResultImages(transport, item, matching, text, knownState) {
    const files = [];
    const summary = transformMarkdownProse(text, prose => prose.replace(/!\[[^\]\n]*\]\((?:<([^>\n]+)>|([^)\n]+))\)/g, (full, quoted, bare) => {
      const file = (quoted || bare).trim();
      if (/^(?:https?:\/\/|img_)/i.test(file)) return full;
      files.push(file);
      return "";
    })).trim();
    if (knownState && Array.isArray(knownState.images)) files.push(...knownState.images.slice(0, 3));
    if (!knownState) {
      for (const flow of matching) {
        const { state } = await this.desk.platform.runDetail({ id: flow.id }).catch(() => ({}));
        if (Array.isArray(state?.images)) files.push(...state.images.slice(0, 3));
      }
    }
    const keys = [];
    const errors = new Set();
    for (const file of [...new Set(files)].slice(0, 3)) {
      try {
        const { bytes } = await readWorkspaceImage(item.workspace.cwd, file);
        keys.push(await transport.uploadImage(bytes));
      } catch (error) {
        errors.add(error.code === "FEISHU_RESOURCE_PERMISSION" ? error.message : "有结果图片无法读取或发送。");
      }
    }
    return { keys, text: [summary, ...errors].filter(Boolean).join("\n\n") || "任务已完成。" };
  }
}

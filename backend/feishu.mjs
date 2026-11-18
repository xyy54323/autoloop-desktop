import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../shared/atomic-file.mjs";
import { feishuEvent, feishuSource } from "../shared/feishu.mjs";

const lifetime = 24 * 60 * 60 * 1000;
const finished = new Set(["done", "nothing", "cancelled"]);

export function privateText(event) {
  const { sender, message } = event || {};
  const owner = sender?.sender_id?.open_id;
  if (sender?.sender_type !== "user" || message?.chat_type !== "p2p" || message.message_type !== "text") return null;
  if (!/^ou_[a-zA-Z0-9_-]{1,100}$/.test(owner || "") || !/^oc_[a-zA-Z0-9_-]{1,100}$/.test(message.chat_id || "") ||
      !/^om_[a-zA-Z0-9_-]{1,100}$/.test(message.message_id || "")) return null;
  const timestamp = Number(message.create_time);
  if (!Number.isFinite(timestamp) || timestamp < Date.now() - lifetime) return null;
  try {
    const text = JSON.parse(message.content)?.text;
    if (typeof text === "string" && text.trim()) return { owner, chat: message.chat_id, id: message.message_id, text: text.trim() };
  } catch { /* Malformed message content is not accepted. */ }
  return null;
}

export class FeishuConnection {
  constructor({ desk, secureStorage, createTransport }) {
    this.desk = desk;
    this.secureStorage = secureStorage;
    this.createTransport = createTransport ?? (async options => (await import("./feishu-transport.mjs")).feishuTransport(options));
    this.file = path.join(desk.home, "desk", "feishu.json");
    this.operations = Promise.resolve();
    this.phase = "disconnected";
    this.problem = "";
    this.generation = 0;
    this.settings = { enabled: false, deliveries: [] };
    this.loaded = this.load();
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.file, "utf8"));
      if (data.version !== 1 || !Array.isArray(data.deliveries)) throw new Error("invalid settings");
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
    const { appId, appSecret, owner, deliveries } = this.settings;
    return {
      appId: appId || "", hasSecret: Boolean(appSecret), bound: Boolean(owner),
      enabled: this.settings.enabled === true,
      phase: this.phase, problem: this.problem, pending: deliveries.filter(item => !item.doneAt).length,
      code: this.pairing?.until > Date.now() ? this.pairing.code : "",
    };
  }

  encrypt(value) { return this.secureStorage.encryptString(value).toString("base64"); }
  decrypt(value) { return this.secureStorage.decryptString(Buffer.from(value, "base64")); }

  assertStorage() {
    if (!this.secureStorage.isEncryptionAvailable() || this.secureStorage.getSelectedStorageBackend?.() === "basic_text")
      throw new Error("系统凭据加密不可用。");
    if (this.loadFailed) throw new Error(this.problem);
  }

  connect(input = {}) {
    return this.queue(async () => {
      this.assertStorage();
      const id = typeof input.appId === "string" ? input.appId.trim() : "";
      const supplied = typeof input.appSecret === "string" ? input.appSecret.trim() : "";
      const sameApp = id === this.settings.appId;
      if (!/^cli_[a-zA-Z0-9]{8,80}$/.test(id)) throw new Error("请填写有效的 App ID。");
      if (supplied && !/^[a-zA-Z0-9_-]{12,200}$/.test(supplied)) throw new Error("请填写有效的 App Secret。");
      if (!supplied && !(sameApp && this.settings.appSecret)) throw new Error("请填写 App Secret。");
      if (!sameApp && this.settings.deliveries.some(item => !item.doneAt)) throw new Error("请等待当前飞书任务回复后再换应用。");
      const secret = supplied || this.decrypt(this.settings.appSecret);
      const settings = {
        ...this.settings, enabled: true, appId: id, appSecret: this.encrypt(secret),
        ...(sameApp ? {} : { owner: null, chat: null, deliveries: [] }),
      };
      await this.open(settings, secret, true);
      return this.status();
    });
  }

  startSaved() {
    return this.queue(async () => {
      if (!this.settings.enabled) return;
      try {
        this.assertStorage();
        await this.open(this.settings, this.decrypt(this.settings.appSecret), false);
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
        this.problem = phase === "failed" ? "飞书长连接失败，请检查应用凭据后重连。" : "";
        if (phase === "connected") this.pollSoon();
      },
      onMessage: event => this.queue(() => this.receive(event, generation)),
    });
    try {
      if (verify) {
        try { await transport.verify(); }
        catch { throw new Error("无法验证飞书应用，请检查新 App ID、App Secret 和网络。"); }
      }
      let { rules, revision } = await this.desk.configuration();
      if (rules.sources[feishuSource]?.adapter) throw new Error("本机飞书事件来源已被其他接入使用。");
      if (!settings.sourceKey) {
        await this.desk.request("/v1/state");
        settings = { ...settings, sourceKey: this.encrypt(await this.desk.createFeishuSourceKey()) };
        // Save the key even if a concurrent edit delays source registration.
        await this.save({ ...settings, enabled: false });
        ({ rules, revision } = await this.desk.configuration());
      }
      if (!Object.hasOwn(rules.sources, feishuSource)) {
        await this.desk.mutate(revision, draft => { draft.sources[feishuSource] = { name: "飞书" }; });
      }
      const sourceKey = this.decrypt(settings.sourceKey);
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

  close() {
    this.generation++;
    clearInterval(this.timer);
    this.transport?.close();
    this.transport = null;
    this.sourceKey = null;
    this.pairing = null;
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
      this.pairing = { code: `绑定 ${randomBytes(6).toString("hex")}`, until: Date.now() + 5 * 60 * 1000 };
      return this.status();
    });
  }

  async receive(event, generation) {
    if (!this.transport || this.generation !== generation) return;
    const message = privateText(event);
    if (!message) return;
    const { owner, chat, id, text } = message;
    if (text === this.pairing?.code && this.pairing.until > Date.now()) {
      const sameChat = owner === this.settings.owner && chat === this.settings.chat;
      await this.save({ ...this.settings, owner, chat, deliveries: sameChat ? this.settings.deliveries : [] });
      this.pairing = null;
      return;
    }
    if (owner !== this.settings.owner || chat !== this.settings.chat || text.startsWith("绑定 ")) return;
    if (this.settings.deliveries.some(item => item.id === id)) return;
    if (this.settings.deliveries.filter(item => !item.doneAt).length >= 50) {
      this.problem = "待回复的飞书消息已满，请在任务完成后重发。";
      return;
    }
    const now = Date.now();
    const deliveries = this.settings.deliveries.filter(item => !item.doneAt || now - item.doneAt < lifetime);
    deliveries.push({ id, text: Array.from(text).slice(0, 4000).join(""), uuid: randomUUID(), at: now });
    await this.save({ ...this.settings, deliveries });
    this.pollSoon();
  }

  pollSoon() {
    if (this.polling || this.phase !== "connected" || !this.settings.deliveries.some(item => !item.doneAt)) return;
    this.polling = true;
    void this.queue(() => this.poll()).catch(() => { this.problem = "飞书消息处理暂时失败，稍后重试。"; })
      .finally(() => { this.polling = false; });
  }

  async poll() {
    if (this.phase !== "connected") return;
    const transport = this.transport;
    const credential = { sourceKey: this.sourceKey };
    const deliveries = structuredClone(this.settings.deliveries);
    const pending = deliveries.filter(item => !item.doneAt);
    if (!pending.length) return;
    const start = (this.pollOffset || 0) % pending.length;
    const batch = pending.slice(start).concat(pending.slice(0, start)).slice(0, 5);
    this.pollOffset = start + batch.length;
    let flows;
    let changed = false;
    for (const item of batch) {
      if (transport !== this.transport) return;
      try {
        if (!item.eventId) {
          const identity = createHash("sha256").update(`${this.settings.appId}:${item.id}`).digest("hex");
          const event = await this.desk.request("/v1/events", {
            id: identity, type: feishuEvent, subject: identity, summary: "飞书私聊消息", detail: item.text,
          }, credential);
          if (!Number.isSafeInteger(event.event) || event.event < 1) throw new Error("invalid event id");
          item.eventId = event.event;
          delete item.text;
          changed = true;
        }
        const result = await this.desk.request(`/v1/events/${item.eventId}`, undefined, credential);
        let reply;
        if (!result.routed?.length) {
          reply = result.paused?.length ? "匹配的任务已暂停。" : "没有任务匹配这条消息。请在 Autoloop 配置「飞书」事件来源。";
        } else if (Date.now() - item.at > lifetime) {
          reply = "任务尚未返回结果，请在 Autoloop 查阅运行记录。";
        } else if (result.runs?.length && result.runs.every(run => finished.has(run.state))) {
          flows ??= (await this.desk.platform.snapshot({ all: true })).runs;
          const outputs = result.runs.map(run => {
            const flow = flows.find(flow => (flow.originAutoloopRun ?? flow.autoloopRun) === run.run);
            if (run.state === "cancelled" || flow?.state === "cancelled") return "任务已停止。";
            if (flow && !["done", "failed"].includes(flow.state)) return null;
            if (flow?.state === "failed") return "工作流执行失败，请在 Autoloop 查看详情。";
            if (run.summary === null) return "任务已结束，可以在 Autoloop 查看详情。";
            return flow?.summary || run.summary || "任务已结束，可以在 Autoloop 查看详情。";
          });
          if (outputs.every(Boolean)) reply = outputs.join("\n\n");
        }
        if (!reply || transport !== this.transport) continue;
        await transport.reply(item.id, Array.from(reply).slice(0, 4000).join(""), item.uuid);
        item.doneAt = Date.now();
        changed = true;
        this.problem = "";
      } catch {
        this.problem = "飞书任务或回复暂时无法确认，稍后重试。";
        break;
      }
    }
    if (changed) await this.save({ ...this.settings, deliveries });
  }
}

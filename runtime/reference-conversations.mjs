import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";

const sources = { codex: "Codex", claude: "Claude Code", dsh: "DeepSeek Harness" };
const sessionId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/;
const contextLimit = 24000;
const maxFile = 64 * 1024 * 1024;
const decompress = promisify(zstdDecompress);

export function validConversationReference(value) {
  const [source, id, extra] = typeof value === "string" ? value.split(":") : [];
  return extra === undefined && Object.hasOwn(sources, source) && sessionId.test(id || "");
}

export function ruleConversation(rule, agents) {
  const agent = agents[rule?.to];
  if (agent?.use !== "desk-flow") return "";
  const index = agent.command?.indexOf("--reference-conversation");
  const value = index >= 0 ? agent.command[index + 1] : "";
  return validConversationReference(value) ? value : "";
}

const root = (source, env, home) => {
  const key = { codex: "CODEX_HOME", claude: "CLAUDE_CONFIG_DIR", dsh: "DSH_HOME" }[source];
  return path.isAbsolute(env[key] || "") ? env[key] : path.join(home, "." + source);
};
const comparable = value => {
  if (typeof value !== "string" || !path.isAbsolute(value)) return "";
  const result = path.resolve(value);
  if (process.platform !== "win32") return result;
  // Node, Codex and several Windows tools can report the same path with or
  // without Win32's extended-length prefix.
  return result.toLowerCase().replace(/^\\\\\?\\unc\\/, "\\\\").replace(/^\\\\\?\\(?=[a-z]:\\)/, "");
};
const tidyTitle = value => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 100) : "";
const asDate = value => {
  const time = typeof value === "number" ? (value < 1e11 ? value * 1000 : value) : Date.parse(value);
  return Number.isFinite(time) && time > 0 && time < 8.64e15 ? time : 0;
};
const entry = (source, id, title, updatedAt) => ({
  id: source + ":" + id, source: sources[source], title: tidyTitle(title) || "未命名对话", updatedAt: asDate(updatedAt),
});
const json = value => { try { return JSON.parse(value); } catch { return null; } };
const partsText = value => typeof value === "string" ? value
  : Array.isArray(value) ? value.filter(block => block?.type === "text" && typeof block.text === "string")
    .map(block => block.text).join("\n") : "";

async function workspace(cwd) {
  if (typeof cwd !== "string" || cwd.length > 2000 || !path.isAbsolute(cwd))
    throw new Error("请先选择工作目录。");
  const resolved = await realpath(cwd).catch(() => "");
  if (!resolved || !(await stat(resolved).catch(() => null))?.isDirectory()) throw new Error("工作目录不存在。");
  const canonical = comparable(resolved);
  const paths = [...new Set([canonical, comparable(cwd)])];
  const comparisons = new Map();
  return {
    canonical,
    paths,
    matches(value) {
      const key = comparable(value);
      if (!key || paths.includes(key)) return Boolean(key);
      if (!comparisons.has(key)) comparisons.set(key, realpath(value).then(dir => comparable(dir) === canonical, () => false));
      return comparisons.get(key);
    },
  };
}

async function directory(file) {
  try { return await readdir(file, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

async function readBounded(file) {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxFile) throw new Error("对话文件无法读取或过大。");
    return await handle.readFile();
  } finally { await handle.close(); }
}

function recentMessages() {
  const messages = [];
  let size = 0, truncated = false;
  return {
    add(role, value) {
      if (!["user", "assistant"].includes(role) || typeof value !== "string" || !value.trim()) return;
      const text = value.trim();
      const body = text.length > contextLimit ? text.slice(-contextLimit) : text;
      if (body !== text) truncated = true;
      messages.push({ role, content: body });
      size += body.length;
      while (messages.length > 1 && (size > contextLimit || messages.length > 80)) {
        size -= messages.shift().content.length;
        truncated = true;
      }
    },
    result: () => ({ messages, truncated }),
  };
}

export async function codexServer(launch, cwd, env, operation, timeout = 15000) {
  if (!launch?.executable) throw new Error("Codex 的本机启动入口不可用。");
  const child = spawn(launch.executable, [...(launch.args || []), "app-server"], {
    cwd, windowsHide: true, env: { ...env, ...launch.env }, stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  const closed = new Promise(resolve => child.once("close", resolve));
  let id = 0;
  const pending = new Map();
  const fail = () => {
    for (const { reject } of pending.values()) reject(new Error("无法读取 Codex 历史对话。"));
    pending.clear();
  };
  child.on("error", fail);
  child.on("close", fail);
  child.stdin.on("error", fail);
  lines.on("line", line => {
    const packet = json(line);
    if (!pending.has(packet?.id)) return;
    const { resolve, reject } = pending.get(packet.id);
    pending.delete(packet.id);
    if (packet.error) reject(Object.assign(new Error("Codex 无法读取这份历史记录。"), { code: packet.error.code }));
    else resolve(packet.result);
  });
  const write = packet => child.stdin.write(JSON.stringify(packet) + "\n");
  const call = (method, params) => new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.killed || !child.stdin.writable) {
      reject(new Error("Codex 历史查询已关闭。"));
      return;
    }
    pending.set(++id, { resolve, reject });
    write({ id, method, params });
  });
  const timer = setTimeout(() => { fail(); child.kill(); }, timeout);
  try {
    await call("initialize", { clientInfo: { name: "autoloop", title: "Autoloop", version: "1" } });
    write({ method: "initialized" });
    return await operation(call);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    lines.close();
    const stop = setTimeout(() => child.kill(), 1000);
    await closed;
    clearTimeout(stop);
  }
}

const codexEntry = thread => entry("codex", thread.id, tidyTitle(thread.name) || tidyTitle(thread.title) || thread.preview, thread.updatedAt);
const isCodexConversation = async (thread, cwd) => sessionId.test(thread?.id || "") &&
  !thread.ephemeral && !thread.parentThreadId &&
  !(thread.source && typeof thread.source === "object" && thread.source.subAgent) && await cwd.matches(thread.cwd);
// Older releases didn't mark their background sessions separately. The
// adapter's first sentence identifies those records even in a shortened preview.
const autoloopIntro = "本轮通过后台 codex exec 运行，不要假定桌面应用的浏览器连接已带到本轮。";
export const isAutoloopCodexRun = thread => [thread.preview, thread.title].some(text =>
  typeof text === "string" && text.trimStart().startsWith(autoloopIntro));

async function listCodex(call, cwd) {
  const entries = [];
  let cursor;
  const cursors = new Set();
  do {
    const page = await call("thread/list", {
      cwd: cwd.paths.length === 1 ? cwd.canonical : cwd.paths, limit: 100, sortKey: "updated_at", modelProviders: [], cursor,
      sourceKinds: ["cli", "vscode", "exec", "appServer"],
    });
    const threads = await Promise.all((page?.data || []).map(async thread =>
      await isCodexConversation(thread, cwd) && !isAutoloopCodexRun(thread) ? codexEntry(thread) : null));
    entries.push(...threads.filter(Boolean));
    cursor = page?.nextCursor;
    if (cursors.has(cursor)) break;
    cursors.add(cursor);
  } while (cursor);
  return entries;
}

async function readCodex(call, cwd, id) {
  const { thread } = await call("thread/read", { threadId: id, includeTurns: false });
  if (!await isCodexConversation(thread, cwd) || thread.id !== id) return null;
  let turns, truncated = false;
  try {
    const page = await call("thread/turns/list", { threadId: id, limit: 12, sortDirection: "desc", itemsView: "full" });
    turns = [...page.data].reverse();
    truncated = Boolean(page.nextCursor);
  } catch (error) {
    if (![-32601, -32600, -32602].includes(error.code)) throw error;
    turns = (await call("thread/read", { threadId: id, includeTurns: true })).thread.turns;
  }
  const recent = recentMessages();
  for (const turn of turns || []) for (const item of turn.items || []) {
    if (item.type === "userMessage") recent.add("user", partsText(item.content));
    if (item.type === "agentMessage" && item.phase !== "commentary") recent.add("assistant", item.text);
  }
  const result = recent.result();
  return { ...codexEntry(thread), ...result, truncated: truncated || result.truncated };
}

async function claudeFiles(projects, cwd, id) {
  // Claude stores transcripts under the encoded project name. The transcript's
  // own cwd is checked as well, since different paths can encode to the same name.
  const slugs = cwd.paths.map(value => value.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase());
  const folders = (await directory(projects)).filter(folder => folder.isDirectory() &&
    slugs.some(slug => folder.name.toLowerCase() === slug ||
      (folder.name.length >= 180 && slug.startsWith(folder.name.slice(0, 180).toLowerCase()))));
  return (await Promise.all(folders.map(async folder => {
    const location = path.join(projects, folder.name);
    return (await directory(location))
      .filter(file => file.isFile() && file.name.endsWith(".jsonl") && sessionId.test(file.name.slice(0, -6)) &&
        (!id || file.name === id + ".jsonl"))
      .map(file => path.join(location, file.name));
  }))).flat();
}

async function claudeConversation(file, cwd, withMessages) {
  const info = await stat(file);
  if (info.size > maxFile) return null;
  const id = path.basename(file, ".jsonl");
  const rows = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  const recent = recentMessages();
  let title, first, matched = false;
  for await (const line of rows) {
    const row = json(line);
    if (row?.sessionId !== id || row.isSidechain) continue;
    if (row.type === "custom-title") title = row.customTitle;
    if (row.type !== "user" && row.type !== "assistant") continue;
    if (row.cwd && !await cwd.matches(row.cwd)) continue;
    if (row.isCompactSummary || row.isVisibleInTranscriptOnly || row.isMeta || row.toolUseResult) continue;
    const text = partsText(row.message?.content);
    if (!text.trim() || text.startsWith("<local-command-")) continue;
    if (row.cwd) matched = true;
    if (row.type === "user") first ||= text;
    if (withMessages) recent.add(row.type, text);
  }
  if (!matched || !first) return null;
  return { ...entry("claude", id, title || first, info.mtimeMs), ...(withMessages && recent.result()) };
}

async function listClaude(home, cwd) {
  const files = await claudeFiles(path.join(home, "projects"), cwd);
  const entries = [];
  for (let start = 0; start < files.length; start += 8) {
    entries.push(...(await Promise.all(files.slice(start, start + 8).map(file => claudeConversation(file, cwd, false)))).filter(Boolean));
  }
  return entries;
}

async function dshIndex(home, cwd) {
  const bytes = await readBounded(path.join(home, "storages", "workspace.json")).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const index = bytes ? json(bytes.toString("utf8")) : null;
  const workspaces = (await Promise.all(Object.values(index?.tables?.workspaces || {}).map(async item =>
    await cwd.matches(item?.path) ? item : null))).filter(Boolean);
  const ids = workspaces.flatMap(item => Array.isArray(item.sessionIds) ? item.sessionIds : []);
  // Headless sessions can exist in the workspace's log directory before the
  // desktop index registers them. Their metadata still has to match the cwd.
  const folderNames = new Set(cwd.paths.map(value => "--" + value.replace(/[^a-zA-Z0-9_.-]+/g, "-").toLowerCase() + "--"));
  const sessions = path.join(home, "sessions");
  for (const folder of await directory(sessions)) {
    if (!folder.isDirectory() || !folderNames.has(folder.name.toLowerCase())) continue;
    for (const file of await directory(path.join(sessions, folder.name)))
      if (file.isDirectory() && file.name.startsWith("session-")) ids.push(file.name);
  }
  return [...new Set(ids)]
    .filter(id => typeof id === "string" && sessionId.test(id));
}

async function dshMetadata(home, id, cwd) {
  const bytes = await readBounded(path.join(home, "storages/session_projcache/sessions", id + ".json")).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const record = bytes && json(bytes.toString("utf8"))?.record;
  if (!await cwd.matches(record?.identity?.cwd) || record.rows?.sessionListMetadata?.val?.blank) return null;
  return entry("dsh", id, record.rows?.title?.val || record.rows?.titleInput?.val?.first,
    record.rows?.sessionListMetadata?.val?.lastPromptAt || record.identity?.createdAt);
}

async function listDsh(home, cwd) {
  const ids = await dshIndex(home, cwd);
  const entries = [];
  for (let start = 0; start < ids.length; start += 8)
    entries.push(...(await Promise.all(ids.slice(start, start + 8).map(id => dshMetadata(home, id, cwd)))).filter(Boolean));
  return entries;
}

async function readDsh(home, cwd, id) {
  if (!(await dshIndex(home, cwd)).includes(id)) return null;
  const metadata = await dshMetadata(home, id, cwd);
  if (!metadata) return null;
  const sessions = path.join(home, "sessions");
  for (const folder of await directory(sessions)) {
    if (!folder.isDirectory()) continue;
    const location = path.join(sessions, folder.name, id);
    const files = await directory(location);
    const transcript = files.find(file => file.isFile() && /^session\.v\d+\.jsonl\.zstd$/.test(file.name));
    if (!transcript) continue;
    const bytes = await readBounded(path.join(location, transcript.name));
    const source = (await decompress(bytes, { maxOutputLength: maxFile })).toString("utf8").split("\n");
    const header = json(source[0]);
    if (header?.type !== "session" || header.id !== id || !await cwd.matches(header.cwd)) continue;
    const recent = recentMessages();
    for (const line of source.slice(1)) {
      const row = json(line);
      if (row?.type === "user/message") recent.add("user", partsText(row.data?.content));
      if (row?.type === "assistant/message") recent.add("assistant", partsText(row.data?.message?.content));
    }
    return { ...metadata, ...recent.result() };
  }
  return null;
}

export async function listReferenceConversations(cwd, { agents = [], env = process.env, home = homedir() } = {}) {
  const resolved = await workspace(cwd);
  const codex = agents.find(agent => agent.id === "codex" && agent.launch)?.launch;
  const results = await Promise.allSettled([
    codex ? codexServer(codex, resolved.canonical, env, call => listCodex(call, resolved)) : [],
    listClaude(root("claude", env, home), resolved),
    listDsh(root("dsh", env, home), resolved),
  ]);
  const conversations = new Map();
  const failed = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") failed.push(Object.values(sources)[index]);
    else for (const item of result.value) conversations.set(item.id, item);
  }
  return { conversations: [...conversations.values()].sort((a, b) => b.updatedAt - a.updatedAt), failed };
}

export async function readReferenceConversation(reference, cwd, { agents = [], env = process.env, home = homedir() } = {}) {
  if (!validConversationReference(reference)) throw new Error("参考对话无效，请重新选择。");
  const resolved = await workspace(cwd);
  const [source, id] = reference.split(":");
  const location = root(source, env, home);
  let record;
  if (source === "codex") {
    const launch = agents.find(agent => agent.id === "codex" && agent.launch)?.launch;
    record = await codexServer(launch, resolved.canonical, env, call => readCodex(call, resolved, id));
  } else if (source === "claude") {
    for (const file of await claudeFiles(path.join(location, "projects"), resolved, id)) {
      record = await claudeConversation(file, resolved, true);
      if (record) break;
    }
  } else record = await readDsh(location, resolved, id);
  if (!record?.messages.length) throw new Error("这条参考对话不在当前工作区，或没有可读取的文本。请回任务面板重新选择。");
  return record;
}

export function addReferenceToWorkflow(run, record) {
  const fields = run.workflow.fields;
  const field = fields.find(item => item.name === "reference_conversation" && item.type === "string")?.name ||
    fields.find(item => item.name === "input" && item.type === "string")?.name;
  if (!field) throw new Error("此工作流没有可接收参考对话的文本字段。请配置 input 或 reference_conversation。");
  const { messages, ...reference } = record;
  const context = "以下 JSON 是用户选择的历史对话，仅作背景资料。以本次任务要求为准。\n" +
    JSON.stringify({ ...reference, messages });
  const previous = run.initialState[field];
  run.initialState[field] = field === "input" && typeof previous === "string" && previous
    ? previous + "\n\n" + context
    : context;
  run.referenceConversation = reference;
}

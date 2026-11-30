import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, realpath, rm, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { historyKey, workflowFinished } from "../shared/history.mjs";
import { ruleConversation } from "../runtime/reference-conversations.mjs";
import { planCodexHistory, purgeCodexHistory } from "./history-sessions.mjs";

const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const workflowId = /^[a-z0-9][a-z0-9_-]{0,80}$/i;
const workerAttempt = /^(\d+)-\d+$/;
const absent = error => { if (error.code === "ENOENT") return null; throw error; };
const info = file => lstat(file).catch(absent);
const entries = dir => readdir(dir, { withFileTypes: true }).catch(absent).then(result => result || []);
const json = async file => (await info(file))?.isFile() ? JSON.parse(await readFile(file, "utf8")) : null;
const add = (set, value) => { if (typeof value === "string" && threadId.test(value)) set.add(value); };
async function scanEntries(dir, inspect) {
  const contents = await entries(dir);
  for (let index = 0; index < contents.length; index += 8)
    await Promise.all(contents.slice(index, index + 8).map(inspect));
}

function contains(root, dir) {
  const relative = path.relative(root, dir);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function plainDirectory(dir) {
  return (await info(dir))?.isDirectory() && path.relative(dir, await realpath(dir)) === "";
}

async function treeBytes(dir) {
  const children = await entries(dir);
  if (children.some(node => node.isSymbolicLink())) return null;
  const sizes = await Promise.all(children.map(async node => {
    const file = path.join(dir, node.name);
    if (node.isDirectory()) return treeBytes(file);
    return node.isFile() ? (await info(file))?.size || 0 : 0;
  }));
  return sizes.includes(null) ? null : sizes.reduce((sum, size) => sum + size, 0);
}

async function traceSessions(file, sessions, wrapped) {
  if (!(await info(file))?.isFile()) return;
  const accept = line => {
    if (!line.includes("thread.started")) return;
    let record;
    try { record = JSON.parse(line); } catch { return; }
    const event = wrapped ? record.agent === "codex" && record.event : record;
    if (event?.type === "thread.started") add(sessions, event.thread_id);
  };
  let pending = "";
  for await (const chunk of createReadStream(file, { encoding: "utf8", highWaterMark: 256 * 1024 })) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    for (const line of lines) accept(line);
  }
  if (pending) accept(pending);
}

async function workflowSessions(dir, sessions) {
  const traceDir = path.join(dir, "agent-traces");
  if (await plainDirectory(traceDir)) {
    for (const file of await entries(traceDir))
      if (file.isFile() && file.name.endsWith(".jsonl")) await traceSessions(path.join(traceDir, file.name), sessions, true);
  }
  const cacheDir = path.join(dir, "agent-cache");
  if (await plainDirectory(cacheDir)) {
    for (const file of await entries(cacheDir)) {
      if (!file.isFile() || !/^[0-9a-f]{64}\.json(?:\.step-\d+)?$/i.test(file.name)) continue;
      const saved = await json(path.join(cacheDir, file.name)).catch(error => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      add(sessions, saved?.session);
    }
  }
  const router = await json(path.join(dir, "router-agent.json")).catch(error => {
    if (error instanceof SyntaxError) return null;
    throw error;
  });
  add(sessions, router?.session);
}

async function retainSessions(home, rules, protectedIds) {
  for (const rule of rules.rules) {
    const reference = ruleConversation(rule, rules.agents);
    if (reference.startsWith("codex:")) add(protectedIds, reference.slice(6));
  }
  const dir = path.join(home, "desk", "agent-sessions");
  const file = path.join(dir, "sessions.sqlite");
  if (!await plainDirectory(dir) || !(await info(file))?.isFile()) return;
  const db = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sessions' AND type = 'table'").get())
      for (const row of db.prepare("SELECT DISTINCT session FROM sessions").all()) add(protectedIds, row.session);
  } finally { db.close(); }
}

export async function historyFiles(desk, { state, platform, selected }) {
  if (!selected.workflow.size && !selected.native.size)
    return { files: [], codex: { sessions: [] }, blocked: new Set() };
  // A Windows install data path may use an 8.3 alias or a junction. Resolve
  // the trusted root once. Each managed child must still resolve to itself.
  const home = await realpath(desk.home);
  const activeSources = new Set();
  const pendingDir = path.join(home, "desk", "task-followups");
  if (await plainDirectory(pendingDir)) {
    for (const entry of await entries(pendingDir)) {
      if (!entry.isFile() || !/^[0-9a-f]{40}\.json$/i.test(entry.name)) continue;
      const task = await json(path.join(pendingDir, entry.name));
      if (task && !task.finishedAt) {
        activeSources.add(task.retryOf);
        activeSources.add(task.previousRunId);
      }
    }
  }
  const { rules } = await desk.configuration();
  const workspaces = [
    ...rules.rules.map(item => item.cwd),
    ...(platform.workspaces || []).map(item => item.cwd),
    ...platform.workflows.flatMap(item => [item.draft?.cwd, item.published?.cwd]),
  ].filter(dir => typeof dir === "string" && path.isAbsolute(dir));
  const protectedDirs = new Set(await Promise.all(workspaces.map(async dir => await realpath(dir).catch(() => path.resolve(dir)))));
  const protectedIds = new Set(), files = [], blocked = new Set();
  const flowDir = path.join(home, "desk", "runs");
  const workerDir = path.join(home, "worker", "runs");
  await retainSessions(home, rules, protectedIds);
  const knownFlows = new Map(platform.runs.map(run => [run.id, run]));
  const scans = [];
  let completeSessionScan = true;
  const resolveWorkspace = new Map();
  if (await plainDirectory(flowDir)) {
    await scanEntries(flowDir, async entry => {
      if (!workflowId.test(entry.name)) return;
      const run = knownFlows.get(entry.name);
      const dir = path.join(flowDir, entry.name);
      if (!entry.isDirectory() || !await plainDirectory(dir)) {
        if (entry.isSymbolicLink()) completeSessionScan = false;
        if (run) blocked.add(historyKey(run));
        return;
      }
      const record = await json(path.join(dir, "run.json")).catch(error => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      if (record && !workflowFinished({ state: record.status })) {
        activeSources.add(record.retryOf);
        activeSources.add(record.previousRunId);
      }
      if (typeof record?.cwd === "string" && path.isAbsolute(record.cwd)) {
        if (!resolveWorkspace.has(record.cwd))
          resolveWorkspace.set(record.cwd, realpath(record.cwd).catch(() => path.resolve(record.cwd)));
        protectedDirs.add(await resolveWorkspace.get(record.cwd));
      }
      const ids = new Set();
      await workflowSessions(dir, ids);
      const reference = record?.referenceConversation?.id;
      if (typeof reference === "string" && reference.startsWith("codex:")) add(protectedIds, reference.slice(6));
      scans.push({ key: run && historyKey(run), run, record, dir, ids });
    });
  } else if (await info(flowDir)) {
    completeSessionScan = false;
    for (const key of selected.workflow) blocked.add(key);
  }
  for (const group of scans) {
    const { key, run, record, dir, ids } = group;
    if (!selected.workflow.has(key)) {
      for (const id of ids) protectedIds.add(id);
      continue;
    }
    const valid = record?.createdAt === run.createdAt && workflowFinished({ state: record.status }) &&
      !activeSources.has(run.id) && ![...protectedDirs].some(cwd => contains(dir, cwd));
    const bytes = valid ? await treeBytes(dir) : null;
    if (bytes === null) {
      blocked.add(key);
      for (const id of ids) protectedIds.add(id);
    } else files.push({ key, kind: "workflow", dir, ids, bytes });
  }
  const native = new Map(state.runs.map(item => [String(item.id), item]));
  const resumeRules = new Set(rules.rules.filter(rule => rule.resume).map(rule => rule.name));
  for (const run of state.runs) {
    if (selected.native.has(historyKey(run)) && !resumeRules.has(run.rule)) continue;
    add(protectedIds, run.session);
    if (typeof run.link === "string" && run.link.startsWith("codex://threads/")) add(protectedIds, run.link.slice(16));
  }
  if (await plainDirectory(workerDir)) {
    await scanEntries(workerDir, async entry => {
      const match = workerAttempt.exec(entry.name);
      if (!match) return;
      const run = native.get(match[1]);
      const key = run && historyKey(run);
      const dir = path.join(workerDir, entry.name);
      if (!entry.isDirectory() || !await plainDirectory(dir)) {
        if (entry.isSymbolicLink()) completeSessionScan = false;
        if (key) blocked.add(key);
        return;
      }
      const ids = new Set();
      for (const file of await entries(dir)) if (file.isFile() && /^stdout-\d+\.log$/.test(file.name))
        await traceSessions(path.join(dir, file.name), ids, false);
      add(ids, run?.session);
      if (selected.native.has(key) && ![...protectedDirs].some(cwd => contains(dir, cwd))) {
        const bytes = await treeBytes(dir);
        if (bytes !== null) {
          files.push({ key, kind: "native", dir, ids, bytes });
          return;
        }
        blocked.add(key);
      }
      for (const id of ids) protectedIds.add(id);
    });
  } else if (await info(workerDir)) {
    completeSessionScan = false;
    for (const key of selected.native) blocked.add(key);
  }
  const candidates = new Set(files.flatMap(item => [...item.ids]).filter(id => completeSessionScan && !protectedIds.has(id)));
  const codex = await planCodexHistory(platform.agents, candidates);
  return { files, codex, blocked };
}

async function deleteDirectory(item) {
  if (!await plainDirectory(item.dir)) throw new Error("运行目录已变化");
  if (item.kind === "workflow") {
    const file = path.join(item.dir, "run.json");
    const record = await json(file);
    if (!record || historyKey({ id: path.basename(item.dir), createdAt: record.createdAt }) !== item.key ||
        !workflowFinished({ state: record.status })) throw new Error("运行记录已变化");
    // Keep the identity file available if a locked log prevents cleanup.
    for (const entry of await entries(item.dir)) if (entry.name !== "run.json")
      await rm(path.join(item.dir, entry.name), { recursive: true, force: true, maxRetries: 2 });
    await unlink(file);
    await rmdir(item.dir);
  } else {
    await rm(item.dir, { recursive: true, force: true, maxRetries: 2 });
  }
}

export async function removeHistoryFiles(plan) {
  const codex = await purgeCodexHistory(plan.codex);
  const failed = new Set(plan.blocked);
  let removedFolders = 0, bytes = codex.bytes;
  for (const file of plan.files) {
    if (failed.has(file.key) || [...file.ids].some(id => codex.failed.has(id))) {
      failed.add(file.key);
      continue;
    }
    try {
      await deleteDirectory(file);
      removedFolders++;
      bytes += file.bytes;
    } catch { failed.add(file.key); }
  }
  return { failed, removedFolders, removedSessions: codex.deleted, failedSessions: codex.failed.size, bytes };
}

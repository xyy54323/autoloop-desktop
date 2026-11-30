import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, symlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeskService } from "../backend/service.mjs";
import { historyKey } from "../shared/history.mjs";

const createdAt = "2026-11-16T03:00:00.000Z";
const run = (id, state = "done", extra = {}) => ({ id, state, createdAt, rule: `task-${id}`, ...extra });
async function fixture(t, runs = []) {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "autoloop-history-"));
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const data = path.join(fixtureRoot, "data");
  const home = path.join(fixtureRoot, "data-alias");
  await mkdir(data);
  await symlink(data, home, process.platform === "win32" ? "junction" : "dir");
  await mkdir(path.join(home, "desk"));
  await writeFile(path.join(home, "config.json"), JSON.stringify({ url: "http://127.0.0.1:3350", owner: "fixture-only" }));
  await writeFile(path.join(home, "rules.json"), JSON.stringify({ rules: [], agents: {}, timezone: "Asia/Shanghai" }));
  await writeFile(path.join(home, "desk/platform.json"), JSON.stringify({ version: 1, agents: [], workflows: [], router: {} }));
  const state = { seq: 1, runs, cards: [], spending: { today: { tokens: 123, cost: 0 } } };
  const calls = [];
  const options = { home, fetch: async url => {
    calls.push(url.toString());
    const before = Number(url.searchParams.get("before") || Infinity);
    const sorted = state.runs.filter(run => run.id < before).sort((a, b) => b.id - a.id);
    const page = sorted.slice(0, 2);
    return { ok: true, json: async () => structuredClone({ ...state, runs: page, hasMore: sorted.length > 2, nextBefore: sorted.length > 2 ? page.at(-1).id : null }) };
  } };
  const service = new DeskService(options);
  const flow = async (id, nativeId, status = "done", workflowId = "flow-a") => {
    const folder = path.join(home, "desk/runs", id);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "run.json"), JSON.stringify({ workflowId, workflow: { name: workflowId }, autoloopRun: nativeId, status, createdAt }));
    return folder;
  };
  return { home, state, service, options, calls, flow };
}

test("deleting history removes linked run files while preserving usage and the rule", async t => {
  const f = await fixture(t, [run(1), run(2)]);
  const folder = await f.flow("linked", 1);
  const worker = path.join(f.home, "worker/runs/1-1");
  await mkdir(worker, { recursive: true });
  await writeFile(path.join(worker, "stdout-0.log"), "a log");
  await writeFile(path.join(folder, "checkpoints.sqlite"), "a checkpoint");
  const beforeRules = await readFile(path.join(f.home, "rules.json"), "utf8");
  const selection = { kind: "native", id: 1, createdAt };
  const preview = await f.service.historyCleanupPreview(selection);
  assert.equal(preview.folders, 2);
  assert(preview.bytes > 0);
  assert(await stat(folder));
  await f.service.deleteHistory({ ...selection, token: preview.token });
  const reopened = new DeskService(f.options);
  const snapshot = await reopened.snapshot();
  assert.deepEqual(snapshot.state.runs.map(run => run.id), [2]);
  assert.deepEqual(snapshot.platform.runs, []);
  assert.deepEqual(snapshot.state.spending, f.state.spending);
  await assert.rejects(stat(folder), { code: "ENOENT" });
  await assert.rejects(stat(worker), { code: "ENOENT" });
  assert.equal(await readFile(path.join(f.home, "rules.json"), "utf8"), beforeRules);
  await reopened.deleteHistory({ kind: "native", id: 1, createdAt });
  f.state.cards.push({ rule: "task-1" });
  assert.deepEqual((await reopened.snapshot()).state.runs.map(run => run.id), [2], "a later question on the same rule cannot resurrect deleted history");
  f.state.runs[0].createdAt = "2026-11-17T03:00:00.000Z";
  assert((await reopened.snapshot()).state.runs.some(run => run.id === 1), "a reused id with another creation time is a new record");
});

test("clearing legacy hidden history deletes only isolated Codex sessions through the provider", async t => {
  const f = await fixture(t, [run(1), run(2, "claimed")]);
  const hidden = await f.flow("hidden-by-old-version", 1);
  const active = await f.flow("active-run", 2, "running");
  const topic = path.join(f.home, "published-paper.md");
  await writeFile(topic, "project output");
  await writeFile(f.service.history.file, JSON.stringify({ version: 1, native: [historyKey(run(1))],
    workflow: [historyKey({ id: "hidden-by-old-version", createdAt })] }));
  const codex = path.join(f.home, "codex");
  const sessions = path.join(codex, "sessions");
  await mkdir(sessions, { recursive: true });
  const intro = "本轮通过后台 codex exec 运行，不要假定桌面应用的浏览器连接已带到本轮。";
  const ids = [1, 2, 3, 4].map(i => `00000000-1111-2222-3333-00000000000${i}`);
  const paths = {};
  const db = new DatabaseSync(path.join(codex, "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (id TEXT, rollout_path TEXT, name TEXT, source TEXT,
    preview TEXT, first_user_message TEXT, attached_thread_parent_id TEXT);
    CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);`);
  const insert = db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,NULL)");
  for (const [index, id] of ids.entries()) {
    paths[id] = path.join(sessions, id + ".jsonl");
    await writeFile(paths[id], "transcript");
    insert.run(id, paths[id], index === 2 ? "A manual chat" : null, "exec", intro, intro);
  }
  db.prepare("INSERT INTO thread_spawn_edges VALUES (?,?)").run(ids[3], "another-thread");
  db.close();
  for (const [folder, list] of [[hidden, ids], [active, [ids[1]]]]) {
    const parent = path.join(folder, "agent-traces");
    await mkdir(parent);
    await writeFile(path.join(parent, "agent.jsonl"), list.map(id =>
      JSON.stringify({ agent: "codex", event: { type: "thread.started", thread_id: id } })).join("\n"));
  }
  const launcher = path.join(f.home, "codex-fixture.mjs");
  const deletion = path.join(f.home, "deletion.log");
  const locked = path.join(f.home, "session-locked");
  await writeFile(launcher, `
    import { createInterface } from "node:readline";
    import { existsSync } from "node:fs";
    import { appendFile, unlink } from "node:fs/promises";
    const files = ${JSON.stringify(paths)};
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (!id) continue;
      const chosen = params?.threadId;
      if (method === "thread/delete") {
        if (existsSync(${JSON.stringify(locked)})) {
          console.log(JSON.stringify({ id, error: { code: -32600 } }));
          continue;
        }
        await appendFile(${JSON.stringify(deletion)}, chosen + "\\n");
        await unlink(files[chosen]);
      }
      const result = method === "thread/read" ? { thread: { id: chosen, source: "exec", preview: ${JSON.stringify(intro)} } } : {};
      console.log(JSON.stringify({ id, result }));
    }
  `);
  await writeFile(path.join(f.home, "desk/platform.json"), JSON.stringify({ version: 1, workflows: [], router: {},
    agents: [{ id: "codex", launch: { executable: process.execPath, args: [launcher], env: { CODEX_HOME: codex } } }] }));
  assert.equal((await f.service.snapshot()).history.hasHiddenFiles, true);
  const preview = await f.service.historyCleanupPreview({ clear: true });
  assert.equal(preview.sessions, 1);
  assert(await stat(paths[ids[0]]));
  await writeFile(locked, "");
  const partial = await f.service.clearHistory({ token: preview.token });
  assert.equal(partial.cleanup.failedSessions, 1);
  assert(await stat(hidden));
  await rm(locked);
  const result = await f.service.clearHistory({ token: preview.token });
  assert.equal(result.cleanup.removedSessions, 1);
  assert.equal((await readFile(deletion, "utf8")).trim(), ids[0]);
  await assert.rejects(stat(paths[ids[0]]), { code: "ENOENT" });
  for (const id of ids.slice(1)) assert(await stat(paths[id]));
  assert(await stat(active));
  assert(await stat(topic));
  await assert.rejects(stat(hidden), { code: "ENOENT" });
  assert.equal((await f.service.snapshot()).history.hasHiddenFiles, false);
});

test("a changed cleanup preview and a pending checkpoint reference preserve the run files", async t => {
  const f = await fixture(t, [run(1)]);
  const folder = await f.flow("checkpoint-owner", 1);
  const input = { kind: "workflow", id: "checkpoint-owner", createdAt };
  const preview = await f.service.historyCleanupPreview(input);
  await writeFile(path.join(folder, "checkpoints.sqlite"), "checkpoint changed");
  await assert.rejects(f.service.deleteHistory({ ...input, token: preview.token }), /重新确认/);
  await mkdir(path.join(f.home, "desk/task-followups"));
  await writeFile(path.join(f.home, "desk/task-followups", "a".repeat(40) + ".json"),
    JSON.stringify({ retryOf: "checkpoint-owner" }));
  assert.equal((await f.service.clearHistory()).cleanup.removedFolders, 0);
  assert(await stat(path.join(folder, "checkpoints.sqlite")));
  assert.equal((await f.service.getPlatform()).runs.length, 1);
});

test("a junction under the runs directory cannot expose its target to cleanup", async t => {
  const f = await fixture(t, [run(1)]);
  const output = path.join(f.home, "project");
  await mkdir(output);
  const marker = path.join(output, "run.json");
  await writeFile(marker, JSON.stringify({ status: "done", createdAt, autoloopRun: 1 }));
  const managed = path.join(f.home, "desk/runs");
  await mkdir(managed);
  await symlink(output, path.join(managed, "run-link"), process.platform === "win32" ? "junction" : "dir");
  const result = await f.service.clearHistory();
  assert.equal(result.cleanup.removedFolders, 0);
  assert(await stat(marker));
  assert.equal((await f.service.snapshot()).state.runs.length, 1);
});

test("clear preserves queued, running, unknown, pending questions and waiting workflows, including after they finish", async t => {
  const f = await fixture(t, [run(1), run(2, "queued"), run(3, "claimed"), run(4, "unknown"), run(5), run(6), run(7, "cancelled")]);
  f.state.cards.push({ rule: "task-5" });
  await f.flow("waiting", 6, "waiting");
  for (const id of [2, 3, 4, 5, 6]) await assert.rejects(f.service.deleteHistory({ kind: "native", id, createdAt }), /不能删除/);
  await assert.rejects(f.service.deleteHistory({ kind: "workflow", id: "waiting", createdAt }), /不能删除/);
  await f.service.clearHistory();
  const retained = (await f.service.history.collect()).runs;
  assert.equal(retained.length, 7, "scheduler data is retained");
  const hidden = await f.service.history.read();
  assert.deepEqual(new Set(hidden.native), new Set([historyKey(run(1)), historyKey(run(7))]));
  f.state.cards = [];
  f.state.runs.forEach(run => { run.state = "done"; });
  await f.flow("waiting", 6, "done");
  const fresh = f.service.history.present(await f.service.history.collect(), await f.service.platform.snapshot({ all: true }), hidden);
  assert.deepEqual(fresh.state.runs.map(run => run.id).sort(), [2, 3, 4, 5, 6]);
});

test("clear includes unloaded pages and more than 100 workflow records, and hidden pages have no empty load-more loop", async t => {
  const f = await fixture(t, Array.from({ length: 7 }, (_, index) => run(index + 1)));
  for (let index = 0; index < 102; index++) await f.flow(`flow-${index}`, 1);
  await f.service.clearHistory();
  const hidden = await f.service.history.read();
  assert.equal(hidden.native.length, 7);
  assert.equal(hidden.workflow.length, 102);
  const snapshot = await f.service.snapshot();
  assert.deepEqual(snapshot.state.runs, []);
  assert.equal(snapshot.state.hasMore, false);
  assert.equal(snapshot.state.nextBefore, null);
  assert.deepEqual((await f.service.getPlatform()).runs, []);
  f.state.runs.push(run(8));
  assert.deepEqual((await f.service.snapshot()).state.runs.map(run => run.id), [8]);
});

test("workflow-scoped clear and single flow deletion synchronize only the associated native history", async t => {
  const f = await fixture(t, [run(1), run(2), run(3)]);
  await f.flow("a-1", 1);
  await f.flow("a-2", 2);
  await f.flow("b", 3, "done", "flow-b");
  await f.service.clearHistory({ workflowId: "flow-a" });
  assert.deepEqual((await f.service.history.read()).native.sort(), [historyKey(run(1)), historyKey(run(2))]);
  assert.deepEqual((await f.service.getPlatform()).runs.map(run => run.id), ["b"]);
  await f.service.deleteHistory({ kind: "workflow", id: "b", createdAt });
  assert.equal((await f.service.history.read()).native.length, 3);
});

test("workflow-scoped cleanup preserves other workflows and their shared scheduler logs", async t => {
  const f = await fixture(t, [run(1)]);
  const first = await f.flow("first-workflow", 1, "done", "flow-a");
  const second = await f.flow("second-workflow", 1, "done", "flow-b");
  const worker = path.join(f.home, "worker/runs/1-1");
  await mkdir(worker, { recursive: true });
  await writeFile(path.join(worker, "stdout-0.log"), "shared worker log");
  await f.service.clearHistory({ workflowId: "flow-a" });
  await assert.rejects(stat(first), { code: "ENOENT" });
  assert(await stat(second));
  assert(await stat(worker));
  assert.deepEqual((await f.service.snapshot()).state.runs.map(run => run.id), [1]);
  await f.service.deleteHistory({ kind: "workflow", id: "second-workflow", createdAt });
  await assert.rejects(stat(second), { code: "ENOENT" });
  await assert.rejects(stat(worker), { code: "ENOENT" });
});

test("concurrent deletions merge, stale identities and invalid input fail, and offline cleanup writes nothing", async t => {
  const f = await fixture(t, [run(1), run(2)]);
  await Promise.all([1, 2].map(id => f.service.deleteHistory({ kind: "native", id, createdAt })));
  assert.equal((await f.service.history.read()).native.length, 2);
  const stored = await readFile(f.service.history.file, "utf8");
  await assert.rejects(f.service.deleteHistory({ kind: "native", id: 1, createdAt: "old" }), /已更新/);
  await assert.rejects(f.service.deleteHistory({ kind: "workflow", id: "../secret", createdAt }), /无效/);
  f.service.fetch = async () => { throw new Error("offline"); };
  await assert.rejects(f.service.clearHistory(), /offline/);
  assert.equal(await readFile(f.service.history.file, "utf8"), stored);
});

test("malformed pagination or a damaged marker file aborts cleanup without discarding history", async t => {
  const f = await fixture(t, [run(1)]);
  f.service.fetch = async () => ({ ok: true, json: async () => ({ ...f.state, hasMore: true, nextBefore: 1 }) });
  await assert.rejects(f.service.clearHistory(), /分页异常/);
  await assert.rejects(readFile(f.service.history.file), { code: "ENOENT" });
  await writeFile(f.service.history.file, "broken-json");
  await assert.rejects(f.service.clearHistory(), SyntaxError);
  assert.equal(await readFile(f.service.history.file, "utf8"), "broken-json");
});

test("a marker update during state collection survives instead of being overwritten", async t => {
  const f = await fixture(t, [run(1)]);
  const concurrent = JSON.stringify({ version: 1, native: ["external:record"], workflow: [] });
  f.service.fetch = async () => {
    await writeFile(f.service.history.file, concurrent);
    return { ok: true, json: async () => ({ ...f.state, hasMore: false }) };
  };
  await assert.rejects(f.service.clearHistory(), /其他窗口更新/);
  assert.equal(await readFile(f.service.history.file, "utf8"), concurrent);
});

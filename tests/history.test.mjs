import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeskService } from "../backend/service.mjs";
import { historyKey } from "../shared/history.mjs";

const createdAt = "2026-11-16T03:00:00.000Z";
const run = (id, state = "done", extra = {}) => ({ id, state, createdAt, rule: `task-${id}`, ...extra });
async function fixture(t, runs = []) {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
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

test("deleting history persists across service restart, synchronizes linked flow, and preserves logs and usage", async t => {
  const f = await fixture(t, [run(1), run(2)]);
  const folder = await f.flow("linked", 1);
  const log = await readFile(path.join(folder, "run.json"), "utf8");
  const beforeRules = await readFile(path.join(f.home, "rules.json"), "utf8");
  await f.service.deleteHistory({ kind: "native", id: 1, createdAt });
  const reopened = new DeskService(f.options);
  const snapshot = await reopened.snapshot();
  assert.deepEqual(snapshot.state.runs.map(run => run.id), [2]);
  assert.deepEqual(snapshot.platform.runs, []);
  assert.deepEqual(snapshot.state.spending, f.state.spending);
  assert.equal(await readFile(path.join(folder, "run.json"), "utf8"), log);
  assert.equal(await readFile(path.join(f.home, "rules.json"), "utf8"), beforeRules);
  await reopened.deleteHistory({ kind: "native", id: 1, createdAt });
  f.state.cards.push({ rule: "task-1" });
  assert.deepEqual((await reopened.snapshot()).state.runs.map(run => run.id), [2], "a later question on the same rule cannot resurrect deleted history");
  f.state.runs[0].createdAt = "2026-11-17T03:00:00.000Z";
  assert((await reopened.snapshot()).state.runs.some(run => run.id === 1), "a reused id with another creation time is a new record");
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

import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { executeAgent } from "../runtime/agent-call.mjs";

test("retained Agent sessions are claimed once and cumulative cost is reported by turn", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-session-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapter = path.join(home, "plugins", "claude");
  await mkdir(adapter, { recursive: true });
  await writeFile(path.join(adapter, "agent.ts"), `export default {
    command(turn) { return ["fixture", turn.resume || "fresh"]; },
    read(stdout) { return stdout ? JSON.parse(stdout) : {}; },
  };`);
  const calls = [];
  const release = [];
  let started;
  const bothStarted = new Promise(resolve => { started = resolve; });
  t.mock.method(childProcess, "spawn", (_program, [resume]) => {
    calls.push(resume);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = child.stderr.setEncoding = () => {};
    release.push(() => {
      child.stdout.emit("data", JSON.stringify({
        text: "完成", session: resume === "fresh" ? "new-session" : resume,
        sessionUsage: { cost: resume === "fresh" ? 0.25 : 0.75 }, usage: { input: 3 },
      }));
      child.emit("close", 0);
    });
    if (calls.length === 2) started();
    return child;
  });
  syncBuiltinESMExports();
  try {
    const sessionStore = { file: path.join(home, "sessions.sqlite"), key: "node-scope" };
    const database = new DatabaseSync(sessionStore.file);
    database.exec("CREATE TABLE sessions (scope TEXT PRIMARY KEY, session TEXT NOT NULL, cost REAL)");
    database.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(sessionStore.key, "retained", 0.5);
    database.close();
    const job = { agent: { id: "claude", enabled: true, installed: true, launch: { executable: "fixture", args: [] } }, core: home, cwd: home, prompt: "下一轮", sessionStore };
    const first = { ...job, cacheFile: path.join(home, "first.json") };
    const second = { ...job, cacheFile: path.join(home, "second.json") };
    const results = Promise.all([executeAgent(first), executeAgent(second)]);
    await Promise.race([bothStarted, results]);
    assert.deepEqual([...calls].sort(), ["fresh", "retained"]);
    for (const complete of release) complete();
    for (const result of await results) assert.deepEqual(result.usage, { cost: 0.25, input: 3 });
    assert.deepEqual((await executeAgent(first)).usage, {});
    assert.equal(calls.length, 2);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("a running workflow retains its first session through a failed turn and a cached replay", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-run-session-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapter = path.join(home, "plugins", "claude");
  await mkdir(adapter, { recursive: true });
  await writeFile(path.join(adapter, "agent.ts"), `export default {
    command(turn) { return ["fixture", turn.resume || "fresh"]; },
    read(stdout) { return stdout ? JSON.parse(stdout) : {}; },
  };`);
  const calls = [];
  t.mock.method(childProcess, "spawn", (_program, [resume]) => {
    const index = calls.push(resume);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = child.stderr.setEncoding = () => {};
    queueMicrotask(() => {
      const session = index === 3 ? "different-session" : resume === "fresh" ? "research-session" : resume;
      child.stdout.emit("data", JSON.stringify({ text: "完成", session }));
      child.emit("close", index === 1 ? 1 : 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const agent = { id: "claude", enabled: true, installed: true, launch: { executable: "fixture", args: [] } };
    const sessionStore = { file: path.join(home, "sessions.sqlite"), key: "research", runLocal: true };
    const job = name => ({ agent, core: home, cwd: home, prompt: name, sessionStore, cacheFile: path.join(home, name + ".json") });
    await assert.rejects(executeAgent(job("inventory")), /退出码/);
    assert.equal((await executeAgent(job("inventory"))).session, "research-session");
    await assert.rejects(executeAgent(job("first-batch")), /未续接/);
    assert.equal((await executeAgent(job("inventory"))).cached, true);
    assert.equal((await executeAgent(job("second-batch"))).session, "research-session");
    assert.deepEqual(calls, ["fresh", "research-session", "research-session", "research-session"]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { replaceFile } from "../shared/atomic-file.mjs";
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "autoloop-atomic-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "draft.json"), target = path.join(dir, "saved.json");
  await writeFile(source, "new"); await writeFile(target, "old"); return { source, target };
}
test("transient sharing errors retry the atomic replacement while the old destination stays readable", async t => {
  const f = await fixture(t); let calls = 0; const waits = [];
  await replaceFile(f.source, f.target, { wait: async ms => waits.push(ms), rename: async (...args) => {
    assert.equal(await readFile(f.target, "utf8"), "old");
    if (++calls < 3) throw Object.assign(new Error("sharing violation"), { code: calls === 1 ? "EPERM" : "EBUSY" });
    return rename(...args);
  } });
  assert.equal(calls, 3); assert.deepEqual(waits, [20, 40]); assert.equal(await readFile(f.target, "utf8"), "new");
});
test("a longer Windows sharing violation survives the old eight-attempt window", async t => {
  const f = await fixture(t); let calls = 0; const waits = [];
  await replaceFile(f.source, f.target, { wait: async ms => waits.push(ms), rename: async (...args) => {
    if (++calls <= 10) throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
    return rename(...args);
  } });
  assert.equal(calls, 11);
  assert.deepEqual(waits, [20, 40, 80, 160, 320, 500, 500, 500, 500, 500]);
  assert.equal(await readFile(f.target, "utf8"), "new");
});
test("persistent access failure stops after bounded retries without deleting the destination", async t => {
  const f = await fixture(t); let calls = 0;
  await assert.rejects(() => replaceFile(f.source, f.target, { attempts: 3, wait: async () => {}, rename: async () => { calls++; throw Object.assign(new Error("denied"), { code: "EACCES" }); } }), /denied/);
  assert.equal(calls, 3); assert.equal(await readFile(f.target, "utf8"), "old"); assert.equal(await readFile(f.source, "utf8"), "new");
});
test("a revision change during sharing retries prevents overwriting the other writer", async t => {
  const f = await fixture(t); let calls = 0;
  await assert.rejects(() => replaceFile(f.source, f.target, {
    beforeReplace: async () => { if ((await readFile(f.target, "utf8")) !== "old") throw new Error("revision changed"); },
    wait: async () => { await writeFile(f.target, "other writer"); },
    rename: async () => { calls++; throw Object.assign(new Error("busy"), { code: "EPERM" }); },
  }), /revision changed/);
  assert.equal(calls, 1); assert.equal(await readFile(f.target, "utf8"), "other writer");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dataMarker, prepareInstalledData } from "../backend/install-data.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "autoloop-install-data-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const install = path.join(root, "安装 目录");
  const legacy = path.join(root, "old");
  const profile = path.join(root, "profile");
  await Promise.all([
    mkdir(install), mkdir(path.join(legacy, "desk", "runs"), { recursive: true }),
    mkdir(path.join(profile, "Local Storage"), { recursive: true }),
  ]);
  const database = new DatabaseSync(path.join(legacy, "hub.db"));
  database.exec("CREATE TABLE facts (seq INTEGER); INSERT INTO facts VALUES (75); CREATE TABLE runs (state TEXT);");
  database.close();
  await writeFile(path.join(legacy, "master.key"), "x".repeat(43));
  await writeFile(path.join(legacy, "rules.json"), "{}");
  await writeFile(path.join(legacy, "desk", "runs", "checkpoint.json"), '{"waiting":true}');
  await writeFile(path.join(profile, "Local Storage", "draft"), "未保存的任务");
  return { install, legacy, profile };
}

test("copies legacy database, keys, checkpoints and drafts and leaves the source available", async t => {
  const { install, legacy, profile } = await fixture(t);
  const home = await prepareInstalledData(install, legacy, profile, async stage => {
    assert.deepEqual(await readdir(stage), [], "protection must happen before copying credentials");
  });
  assert.equal(home, path.join(await realpath(install), "Data"));
  const database = new DatabaseSync(path.join(home, "hub.db"));
  try { assert.equal(database.prepare("SELECT seq FROM facts").get().seq, 75); }
  finally { database.close(); }
  for (const file of ["master.key", "rules.json", "desk/runs/checkpoint.json"])
    assert.deepEqual(await readFile(path.join(home, file)), await readFile(path.join(legacy, file)));
  assert.equal(await readFile(path.join(home, "desktop-data", "Local Storage", "draft"), "utf8"), "未保存的任务");
  assert.equal(JSON.parse(await readFile(path.join(home, dataMarker))).previousHome, legacy);
  await assert.doesNotReject(prepareInstalledData(install, "missing-old", "", async () => {}));
});

test("rejects an active scheduler, a failed copy and an unrelated target", async t => {
  const { install, legacy, profile } = await fixture(t);
  const protect = async () => {};
  await writeFile(path.join(legacy, "up.pid"), String(process.pid));
  await assert.rejects(prepareInstalledData(install, legacy, profile, protect), /旧调度器仍在运行/);
  await rm(path.join(legacy, "up.pid"));
  await writeFile(path.join(legacy, "rules.json"), "broken JSON");
  await assert.rejects(prepareInstalledData(install, legacy, profile, protect), SyntaxError);
  assert.deepEqual(await readdir(install), []);
  await mkdir(path.join(install, "Data"));
  await writeFile(path.join(install, "Data", "existing.txt"), "mine");
  await assert.rejects(prepareInstalledData(install, legacy, profile, protect), /目标已有数据/);
  assert.equal(await readFile(path.join(install, "Data", "existing.txt"), "utf8"), "mine");
});

test("prepares an empty data directory for a new install", async t => {
  const { install } = await fixture(t);
  const home = await prepareInstalledData(install, "", "", async () => {});
  assert.deepEqual((await readdir(home)).sort(), [dataMarker, "desktop-data"]);
  assert.equal(JSON.parse(await readFile(path.join(home, dataMarker))).previousHome, null);
});

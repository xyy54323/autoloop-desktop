import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dataMarker, prepareInstalledData } from "../backend/install-data.mjs";
import { validateWorkflow } from "../shared/workflows.mjs";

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
  const userWorkflows = JSON.stringify({ workflows: [{ name: "用户自定义论文流程" }] });
  await writeFile(path.join(legacy, "desk", "platform.json"), userWorkflows);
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
  assert.equal(await readFile(path.join(home, "desk", "platform.json"), "utf8"), userWorkflows);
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

test("a clean install seeds only the development and weather workflows", async t => {
  const { install } = await fixture(t);
  const home = await prepareInstalledData(install, "", "", async () => {});
  assert.deepEqual((await readdir(home)).sort(), [dataMarker, "desk", "desktop-data"]);
  assert.equal(JSON.parse(await readFile(path.join(home, dataMarker))).previousHome, null);
  const platformFile = path.join(home, "desk", "platform.json");
  const initial = await readFile(platformFile, "utf8");
  const { workflows } = JSON.parse(initial);
  assert.deepEqual(workflows.map(entry => entry.draft.name), ["基础开发", "天气查询"]);
  const [development, weather] = workflows;
  assert.equal(development.enabled, false);
  assert.equal(weather.enabled, true);
  assert.equal(development.draft.cwd, "");
  assert.equal(weather.published.cwd, "");
  assert.deepEqual(validateWorkflow(weather.published), []);
  assert.equal(development.draft.nodes[0].workspaceAccess, "read");
  assert.equal(development.draft.nodes.at(-1).workspaceAccess, "edit");
  assert.deepEqual(development.draft.edges.filter(edge => edge.target === "execute").map(edge => edge.condition),
    [{ field: "approved", op: "eq", value: true }]);
  await prepareInstalledData(install, "", "", async () => {});
  assert.equal(await readFile(platformFile, "utf8"), initial);
});

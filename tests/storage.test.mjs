import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { finishStorageCleanup, requestStorageCleanup, storageReport } from "../backend/storage.mjs";
import { pruneInstallerHistory } from "../scripts/installer-retention.mjs";

test("storage cleans only expired temporary copies and desktop caches", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-storage-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const profile = path.join(home, "desktop-data");
  const installers = path.join(home, "installers");
  const expired = "temp/autoloop-dsh-model-abc123";
  const old = new Date(Date.now() - 9 * 86400000);
  for (const [folder, filename, value] of [
    ["desktop-data/GPUCache", "data", "cache"], ["desktop-data/Local Storage", "settings", "saved"],
    ["desk/runs", "checkpoint", "history"], [expired, "model", "old"],
    ["temp/autoloop-dsh-model-fresh1", "model", "fresh"], ["temp/manual-notes", "notes", "notes"],
    ["installers", "Autoloop-Setup-0.3.1-x64.exe", "setup"],
  ]) {
    const directory = path.join(home, folder);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, filename), value);
  }
  await utimes(path.join(home, expired, "model"), old, old);
  await utimes(path.join(home, expired), old, old);
  const link = path.join(home, "temp", "autoloop-dsh-model-link01");
  await symlink(path.join(home, "desk", "runs"), link, "junction");
  const options = { home, profile, installers };
  const before = await storageReport(options);
  assert.deepEqual([before.cache, before.cleanableTemporary, before.runs, before.installer], [5, 3, 7, 5]);
  let httpCleared = false;
  const during = await requestStorageCleanup(options, () => { httpCleared = true; });
  assert.equal(httpCleared, true);
  assert.equal(during.pending, true);
  assert.equal(during.removed, 3);
  await finishStorageCleanup(options);
  assert.equal((await storageReport(options)).cache, 0);
  assert.equal(await readFile(path.join(profile, "Local Storage", "settings"), "utf8"), "saved");
  assert.equal(await readFile(path.join(link, "checkpoint"), "utf8"), "history");
  assert.equal(await readFile(path.join(home, "temp/manual-notes/notes"), "utf8"), "notes");
});

test("installer retention keeps the new build and newest older build", async t => {
  const folder = await mkdtemp(path.join(tmpdir(), "autoloop-installers-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  for (const [index, version] of ["0.3.1", "0.3.2-preview.1", "0.3.2-preview.2"].entries()) {
    const file = path.join(folder, `Autoloop-Setup-${version}-x64.exe`);
    await writeFile(file, version);
    await writeFile(file + ".sha256", version);
    const time = new Date(1700000000000 + index * 1000);
    await utimes(file, time, time);
  }
  await writeFile(path.join(folder, "manual.exe"), "");
  await pruneInstallerHistory(folder, "Autoloop-Setup-0.3.2-preview.2-x64.exe");
  assert.deepEqual((await readdir(folder)).sort(), [
    "Autoloop-Setup-0.3.2-preview.1-x64.exe", "Autoloop-Setup-0.3.2-preview.1-x64.exe.sha256",
    "Autoloop-Setup-0.3.2-preview.2-x64.exe", "Autoloop-Setup-0.3.2-preview.2-x64.exe.sha256", "manual.exe",
  ]);
});

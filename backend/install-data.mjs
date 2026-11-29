import { mkdir, lstat, mkdtemp, readdir, realpath, rename, rm, readFile, writeFile, cp } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export const dataMarker = ".autoloop-install-data";
const schedulerFiles = ["config.json", "rules.json", "master.key", "secrets.env", "desk", "worker", "plugins", "backups", "logs", "try", "workflow-imports", "workflow-exports"];
const profileFiles = ["Local Storage", "Session Storage", "Local State", "Preferences"];
const skippedFiles = new Set(["LOCK", "lockfile", "tool-service.json"]);
const exec = promisify(execFile);

async function entry(file) {
  const info = await lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (info && !info.isFile() && !info.isDirectory()) throw new Error(`数据目录中存在无法迁移的链接或特殊文件：${file}`);
  return info;
}

async function copyData(source, target, names) {
  if (!source || !await entry(source)) return;
  for (const name of names) {
    const file = path.join(source, name);
    if (!await entry(file)) continue;
    await cp(file, path.join(target, name), {
      recursive: true, force: false, errorOnExist: true,
      filter: async file => !skippedFiles.has(path.basename(file)) && !file.endsWith("-shm") && Boolean(await entry(file)),
    });
  }
}

export async function assertSchedulerIdle(home) {
  const file = path.join(home, "hub.db");
  if (!await entry(file)) return;
  const database = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
  try {
    const hasRuns = database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'runs'").get();
    if (hasRuns && database.prepare("SELECT 1 FROM runs WHERE state IN ('claimed', 'unknown') LIMIT 1").get())
      throw new Error("调度器还有未结束的执行，请处理完再安装。");
  } finally { database.close(); }
}

async function assertLegacyStopped(home, profile) {
  if (home && await entry(home)) {
    const pidFile = path.join(home, "up.pid");
    const pid = Number(await readFile(pidFile, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; }));
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); }
      catch (error) { if (error.code === "ESRCH") return assertProfileClosed(profile); throw error; }
      throw new Error(`旧调度器仍在运行（PID ${pid}）。请停止旧服务再重新运行安装程序。`);
    }
  }
  await assertProfileClosed(profile);
}

async function assertProfileClosed(profile) {
  if (!profile || process.platform !== "win32") return;
  const lock = path.join(profile, "lockfile");
  if (!await entry(lock)) return;
  // Chromium permits shared reads of this lock while the profile is open.
  const powershell = path.join(process.env.SystemRoot || "C:/Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    await exec(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; [IO.File]::Open($env:AUTOLOOP_INSTALL_PROFILE_LOCK, 'Open', 'Read', 'None').Dispose()"],
    { env: { ...process.env, AUTOLOOP_INSTALL_PROFILE_LOCK: lock }, windowsHide: true, timeout: 10000 });
  } catch {
    throw new Error("旧桌面程序仍在使用数据。请从托盘退出旧版再安装。");
  }
}

async function copyDatabase(source, target) {
  if (!await entry(source)) {
    if (await entry(path.join(path.dirname(source), "master.key"))) throw new Error("旧数据缺少 hub.db。");
    return;
  }
  const key = await readFile(path.join(path.dirname(source), "master.key"), "utf8");
  if (!/^[A-Za-z0-9_-]{43}$/.test(key.trim())) throw new Error("旧数据的调度主密钥无效。");
  const database = new DatabaseSync(source, { readOnly: true, timeout: 2000 });
  try { await backup(database, target); }
  finally { database.close(); }
  const copy = new DatabaseSync(target, { readOnly: true });
  try {
    if (copy.prepare("PRAGMA quick_check").all().some(row => Object.values(row)[0] !== "ok") ||
        !copy.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'facts' AND type = 'table'").get())
      throw new Error("迁移后的调度数据库校验失败。");
  } finally { copy.close(); }
}

export async function prepareInstalledData(installDir, legacyHome, legacyProfile, protect) {
  const install = await realpath(installDir);
  const home = path.join(install, "Data");
  if (await entry(home)) {
    if (!await entry(path.join(home, dataMarker))) throw new Error(`目标已有数据且无法确认来源，请备份并选择其他安装位置：${home}`);
    await protect(home);
    return home;
  }
  for (const source of [legacyHome, legacyProfile].filter(Boolean)) {
    if (!await entry(source)) continue;
    const resolved = await realpath(source);
    const relative = path.relative(resolved, install);
    if (relative === "" || relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
      throw new Error("安装目录不能位于旧数据目录中。");
  }
  await assertLegacyStopped(legacyHome, legacyProfile);
  if (legacyHome) await assertSchedulerIdle(legacyHome);
  const stage = await mkdtemp(path.join(install, ".autoloop-data-"));
  try {
    await protect(stage);
    const profile = path.join(stage, "desktop-data");
    await mkdir(profile);
    await copyData(legacyHome, stage, schedulerFiles);
    await copyData(legacyProfile, profile, profileFiles);
    for (const file of ["config.json", "rules.json"]) {
      const copied = path.join(stage, file);
      if (await entry(copied)) JSON.parse(await readFile(copied, "utf8"));
    }
    if (legacyHome) await copyDatabase(path.join(legacyHome, "hub.db"), path.join(stage, "hub.db"));
    await assertLegacyStopped(legacyHome, legacyProfile);
    if (!legacyHome || !await entry(legacyHome)) {
      const { initialInstalledPlatform } = await import("./builtin-workflows.mjs");
      const platform = path.join(stage, "desk", "platform.json");
      await mkdir(path.dirname(platform), { recursive: true });
      await writeFile(platform, JSON.stringify(initialInstalledPlatform(), null, 2) + "\n", { flag: "wx", mode: 0o600 });
    }
    await writeFile(path.join(stage, dataMarker), JSON.stringify({ previousHome: legacyHome || null }), { flag: "wx" });
    if (await entry(home)) throw new Error("目标数据目录已被创建，请重新运行安装。");
    await rename(stage, home);
    return home;
  } finally {
    if (await entry(stage) && path.dirname(await realpath(stage)) === install)
      await rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [mode, install, first = "", second = "", errorFile] = process.argv.slice(2);
  try {
    if (mode === "check") await assertSchedulerIdle(install);
    else if (mode === "prepare") {
      const core = pathToFileURL(path.join(install, "resources", "core", "host", "files.ts"));
      const { privateDirectory } = await import(core.href);
      const home = await prepareInstalledData(install, first, second, privateDirectory);
      const { refreshInstalledBuiltIns } = await import("./builtin-workflows.mjs");
      await refreshInstalledBuiltIns(home);
    } else throw new Error("安装数据操作无效。");
  } catch (error) {
    if (errorFile) await writeFile(errorFile, "\uFEFF" + error.message, "utf8");
    else console.error(error.message);
    process.exitCode = 1;
  }
}

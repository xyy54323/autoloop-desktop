import { lstat, mkdir, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertSchedulerIdle } from "./install-data.mjs";

const cacheFolders = ["Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "GPUPersistentCache", "GrShaderCache", "ShaderCache"];
const sevenDays = 7 * 24 * 60 * 60 * 1000;
const temporaryName = /^(?:autoloop-dsh-model|dsh-acl-skill)-[a-zA-Z0-9]{6}$/;
const installerName = /^Autoloop-Setup-\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?-x64\.exe(?:\.sha256)?$/i;
const pendingFile = home => path.join(home, "desk", "clear-desktop-cache");

async function infoOf(file) {
  return lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

async function tree(file) {
  const info = await infoOf(file);
  if (!info) return { bytes: 0, modified: 0, links: false };
  const result = { bytes: info.isFile() ? info.size : 0, modified: info.mtimeMs, links: info.isSymbolicLink() };
  if (info.isDirectory() && !result.links) {
    const children = await readdir(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    for (const name of children) {
      const child = await tree(path.join(file, name));
      result.bytes += child.bytes;
      result.modified = Math.max(result.modified, child.modified);
      result.links ||= child.links;
    }
  }
  return result;
}

async function expiredTemp(home) {
  const root = path.join(home, "temp");
  const folder = await infoOf(root);
  if (!folder?.isDirectory() || folder.isSymbolicLink()) return [];
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !temporaryName.test(entry.name)) continue;
    const target = path.join(root, entry.name);
    const contents = await tree(target);
    if (!contents.links && contents.modified && contents.modified < Date.now() - sevenDays)
      result.push({ name: entry.name, bytes: contents.bytes });
  }
  return result;
}

async function installerBytes(folder) {
  const info = await infoOf(folder);
  if (!info?.isDirectory() || info.isSymbolicLink()) return 0;
  let total = 0;
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isFile() && installerName.test(entry.name))
      total += (await infoOf(path.join(folder, entry.name)))?.size || 0;
  }
  return total;
}

export async function storageReport({ home, profile, installers }) {
  const [cache, temporary, expired, runs, installer, pending] = await Promise.all([
    Promise.all(cacheFolders.map(folder => tree(path.join(profile, folder)))),
    tree(path.join(home, "temp")), expiredTemp(home), tree(path.join(home, "desk", "runs")),
    installerBytes(installers), infoOf(pendingFile(home)),
  ]);
  return { cache: cache.reduce((sum, item) => sum + item.bytes, 0), temporary: temporary.bytes,
    cleanableTemporary: expired.reduce((sum, item) => sum + item.bytes, 0), runs: runs.bytes,
    installer, pending: Boolean(pending), installerDirectory: installers };
}

async function removeCacheChild(root, name) {
  const rootInfo = await infoOf(root);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) return false;
  const target = path.join(root, name);
  const info = await infoOf(target);
  if (!info) return true;
  if (!info.isDirectory() || info.isSymbolicLink() ||
      path.dirname(await realpath(target)) !== await realpath(root) || (await tree(target)).links) return false;
  await rm(target, { recursive: true, maxRetries: 3, retryDelay: 100 });
  return true;
}

export async function requestStorageCleanup(options, clearWebCache) {
  const { home } = options;
  const marker = pendingFile(home);
  await mkdir(path.dirname(marker), { recursive: true });
  await writeFile(marker, "", { flag: "wx", mode: 0o600 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
  await clearWebCache();
  const candidates = await expiredTemp(home);
  let removed = 0, deferred = false;
  if (candidates.length) {
    try { await assertSchedulerIdle(home); }
    catch { deferred = true; }
    if (!deferred) for (const item of candidates) {
      if (await removeCacheChild(path.join(home, "temp"), item.name)) removed += item.bytes;
    }
  }
  return { ...await storageReport(options), removed, deferred };
}

export async function finishStorageCleanup({ home, profile }) {
  const marker = pendingFile(home);
  if (!(await infoOf(marker))?.isFile()) return;
  for (const directory of cacheFolders) {
    if (!await removeCacheChild(profile, directory)) throw new Error("部分桌面缓存不在可清理目录内");
  }
  await unlink(marker);
}

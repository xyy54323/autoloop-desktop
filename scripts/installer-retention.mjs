import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";

const installerName = /^Autoloop-Setup-\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?-x64\.exe$/i;

export async function pruneInstallerHistory(directory, current) {
  if (!installerName.test(current) || (await lstat(directory)).isSymbolicLink())
    throw new Error("无法确认安装包历史目录");
  const resolved = await realpath(directory);
  const installers = [];
  for (const entry of await readdir(resolved, { withFileTypes: true })) {
    if (!entry.isFile() || !installerName.test(entry.name)) continue;
    const info = await lstat(path.join(resolved, entry.name));
    if (info.isFile() && !info.isSymbolicLink()) installers.push({ name: entry.name, time: info.mtimeMs });
  }
  if (!installers.some(item => item.name === current)) throw new Error("新安装包还未生成");
  installers.sort((a, b) => b.time - a.time || b.name.localeCompare(a.name));
  const older = installers.filter(item => item.name !== current).slice(1);
  for (const { name } of older) {
    const file = path.join(resolved, name);
    await unlink(file);
    const checksum = await lstat(file + ".sha256").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (checksum?.isFile() && !checksum.isSymbolicLink()) await unlink(file + ".sha256");
  }
}

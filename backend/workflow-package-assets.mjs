import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../shared/atomic-file.mjs";

export const packageHash = value => createHash("sha256").update(value).digest("hex");
export const assetName = /^[a-f0-9]{64}\.(?:py|mjs)$/;
export const dependencyId = /^[a-f0-9]{16}$/;
const assetPrefix = "autoloop-asset:";
const dependencyPrefix = "autoloop-path:";
const properties = ["code", "agentProcedure"];
const toolName = /^[a-zA-Z0-9_-]+_([a-f0-9]{16}|[a-f0-9]{64})\.(py|mjs)$/;
const literals = /"(?:[^"\\\r\n]|\\.)*"/g;
const maxAssetBytes = 1024 * 1024;

async function rewrite(code, transform) {
  let result = "", cursor = 0;
  for (const match of code.matchAll(literals)) {
    let value;
    try { value = JSON.parse(match[0]); } catch { continue; }
    const replacement = await transform(value);
    if (replacement === value) continue;
    result += code.slice(cursor, match.index) + JSON.stringify(replacement);
    cursor = match.index + match[0].length;
  }
  return result + code.slice(cursor);
}

export async function rewriteWorkflowCode(workflow, transform) {
  const nodes = [];
  for (const original of workflow.nodes) {
    const node = { ...original };
    for (const property of properties) {
      if (typeof node[property] === "string") node[property] = await rewrite(node[property], transform);
    }
    nodes.push(node);
  }
  return { ...workflow, nodes };
}

export function packageAssetExporter(directory, workspacePaths, priorDependencies = []) {
  const tools = path.join(directory, "workflow-tools");
  const assets = new Map(), dependencies = new Map(), replacements = new Map();
  const key = value => process.platform === "win32" ? value.toLowerCase() : value;
  const workspaces = new Set(workspacePaths.map(value => key(path.normalize(value))));
  const prior = new Map(priorDependencies.map(item => [item.id, item.name]));
  async function exportPath(value) {
    if (value.startsWith(dependencyPrefix)) {
      const marker = value.slice(dependencyPrefix.length);
      const name = prior.get(marker) || marker;
      const id = packageHash(name).slice(0, 16);
      dependencies.set(id, { id, name });
      return dependencyPrefix + id;
    }
    if (!path.isAbsolute(value) && !path.win32.isAbsolute(value)) return value;
    if (value.startsWith("/") && process.platform === "win32" && !value.startsWith("//")) return value;
    if (replacements.has(value)) return replacements.get(value);
    const normalized = path.normalize(value);
    const filename = path.basename(normalized);
    const match = filename.match(toolName);
    if (match && key(path.dirname(normalized)) === key(tools)) {
      const exact = await realpath(normalized);
      if (path.dirname(exact) !== await realpath(tools) || (await lstat(normalized)).isSymbolicLink())
        throw new Error(`脚本不在工作流工具目录内：${filename}`);
      const file = await open(exact, "r");
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > maxAssetBytes) throw new Error(`脚本文件过大：${filename}`);
        const bytes = await file.readFile();
        const hash = packageHash(bytes);
        const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        if (!hash.startsWith(match[1]) || packageHash(source) !== hash)
          throw new Error(`脚本内容校验失败：${filename}`);
        const name = `${hash}.${match[2]}`;
        assets.set(name, { name, source });
        replacements.set(value, assetPrefix + name);
      } finally { await file.close(); }
    } else if (workspaces.has(key(normalized))) {
      replacements.set(value, "");
    } else {
      const name = (path.win32.basename(normalized) || "目录").slice(0, 120);
      const id = packageHash(value).slice(0, 16);
      dependencies.set(id, { id, name });
      replacements.set(value, dependencyPrefix + id);
    }
    return replacements.get(value);
  }
  return { assets, dependencies, exportPath };
}

export async function materializePackageAssets(directory, assets) {
  const paths = new Map();
  if (!assets.length) return paths;
  const tools = path.join(directory, "workflow-tools");
  await mkdir(tools, { recursive: true });
  if ((await lstat(tools)).isSymbolicLink() || path.dirname(await realpath(tools)) !== await realpath(directory))
    throw new Error("工作流工具目录不是本机数据目录");
  for (const { name, source } of assets) {
    if (!assetName.test(name) || typeof source !== "string" ||
        Buffer.byteLength(source) > maxAssetBytes || packageHash(source) !== name.split(".")[0])
      throw new Error("工作流包附带脚本校验失败");
    const file = path.join(tools, "bundle_" + name);
    const previous = await lstat(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (previous && (!previous.isFile() || previous.isSymbolicLink() || await readFile(file, "utf8") !== source))
      throw new Error("本机已经存在不同内容的工作流包脚本");
    if (!previous) {
      // Publish complete files only. A retry can safely reuse content-addressed files.
      const temporary = path.join(tools, `.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, source, { flag: "wx", mode: 0o600 });
        await replaceFile(temporary, file);
      } finally { await unlink(temporary).catch(() => {}); }
    }
    paths.set(name, file);
  }
  return paths;
}

export function packagePathImporter(paths, dependencies, python, bindings = {}) {
  const byId = new Map(dependencies.map(entry => [entry.id, entry.name]));
  return value => {
    if (value.startsWith(assetPrefix)) {
      const name = value.slice(assetPrefix.length);
      if (!paths.has(name)) throw new Error("工作流包缺少引用的脚本");
      return paths.get(name);
    }
    if (!value.startsWith(dependencyPrefix)) return value;
    const id = value.slice(dependencyPrefix.length);
    const name = byId.get(id);
    if (!name) throw new Error("工作流包缺少路径依赖声明");
    if (Object.hasOwn(bindings, id)) return bindings[id];
    if (/^python(?:[\d.]*)?(?:\.exe)?$/i.test(name)) return python;
    return dependencyPrefix + id;
  };
}

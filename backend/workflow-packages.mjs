import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { isConnectedAgent } from "../shared/agents.mjs";
import { workflowGroup } from "../shared/workflow-library.mjs";
import { resolveWorkflowModules } from "../shared/workflow-modules.mjs";
import { validateWorkflow } from "../shared/workflows.mjs";
import {
  assetName, dependencyId, materializePackageAssets, packageAssetExporter, packageHash,
  packagePathImporter, rewriteWorkflowCode,
} from "./workflow-package-assets.mjs";

export const workflowPackageExtension = ".autoloop-workflow";
const format = "autoloop.workflow";
const maxBytes = 8 * 1024 * 1024;
const maxWorkflows = 48;
const validId = id => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/.test(id);
const record = value => value && typeof value === "object" && !Array.isArray(value);
const packageFile = name => typeof name === "string" && name.length <= 255 && name === path.basename(name) &&
  name === path.win32.basename(name) && name.toLowerCase().endsWith(workflowPackageExtension);
const transferable = ["id", "name", "description", "nodes", "edges", "fields", "positions", "modulePorts", "recursionLimit"];
const portableDefinition = workflow => ({
  ...Object.fromEntries(transferable.filter(key => Object.hasOwn(workflow, key)).map(key => [key, structuredClone(workflow[key])])),
  nodes: workflow.nodes.map(({ contextKey: _session, moduleVersion: _version, ...node }) => structuredClone(node)),
  cwd: "",
});
const dependencyPattern = /autoloop-path:([a-f0-9]{16})\b/g;

function workflowOrder(workflows, root) {
  const definitions = new Map(workflows.map(workflow => [workflow.id, workflow]));
  const ordered = [], seen = new Set(), stack = new Set(), expansion = new Map();
  function visit(id) {
    if (stack.has(id)) throw new Error("工作流包中的模块不能循环调用");
    if (seen.has(id)) return expansion.get(id);
    const workflow = definitions.get(id);
    if (!workflow) throw new Error("工作流包缺少引用的子流程");
    stack.add(id);
    let count = 1;
    for (const node of workflow.nodes) {
      if (node.type === "module") count += visit(node.moduleId);
      if (count > 200) throw new Error("工作流包的模块展开过大");
    }
    stack.delete(id);
    seen.add(id);
    expansion.set(id, count);
    ordered.push(workflow);
    return count;
  }
  visit(root);
  if (ordered.length !== workflows.length) throw new Error("工作流包包含未引用的子流程");
  return ordered;
}

function parsePackage(source) {
  let input;
  try { input = JSON.parse(source); } catch { throw new Error("工作流包格式无法读取"); }
  if (!record(input) || input.format !== format || input.schemaVersion !== 1 ||
      !validId(input.root) || !Array.isArray(input.workflows) || !input.workflows.length ||
      input.workflows.length > maxWorkflows || !Array.isArray(input.assets) || input.assets.length > 64 ||
      !Array.isArray(input.dependencies) || input.dependencies.length > 64) throw new Error("工作流包格式或版本不受支持");
  for (const workflow of input.workflows) {
    if (!record(workflow) || !validId(workflow.id) || typeof workflow.name !== "string" ||
        !workflow.name.trim() || workflow.name.length > 120 ||
        !["nodes", "edges", "fields"].every(key => Array.isArray(workflow[key]) && workflow[key].every(record)) ||
        workflow.nodes.length > 100 || workflow.edges.length > 300 || workflow.fields.length > 101)
      throw new Error("工作流包中存在无效的工作流");
  }
  if (new Set(input.workflows.map(item => item.id)).size !== input.workflows.length)
    throw new Error("工作流包包含重复的工作流 ID");
  for (const asset of input.assets) {
    if (!record(asset) || !assetName.test(asset.name) || typeof asset.source !== "string" ||
        Buffer.byteLength(asset.source) > 1024 * 1024 || packageHash(asset.source) !== asset.name.split(".")[0])
      throw new Error("工作流包附带脚本校验失败");
  }
  for (const item of input.dependencies) {
    if (!record(item) || !dependencyId.test(item.id) || typeof item.name !== "string" || !item.name || item.name.length > 120)
      throw new Error("工作流包的路径依赖声明无效");
  }
  if (new Set(input.assets.map(asset => asset.name)).size !== input.assets.length ||
      new Set(input.dependencies.map(item => item.id)).size !== input.dependencies.length) throw new Error("工作流包包含重复的依赖");
  const workflows = workflowOrder(input.workflows.map(portableDefinition), input.root);
  const bundle = { format, schemaVersion: 1, root: input.root, workflows, assets: input.assets, dependencies: input.dependencies };
  return { ...bundle, digest: packageHash(JSON.stringify(bundle)) };
}

export async function exportWorkflowPackage(platform, id) {
  const data = await platform.read();
  const entries = new Map(data.workflows.map(entry => [entry.id, entry]));
  const root = entries.get(id)?.draft;
  if (!root) throw new Error("找不到工作流");
  const selected = new Map();
  function collect(workflow) {
    if (selected.has(workflow.id)) return;
    if (selected.size >= maxWorkflows) throw new Error("关联的子流程过多");
    selected.set(workflow.id, workflow);
    for (const node of workflow.nodes) {
      if (node.type !== "module") continue;
      const child = workflow.modules?.[node.id] || entries.get(node.moduleId)?.published;
      if (!child) throw new Error(`请先发布「${node.name}」引用的模块`);
      collect(child);
    }
  }
  collect(root);
  const all = [...selected.values()];
  const exporter = packageAssetExporter(platform.directory, all.map(item => item.cwd).filter(Boolean),
    all.flatMap(item => entries.get(item.id)?.workflowPackage?.dependencies || []));
  const workflows = [];
  for (const item of all) workflows.push(await rewriteWorkflowCode(portableDefinition(item), exporter.exportPath));
  const source = JSON.stringify({ format, schemaVersion: 1, root: root.id,
    workflows: workflowOrder(workflows, root.id), assets: [...exporter.assets.values()], dependencies: [...exporter.dependencies.values()] }, null, 2) + "\n";
  if (Buffer.byteLength(source) > maxBytes) throw new Error("工作流包超过 8 MiB");
  const safeName = root.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "").slice(0, 90) || "工作流";
  return { filename: safeName + workflowPackageExtension, source };
}

function identify(data, bundle) {
  const receipt = (data.workflowPackageReceipts || []).find(item => item.digest === bundle.digest);
  if (receipt) return { receipt };
  const root = bundle.workflows.at(-1);
  const related = data.workflows.filter(item => item.id === bundle.root ||
    (item.workflowPackage?.root && item.workflowPackage.sourceId === bundle.root));
  const matches = related.length ? related : data.workflows.filter(item => item.draft.name.trim() === root.name.trim());
  return { target: matches.length === 1 ? matches[0] : null, conflict: matches.length > 0 };
}

function availableName(data, base) {
  let candidate = base.trim(), index = 1;
  while (data.workflows.some(item => item.draft.name === candidate || item.published?.name === candidate)) {
    const suffix = `（导入 ${++index}）`;
    candidate = base.slice(0, 120 - suffix.length) + suffix;
  }
  return candidate;
}

function missingPaths(entries, dependencies) {
  const used = new Set(entries.flatMap(item => item.draft.nodes.flatMap(node =>
    [node.code, node.agentProcedure].flatMap(code => [...String(code || "").matchAll(dependencyPattern)].map(match => match[1])))));
  return dependencies.filter(item => used.has(item.id));
}

export class WorkflowPackages {
  constructor(platform) {
    this.platform = platform;
    this.inbox = path.join(platform.desk.home, "workflow-imports");
    this.outbox = path.join(platform.desk.home, "workflow-exports");
    this.cache = new Map();
    this.pending = Promise.resolve();
  }

  queue(work) {
    const operation = this.pending.then(work);
    this.pending = operation.catch(() => {});
    return operation;
  }

  async directory(folder) {
    await mkdir(folder, { recursive: true });
    const info = await lstat(folder);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("工作流包目录必须是本机文件夹");
    return folder;
  }

  async read(name) {
    if (!packageFile(name)) throw new Error("工作流包文件名无效");
    await this.directory(this.inbox);
    const file = path.join(this.inbox, name);
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes)
      throw new Error("请选择实际的工作流包文件，大小不得超过 8 MiB");
    const stamp = `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
    const cached = this.cache.get(name);
    if (cached?.stamp === stamp) {
      this.cache.delete(name);
      this.cache.set(name, cached);
      return cached.bundle;
    }
    const handle = await open(file, "r");
    let source;
    try {
      const bytes = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const latest = await handle.stat();
      if (latest.ino !== info.ino || latest.size !== info.size || latest.mtimeMs !== info.mtimeMs ||
          latest.ctimeMs !== info.ctimeMs || bytesRead !== info.size)
        throw new Error("文件正在写入，请刷新后重试");
      source = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead));
    } finally { await handle.close(); }
    const bundle = parsePackage(source);
    this.cache.set(name, { stamp, bundle });
    if (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value);
    return bundle;
  }

  async install(bundle, choice = {}) {
    await this.platform.update(null, async data => {
      const { receipt, conflict, target } = identify(data, bundle);
      if (receipt) return;
      const upgrading = choice.mode === "upgrade";
      if (upgrading && (!target || target.id !== choice.targetId || target.updatedAt !== choice.targetUpdatedAt))
        throw new Error("工作流已变化，请刷新后重新确认");
      if (conflict && !upgrading && choice.mode !== "copy") throw new Error("请先选择升级或另存副本");
      const rootId = upgrading ? target.id : conflict ? randomUUID() : bundle.root;
      const mapping = new Map(bundle.workflows.map(flow => [flow.id, flow.id === bundle.root ? rootId : randomUUID()]));
      // Resolve every marker before touching the local script store.
      const placeholders = new Map(bundle.assets.map(asset => [asset.name, asset.name]));
      const verify = packagePathImporter(placeholders, bundle.dependencies, this.platform.python);
      for (const flow of bundle.workflows) await rewriteWorkflowCode(flow, verify);
      const paths = await materializePackageAssets(this.platform.directory, bundle.assets);
      const replace = packagePathImporter(paths, bundle.dependencies, this.platform.python);
      const now = new Date().toISOString();
      const sourceId = bundle.root;
      const latest = [];
      for (const original of bundle.workflows) {
        const isRoot = original.id === bundle.root;
        const id = mapping.get(original.id);
        const previous = isRoot && upgrading ? target : undefined;
        const draft = await rewriteWorkflowCode({ ...original, id, cwd: previous?.draft.cwd || "",
          name: previous?.draft.name || availableName(data, original.name), createdAt: previous?.draft.createdAt || now,
          nodes: original.nodes.map(node => node.type === "module" ? { ...node, moduleId: mapping.get(node.moduleId) } : node),
        }, replace);
        const resolved = resolveWorkflowModules(draft, data.workflows);
        const errors = validateWorkflow(resolved, data.agents);
        const folderId = previous?.folderId ?? workflowGroup(draft);
        const libraryOrder = previous?.libraryOrder ?? (Math.max(-1, ...data.workflows.map(entry => entry.libraryOrder ?? -1)) + 1);
        const result = { id, draft, enabled: false, published: isRoot ? previous?.published || null : { ...resolved, publishedAt: now },
          errors, updatedAt: now, folderId, libraryOrder,
          workflowPackage: { sourceId, root: isRoot, digest: bundle.digest, dependencies: bundle.dependencies },
        };
        if (previous) data.workflows[data.workflows.indexOf(previous)] = result;
        else data.workflows.push(result);
        latest.push(id);
      }
      data.workflowPackageReceipts = [...(data.workflowPackageReceipts || []), { digest: bundle.digest, rootId, ids: latest }].slice(-500);
    });
  }

  scan() {
    if (!this.scanning) {
      this.scanning = this.queue(() => this.scanInbox()).finally(() => { this.scanning = null; });
    }
    return this.scanning;
  }

  async scanInbox() {
    await this.directory(this.inbox);
    const names = (await readdir(this.inbox, { withFileTypes: true })).filter(item => item.isFile() &&
      packageFile(item.name)).map(item => item.name).sort().slice(0, 100);
    for (const cached of this.cache.keys()) if (!names.includes(cached)) this.cache.delete(cached);
    let data = await this.platform.read();
    const packages = [];
    for (const filename of names) {
      try {
        const bundle = await this.read(filename);
        const root = bundle.workflows.at(-1);
        const missingAgents = workflows => [...new Set(workflows.flatMap(flow => flow.nodes.filter(node =>
            node.type === "agent" && !data.agents.some(agent => agent.id === node.agentId && isConnectedAgent(agent)))
            .map(node => node.agentId || "未选择")))];
        const item = { filename, name: root.name, digest: bundle.digest, modules: bundle.workflows.length - 1 };
        let status = identify(data, bundle);
        if (!status.receipt && !status.conflict) {
          await this.install(bundle);
          data = await this.platform.read();
          status = identify(data, bundle);
        }
        if (status.receipt) {
          const imported = data.workflows.filter(entry => entry.workflowPackage?.digest === bundle.digest &&
            status.receipt.ids.includes(entry.id));
          packages.push({ ...item, status: "imported", id: imported.find(entry => entry.id === status.receipt.rootId)?.id,
            dependencies: missingPaths(imported, bundle.dependencies), agents: missingAgents(imported.map(entry => entry.draft)) });
        } else {
          packages.push({ ...item, status: "conflict", targetId: status.target?.id,
            targetName: status.target?.draft.name, targetUpdatedAt: status.target?.updatedAt, agents: missingAgents(bundle.workflows) });
        }
      } catch (error) { packages.push({ filename, status: "error", error: error.message }); }
    }
    return { revision: data.revision, packages };
  }

  apply(input) {
    return this.queue(async () => {
      if (!["upgrade", "copy"].includes(input.mode))
        throw new Error("请选择当前的工作流包");
      const bundle = await this.read(input.filename);
      if (bundle.digest !== input.digest) throw new Error("文件已变化，请重新查看");
      await this.install(bundle, input);
      return this.scanInbox();
    });
  }

  bind(input) {
    return this.queue(async () => {
      const bundle = await this.read(input.filename);
      if (bundle.digest !== input.digest || !record(input.paths)) throw new Error("工作流包已变化，请重新查看");
      const bindings = new Map();
      for (const [key, value] of Object.entries(input.paths)) {
        if (!bundle.dependencies.some(item => item.id === key) || typeof value !== "string" ||
            !path.isAbsolute(value) || value.length > 2000 || !await stat(value).catch(() => null))
          throw new Error("请填写可访问的本机绝对路径");
        bindings.set(`autoloop-path:${key}`, value);
      }
      await this.platform.update(null, async data => {
        const { receipt } = identify(data, bundle);
        if (!receipt) throw new Error("请先导入工作流包");
        const entries = data.workflows.filter(item => item.workflowPackage?.digest === bundle.digest);
        for (const entry of entries) {
          const draft = await rewriteWorkflowCode(entry.draft, value => bindings.get(value) ?? value);
          entry.draft = draft;
          if (!entry.enabled && entry.published && entry.id !== receipt.rootId)
            entry.published = { ...resolveWorkflowModules(draft, data.workflows), publishedAt: new Date().toISOString() };
          entry.updatedAt = new Date().toISOString();
          entry.errors = validateWorkflow(resolveWorkflowModules(draft, data.workflows), data.agents);
        }
      });
      return this.scanInbox();
    });
  }
}

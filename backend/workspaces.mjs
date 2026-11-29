import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { feishuWorkspace } from "../shared/feishu.mjs";
import { followupRule } from "../shared/task-identity.mjs";

const directoryKey = directory => {
  const normalized = path.resolve(directory);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
};

export async function workspaceDirectory(cwd) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) ||
      !(await stat(cwd).catch(() => null))?.isDirectory())
    throw new Error("请选择一个可访问的本机目录。");
  return path.resolve(cwd);
}

export async function listWorkspaces(desk) {
  const [{ rules }, platform] = await Promise.all([desk.configuration(), desk.platform.read()]);
  const registered = [
    ...(platform.workspaces || []).map(({ id, name, cwd }) => ({ id, name, cwd, feishu: false })),
    ...rules.rules.flatMap(rule => {
      const workspace = feishuWorkspace(rule);
      if (!workspace) return [];
      const { id, name, cwd } = workspace;
      return [{ id, name, cwd, feishu: true }];
    }),
  ];
  const directories = new Map();
  function add(cwd, reference) {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return;
    const key = directoryKey(cwd);
    if (!directories.has(key)) directories.set(key, { cwd, references: [] });
    const references = directories.get(key).references;
    if (!references.some(item => item.kind === reference.kind && item.id === reference.id))
      references.push(reference);
  }
  for (const rule of rules.rules) {
    if (feishuWorkspace(rule) || followupRule(rule) || desk.platform.isTestRule(rule, rules.agents)) continue;
    add(rule.cwd, { kind: "task", id: rule.name, name: rule.displayName || rule.name });
  }
  for (const { id, draft, published } of platform.workflows) {
    const reference = { kind: "workflow", id, name: draft?.name || published?.name };
    add(published?.cwd, reference);
    add(draft?.cwd, reference);
  }
  const keys = new Set(registered.map(item => directoryKey(item.cwd)));
  return {
    revision: platform.revision,
    workspaces: registered.map(item => ({ ...item, references: directories.get(directoryKey(item.cwd))?.references || [] })),
    candidates: [...directories].filter(([key]) => !keys.has(key)).map(([, item]) => item),
  };
}

export async function saveLocalWorkspace(desk, input) {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 40 || /[\r\n]/.test(name)) throw new Error("工作区名称须为 1–40 个字符且不能换行。");
  if (!input.revision) throw new Error("请刷新工作区列表后重试。");
  const cwd = await workspaceDirectory(input.cwd);
  await desk.platform.update(input.revision, async data => {
    const local = data.workspaces ||= [];
    const index = local.findIndex(item => item.id === input.id);
    if (input.id && index < 0) throw new Error("工作区已移除，请刷新。");
    const occupied = [...local.filter(item => item.id !== input.id), ...await desk.feishuWorkspaces()];
    if (occupied.some(item => directoryKey(item.cwd) === directoryKey(cwd)))
      throw new Error("这个目录已登记为工作区。");
    const workspace = { id: input.id || randomUUID(), name, cwd };
    if (index < 0) local.push(workspace);
    else local[index] = workspace;
  });
  return listWorkspaces(desk);
}

export async function removeLocalWorkspace(desk, input) {
  if (!input.revision) throw new Error("请刷新工作区列表后重试。");
  await desk.platform.update(input.revision, data => {
    const local = data.workspaces || [];
    const index = local.findIndex(item => item.id === input.id);
    if (index < 0) throw new Error("工作区已移除，请刷新。");
    local.splice(index, 1);
  });
  return listWorkspaces(desk);
}

export const workflowGroups = { basic: "基础流程", module: "模块" };

export function workflowGroup(workflow) {
  return workflow?.nodes?.some(node => node.type === "module") ? "module" : "basic";
}

export function migrateWorkflowLibrary(data) {
  if (data.workflowLibraryVersion === 1) return data;
  const oldFolders = data.workflowFolders || [];
  const folderIds = new Set(oldFolders.map(folder => folder.id));
  const defaults = Object.entries(workflowGroups).map(([id, name], libraryOrder) => ({ id, name, parentId: "", libraryOrder }));
  const folders = oldFolders.map(({ group, ...folder }, libraryOrder) => ({
    ...folder, libraryOrder,
    parentId: folderIds.has(folder.parentId) ? folder.parentId : Object.hasOwn(workflowGroups, group) ? group : "",
  }));
  const workflows = data.workflows.map((entry, index) => ({
    ...entry, libraryOrder: folders.length + index,
    folderId: folderIds.has(entry.folderId) ? entry.folderId : workflowGroup(entry.draft),
  }));
  return { ...data, workflowLibraryVersion: 1, workflowFolders: [...defaults, ...folders], workflows };
}

export function workflowLibraryChildren(data, parentId) {
  return [
    ...data.workflowFolders.filter(folder => folder.parentId === parentId).map(item => ({ kind: "folder", item })),
    ...data.workflows.filter(entry => entry.folderId === parentId).map(item => ({ kind: "workflow", item })),
  ].sort((a, b) => a.item.libraryOrder - b.item.libraryOrder);
}

export function workflowLibraryItem(data, { kind, id }) {
  if (kind === "folder") return data.workflowFolders.find(folder => folder.id === id);
  if (kind === "workflow") return data.workflows.find(entry => entry.id === id);
}

export function workflowFolderPath(folders, id) {
  const names = [];
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const folder = folders.find(item => item.id === id);
    if (!folder) break;
    names.unshift(folder.name);
    id = folder.parentId;
  }
  return names.join(" / ");
}

export function workflowLibraryMoveError(data, source, { folderId, anchor, placement }) {
  const item = workflowLibraryItem(data, source);
  if (!item) return "移动项不存在，请刷新列表";
  const folders = data.workflowFolders;
  let parent = folders.find(folder => folder.id === folderId);
  if (folderId && !parent) return "目标文件夹不存在，请刷新列表";
  if (anchor || placement) {
    const sibling = anchor && workflowLibraryItem(data, anchor);
    if (!sibling || (sibling.parentId ?? sibling.folderId) !== folderId ||
        !["before", "after"].includes(placement) || sibling === item) return "排序位置已变更，请刷新列表";
  }
  if (source.kind !== "folder") return "";
  const visited = new Set([item.id]);
  while (parent) {
    if (visited.has(parent.id)) return "不能移入自己或自己的子文件夹";
    visited.add(parent.id);
    parent = folders.find(item => item.id === parent.parentId);
  }
  if (folders.some(folder => folder !== item && folder.parentId === folderId && folder.name.toLowerCase() === item.name.toLowerCase())) {
    return "此处已有同名文件夹";
  }
  return "";
}

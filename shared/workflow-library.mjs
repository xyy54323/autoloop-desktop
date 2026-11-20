export const workflowGroups = { basic: "基础流程", module: "模块" };

export function workflowGroup(workflow) {
  return workflow?.nodes?.some(node => node.type === "module") ? "module" : "basic";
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

export function workflowFolderMoveError(folders, folder, parentId) {
  if (!folder) return "文件夹不存在，请刷新列表";
  let parent = folders.find(item => item.id === parentId);
  if (parentId && parent?.group !== folder.group) return "请选择当前分类中的文件夹";
  const visited = new Set([folder.id]);
  while (parent) {
    if (visited.has(parent.id)) return "不能移入自己或自己的子文件夹";
    visited.add(parent.id);
    parent = folders.find(item => item.id === parent.parentId);
  }
  if (folders.some(item => item.id !== folder.id && item.group === folder.group &&
    item.parentId === parentId && item.name.toLowerCase() === folder.name.toLowerCase())) {
    return "此处已有同名文件夹";
  }
  return "";
}

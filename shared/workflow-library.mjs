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

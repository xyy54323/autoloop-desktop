export function moduleFields(workflow) {
  return (workflow?.fields || []).filter(field => field.name !== "messages" && !field.system);
}

export function resolveWorkflowModules(workflow, entries, snapshots = {}) {
  const modules = [];
  for (const node of workflow.nodes || []) {
    if (node.type !== "module" || !node.moduleId || !node.moduleVersion) continue;
    const saved = Object.hasOwn(snapshots, node.id) ? snapshots[node.id] : null;
    const latest = entries.find(entry => entry.id === node.moduleId)?.published;
    const child = saved?.id === node.moduleId && saved.publishedAt === node.moduleVersion ? saved
      : latest?.id === node.moduleId && latest.publishedAt === node.moduleVersion ? latest : null;
    if (child?.modulePorts) modules.push([node.id, child]);
  }
  return modules.length ? { ...workflow, modules: Object.fromEntries(modules) } : workflow;
}

export function usesWorkflowSharedContext(workflow) {
  return workflow.nodes.some(node => node.type === "agent" && node.readSharedContext === true) ||
    Object.values(workflow.modules || {}).some(usesWorkflowSharedContext);
}

export function workflowNodeAtPath(workflow, path) {
  const segments = String(path || "").split("/");
  const id = segments.pop();
  for (const segment of segments) {
    if (!Object.hasOwn(workflow?.modules || {}, segment)) return undefined;
    workflow = workflow.modules[segment];
  }
  return workflow?.nodes?.find(node => node.id === id);
}

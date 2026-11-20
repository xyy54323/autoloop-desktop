export function moduleFields(workflow) {
  return (workflow?.fields || []).filter(field => field.name !== "messages" && !field.system);
}

export function resolveWorkflowModules(workflow, entries) {
  const published = new Map(entries.map(entry => [entry.id, entry.published]));
  const modules = [];
  const { modules: _snapshots, ...definition } = workflow;
  if (!Array.isArray(workflow.nodes)) return definition;
  const nodes = workflow.nodes.map(node => {
    const child = node.type === "module" && published.get(node.moduleId);
    if (!child?.publishedAt) return node;
    modules.push([node.id, child]);
    return { ...node, moduleVersion: child.publishedAt };
  });
  return { ...definition, nodes, ...(modules.length && { modules: Object.fromEntries(modules) }) };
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

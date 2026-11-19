export const tools = [
  { id: "task_progress", name: "查任务进度", description: "读取执行节点、耗时和结果。", icon: "clock" },
  { id: "desktop_capture", name: "截图", description: "截取主屏、指定窗口或 Autoloop 当前页面。", icon: "window" },
];

export const knownTool = id => tools.some(tool => tool.id === id);
export const validToolList = ids => Array.isArray(ids) && ids.every(knownTool) && new Set(ids).size === ids.length;
export const toolEnabled = (settings, id) => knownTool(id) && settings.tools?.[id] !== false;
export const routerTools = router => router?.tools ?? tools.map(tool => tool.id);

export const canCallAgent = agent => Boolean(agent && (typeof agent.callable === "boolean" ? agent.callable : agent.installed));
export const isConnectedAgent = agent => Boolean(agent?.enabled && canCallAgent(agent));
export function agentStatus(agent) {
  const callable = canCallAgent(agent);
  const discovered = Boolean(agent.discovered || callable);
  return { discovered, callable, connected: Boolean(agent.enabled && callable) };
}
export function agentStatusText(agent) {
  const state = agentStatus(agent);
  if (state.connected) return "已接入 · 可用于调度和工作流";
  if (state.callable) return "可调用 · 尚未接入";
  if (state.discovered) return agent.enabled ? "已发现 · 启动入口不可用，接入设置已保留" : "已发现 · 尚无可调用的启动入口";
  return "未发现安装或配置";
}

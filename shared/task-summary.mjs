import { scheduleOf } from "./schedule.mjs";

export function taskSchedule(task) {
  const schedule = task?.schedule ? { ...task, mode: task.schedule } : scheduleOf(task);
  if (schedule.mode === "daily") return `每天 ${schedule.time}`;
  if (schedule.mode === "weekly") return `每周${["日", "一", "二", "三", "四", "五", "六"][Number(schedule.weekday)]} ${schedule.time}`;
  if (schedule.mode === "monthly") return `每月 ${schedule.monthday} 号 ${schedule.time}`;
  if (schedule.mode === "hourly") return `每小时 ${schedule.minute} 分`;
  if (schedule.mode === "cron") return `自定义 · ${schedule.cron}`;
  if (schedule.mode === "event") return `事件 · ${schedule.eventTypes || "未填写"}`;
  return "手动运行";
}

export function taskTarget(task, platform, agents = []) {
  if (task.workflowId === "auto") {
    if (platform?.router?.mode === "agent") return `自动分配 · ${platform.agents.find(agent => agent.id === platform.router.agentId)?.name || "未设置 Agent"}`;
    return "人工选择工作流";
  }
  if (task.workflowId) {
    const entry = platform?.workflows.find(item => item.id === task.workflowId);
    return entry?.published?.name || entry?.draft?.name || "工作流已删除";
  }
  return `直接执行 · ${agents.find(agent => agent.id === task.to)?.name || task.to || "未选择"}`;
}

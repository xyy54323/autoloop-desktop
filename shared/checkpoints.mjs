import { taskNumber, taskOf } from "./task-identity.mjs";
import { isWorkflowEnabled } from "./workflow-status.mjs";

export function checkpointResumeError(run, runs, workflows) {
  if (run?.test) return "测试快照只能查看检查点，请在正式任务中继续。";
  const taskId = taskOf(run);
  if (!run?.hasWorkflow || !taskNumber(taskId) || !["done", "failed"].includes(run.state) ||
      runs.find(item => taskOf(item) === taskId)?.id !== run.id)
    return "请从任务最新的已结束运行中选择检查点。";
  if (!workflows.some(entry => entry.id === run.workflowId && isWorkflowEnabled(entry)))
    return "工作流不存在或未启用，无法从检查点继续。";
  return "";
}

export function checkpointTitle(item, workflow) {
  const names = new Map((workflow?.nodes || []).map(node => [node.id, node.name || node.id]));
  if (item.nodes?.length) return item.nodes.map(id => names.get(id) || id).join("、") + " · 完成";
  if (item.step < 0) return "输入准备";
  if (item.step === 0) return "开始";
  return "保存进度";
}

export function checkpointNext(item, workflow) {
  const names = new Map((workflow?.nodes || []).map(node => [node.id, node.name || node.id]));
  return item.next.map(id => names.get(id) || id).join("、");
}

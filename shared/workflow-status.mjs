export const isWorkflowEnabled = entry => Boolean(entry?.published && entry.enabled !== false);
export const unavailableFollowupWorkflow = "原任务的工作流已删除或停用，请选择可用的工作流新建任务。";

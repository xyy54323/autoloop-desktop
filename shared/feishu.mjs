export const feishuSource = "desk-feishu";
export const feishuEvent = "message.received";
export const feishuWorkspaceTitle = "飞书 · ";
export const feishuWorkspaceId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const feishuWorkspaceEvent = id => `workspace.${id}`;
export const feishuDispatchPrefix = "autoloop:feishu-dispatch\n";
export const feishuEventDetailLimit = 4000;

export function feishuDispatchDetail(workflowId, text, { userRequest, imageNotes, workspaceAccess, attachments, routerHistory } = {}) {
  const dispatch = {
    workflowId, text, ...(userRequest && { userRequest }), ...(imageNotes && { imageNotes }),
    ...(workspaceAccess && { workspaceAccess }), ...(attachments?.length && { attachments }),
  };
  let detail = feishuDispatchPrefix + JSON.stringify(dispatch);
  if (Array.from(detail).length > feishuEventDetailLimit) return null;
  if (!workflowId && routerHistory?.length) {
    const history = [];
    for (const turn of routerHistory.slice(-12).reverse()) {
      if (!turn.text?.trim()) continue;
      const truncated = { role: turn.role, text: Array.from(turn.text).slice(0, 350).join("") };
      const candidate = feishuDispatchPrefix + JSON.stringify({ ...dispatch, routerHistory: [truncated, ...history] });
      if (Array.from(candidate).length > feishuEventDetailLimit) break;
      history.unshift(truncated);
      detail = candidate;
    }
  }
  return detail;
}

export function feishuWorkspace(rule) {
  if (rule.when?.source !== feishuSource || rule.when.types?.length !== 1 ||
      !rule.name.startsWith(feishuWorkspaceTitle)) return null;
  const [type] = rule.when.types;
  if (!type.startsWith("workspace.")) return null;
  const id = type.slice("workspace.".length);
  if (!feishuWorkspaceId.test(id)) return null;
  return { id, name: rule.name.slice(feishuWorkspaceTitle.length), cwd: rule.cwd, ruleName: rule.name };
}

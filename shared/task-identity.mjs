export const followupSource = "desk-task-followup";
export const followupType = workspaceId => `workspace.${workspaceId}`;
export const followupId = /^[a-f0-9]{40}$/;
export const taskNumber = value => Number.isSafeInteger(value) && value > 0;
export const taskOf = run => run?.taskId ?? run?.originAutoloopRun ?? run?.autoloopRun;
export const followupRule = rule => rule.when?.source === followupSource;

export function taskIntent(input) {
  const text = input.trim();
  if (/^(?:请)?(?:新开|新建|另开|重新开)(?:一个新的|一个|一条)?(?:任务|工作流)(?=$|[\s，。！？：,:!?]|帮我|做|用|来|查|处理)/u.test(text))
    return { newTask: true };
  const continuation = /^(?:请)?(?:继续(?:此任务|这条任务|任务)?|接着做)(?=$|[\s#，。！？：,:!?]|帮我|做|用|来|查|处理)/u.exec(text);
  if (!continuation) return null;
  const rest = text.slice(continuation[0].length).trim();
  const numbered = /^#\s*([1-9]\d*)(?=$|[\s，。！？：,:!?])/u.exec(rest);
  return {
    taskId: numbered ? Number(numbered[1]) : undefined,
    text: (numbered ? rest.slice(numbered[0].length) : rest).replace(/^[\s，。！？：,:!?]+/u, ""),
  };
}

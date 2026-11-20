export const followupSource = "desk-task-followup";
export const followupType = workspaceId => `workspace.${workspaceId}`;
export const followupId = /^[a-f0-9]{40}$/;
export const taskNumber = value => Number.isSafeInteger(value) && value > 0;
export const taskOf = run => run?.taskId ?? run?.originAutoloopRun ?? run?.autoloopRun;
export const followupRule = rule => rule.when?.source === followupSource;

const continuation = /^(?:请)?(?:继续(?:\s*在\s*(?:上一个|上一条|上个|上条|上次的?)任务(?:上)?(?:工作|做)?|\s*(?:上一个|上一条|上个|上条|上次的?|此|这条|这项)?任务)?|接着做)(?=$|[\s#＃，。！？：,:!?]|帮我|做|用|来|查|处理)/u;
const numberedTask = /^[#＃]\s*([0-9０-９]+)(?=$|[\s，。！？：,:!?]|继续|接着做)/u;
const stripSeparators = text => text.replace(/^[\s，。！？：,:!?]+/u, "");
const readTaskId = match => Number(match[1].normalize("NFKC"));

export function taskIntent(input) {
  const text = input.trim();
  if (/^(?:请)?(?:新开|新建|另开|重新开)(?:一个新的|一个|一条)?(?:任务|工作流)(?=$|[\s，。！？：,:!?]|帮我|做|用|来|查|处理)/u.test(text))
    return { newTask: true };

  const prefix = numberedTask.exec(text);
  const commandText = prefix ? stripSeparators(text.slice(prefix[0].length)) : text;
  const command = continuation.exec(commandText);
  if (!command) return null;
  const rest = stripSeparators(commandText.slice(command[0].length));
  const suffix = prefix ? null : numberedTask.exec(rest);
  return {
    taskId: prefix || suffix ? readTaskId(prefix || suffix) : undefined,
    text: suffix ? stripSeparators(rest.slice(suffix[0].length)) : rest,
  };
}

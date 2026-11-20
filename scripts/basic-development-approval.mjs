import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { DeskService } from "../backend/service.mjs";
import { withApprovalComments, validateWorkflow } from "../shared/workflows.mjs";

const invalidResult = "'needs_review': True}";
const validResult = "'needs_review': data['needs_review']}";
const edge = (source, target, field, value) => ({
  id: `${source}-${target}`, source, target,
  ...(field && { condition: { field, op: "eq", value } }),
});

export function addExecutionApproval(workflow) {
  const upgraded = structuredClone(workflow);
  const { fields, nodes, edges } = upgraded;
  if (nodes.some(node => node.id === "execute_plan") &&
      edges.some(link => link.source === "approve_plan" && link.target === "execute_plan")) return workflow;

  const process = nodes.find(node => node.id === "process" && node.type === "agent" && node.outputField === "codex_result");
  const check = nodes.find(node => node.id === "review_check" && node.type === "python");
  const review = nodes.find(node => node.id === "review" && node.type === "approval");
  const finish = nodes.find(node => node.id === "finish" && node.type === "python");
  const originalEdges = [
    edge("__start__", "process"), edge("process", "review_check"),
    edge("review_check", "review", "needs_review", true), edge("review_check", "finish"),
    edge("review", "finish"), edge("finish", "__end__"),
  ];
  if (!process || !check?.code.includes(invalidResult) || !check.code.trimEnd().endsWith(validResult) || !review ||
      !finish || nodes.length !== 4 || edges.length !== originalEdges.length || !originalEdges.every(original =>
        edges.some(link => link.source === original.source && link.target === original.target &&
          isDeepStrictEqual(link.condition, original.condition))) ||
      fields.some(field => ["approval_mode", "plan_decision"].includes(field.name))) {
    throw new Error("基础开发工作流与预期结构不符，请核对当前节点和连线");
  }

  process.prompt += "\n如果仅提交待批准的执行方案并需要用户同意后继续实际工作，在上述 JSON 中额外写入布尔值 continue_after_approval: true，并在 result 中写清批准后要执行的具体步骤。已执行完毕、仅需复核结果或需要用户补充信息时省略该字段。";
  check.code = check.code.replace(invalidResult, "'needs_review': True, 'approval_mode': 'review'}")
    .replace(validResult, [
      "'needs_review': data['needs_review'],",
      "    'approval_mode': ('execute' if data['needs_review'] and data.get('continue_after_approval') is True and not state.get('plan_decision')",
      "                      else 'review' if data['needs_review'] else 'none')}",
    ].join("\n"));
  finish.code = "if state.get('plan_decision') == '拒绝':\n    return {'output': '执行方案已拒绝。\\n\\n' + state['output']}\n" + finish.code;
  finish.x = 1390;
  fields.push(
    { name: "approval_mode", type: "string", default: "none", reducer: "replace", description: "审批用途" },
    { name: "plan_decision", type: "string", default: "", reducer: "replace", description: "是否批准执行方案" },
  );
  nodes.push(
    { ...review, id: "approve_plan", name: "批准执行方案", question: "是否同意按此方案继续执行？", options: ["同意", "拒绝"], outputField: "plan_decision", x: 825, y: -75 },
    { ...process, id: "execute_plan", name: "Codex 执行已批准方案", x: 1100, y: -75 },
  );
  const result = withApprovalComments(upgraded);
  const commentsField = result.fields.find(field => field.system === "approval-comments")?.name;
  const execute = nodes.at(-1);
  execute.prompt = [
    "用户已经同意本任务的执行方案。现在在原工作区执行已获批准的步骤，按项目约定检查修改。同一范围无需再次征求同意。",
    "原始任务：{{input}}",
    "已批准的方案：{{output}}",
    ...(commentsField ? [`审批意见按节点记录，采用 approve_plan 对应意见：{{${commentsField}}}`] : []),
    '最后只输出一个 JSON 对象，字段为 result、布尔值 needs_review 和 review_reason。result 写实际变更、验证和未完成事项。',
  ].join("\n");
  execute.inputFields = [];
  result.edges = [
    ...edges.filter(link => link.source !== "review_check"),
    edge("review_check", "approve_plan", "approval_mode", "execute"),
    edge("review_check", "review", "approval_mode", "review"), edge("review_check", "finish"),
    edge("approve_plan", "execute_plan", "plan_decision", "同意"), edge("approve_plan", "finish"),
    edge("execute_plan", "review_check"),
  ];
  return result;
}

export function prepareBasicDevelopment(workflow) {
  const choices = ["通过", "要求修改", "终止"];
  const revision = edge("review", "process", "review_decision", choices[1]);
  const planned = addExecutionApproval(workflow);
  const updated = withApprovalComments(structuredClone(planned));
  const process = updated.nodes.find(node => node.id === "process" && node.type === "agent");
  const check = updated.nodes.find(node => node.id === "review_check" && node.type === "python");
  const review = updated.nodes.find(node => node.id === "review" && node.type === "approval");
  const execute = updated.nodes.find(node => node.id === "execute_plan" && node.type === "agent");
  const reviewEdges = updated.edges.filter(link => link.source === "review");
  if (process?.contextKey && execute?.contextKey && isDeepStrictEqual(review?.options, choices) &&
      reviewEdges.some(link => link.target === revision.target && isDeepStrictEqual(link.condition, revision.condition))) {
    return workflow;
  }
  if (!process || !execute || review?.outputField !== "review_decision" ||
      !check?.code.includes("'approval_mode': 'review'}") || !check.code.includes("not state.get('plan_decision')") ||
      reviewEdges.length !== 1 || reviewEdges[0].target !== "finish" || reviewEdges[0].condition) {
    throw new Error("基础开发的结果审核结构需要核对");
  }

  process.contextKey ||= randomUUID();
  execute.contextKey ||= randomUUID();
  review.options = choices;
  const commentsField = updated.fields.find(field => field.system === "approval-comments").name;
  process.prompt += [
    "\n如果审核选择为「要求修改」，按审核意见修订上一轮结果，并完成相应验证。该选择允许继续处理原任务范围内的修订。",
    "审核选择：{{review_decision}}",
    `审核意见按节点记录，采用 review 对应的意见：{{${commentsField}}}`,
    "上一轮结果：{{output}}",
  ].join("\n");
  check.code = check.code.replace("'approval_mode': 'review'}", "'approval_mode': 'review', 'review_decision': '', 'plan_decision': ''}")
    .replace("'approval_mode': ('execute'", "'review_decision': '', 'plan_decision': '',\n    'approval_mode': ('execute'");
  updated.edges.splice(updated.edges.indexOf(reviewEdges[0]), 0, revision);
  return updated;
}

export async function updateBasicDevelopmentApproval(desk, { apply = false } = {}) {
  const { workflows, agents, revision } = await desk.platform.read();
  const matches = workflows.filter(entry => entry.published?.name === "基础开发");
  if (matches.length !== 1 || matches[0].enabled === false) throw new Error("找不到唯一启用的基础开发工作流");
  const [{ draft, published: { publishedAt, ...published } }] = matches;
  if (!isDeepStrictEqual(draft, published)) throw new Error("基础开发存在未发布的草稿，请先核对草稿");
  const workflow = prepareBasicDevelopment(draft);
  const errors = validateWorkflow(workflow, agents);
  if (errors.length) throw new Error(errors.join("\n"));
  if (workflow === draft) return "基础开发已经支持方案执行、审核回流和 Agent 会话续接";
  if (!apply) return "基础开发方案执行、审核回流和 Agent 会话续接通过配置校验";
  await desk.saveWorkflow({ revision, workflow, publish: true });
  return "基础开发已启用方案执行、审核回流和 Agent 会话续接";
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(await updateBasicDevelopmentApproval(new DeskService(), { apply: process.argv[2] === "--apply" }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

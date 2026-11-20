import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { DeskService } from "../backend/service.mjs";
import { approvalCommentsName, withApprovalComments, validateWorkflow } from "../shared/workflows.mjs";

const invalidResult = "'needs_review': True}";
const validResult = "'needs_review': data['needs_review']}";
const bareApprovalInstruction = "如果审核选择是「通过」且没有附带意见，确认上一轮结果并收尾，避免重复执行。如果尚未审核，按本轮任务要求处理。";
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

function prepareDirectApproval(workflow) {
  const choices = ["通过", "要求修改", "终止"];
  const reviewReturn = { ...edge("review", "process", "review_decision", "终止"), label: "交回 Codex", feedback: true };
  reviewReturn.condition.op = "ne";
  const planReturn = { ...edge("approve_plan", "process", "plan_decision", "同意"), label: "批准后交回 Codex", feedback: true };
  const hasEdge = (graph, expected) => graph.edges.some(link =>
    link.source === expected.source && link.target === expected.target && isDeepStrictEqual(link.condition, expected.condition));
  if ([reviewReturn, planReturn].every(expected => hasEdge(workflow, expected)) &&
      !workflow.nodes.some(node => ["execute_plan", "review_resolution"].includes(node.id))) return workflow;
  const hadResolution = workflow.nodes.some(node => node.id === "review_resolution");
  const planned = hadResolution ? workflow : addExecutionApproval(workflow);
  const updated = withApprovalComments(structuredClone(planned));
  const process = updated.nodes.find(node => node.id === "process" && node.type === "agent");
  const check = updated.nodes.find(node => node.id === "review_check" && node.type === "python");
  const review = updated.nodes.find(node => node.id === "review" && node.type === "approval");
  const planApproval = updated.nodes.find(node => node.id === "approve_plan" && node.type === "approval");
  const checksPlan = hadResolution ? "state.get('approval_action') != '继续执行'" : "not state.get('plan_decision')";
  const expected = hadResolution
    ? [edge("review", "review_resolution"), edge("approve_plan", "review_resolution")]
    : [edge("review", "finish"), edge("approve_plan", "execute_plan", "plan_decision", "同意")];
  if (!process || !planApproval || review?.outputField !== "review_decision" ||
      !check?.code.includes(checksPlan) || !expected.every(link => hasEdge(updated, link))) {
    throw new Error("基础开发的审核结构需要核对");
  }

  process.contextKey ||= randomUUID();
  review.options = choices;
  const commentsField = updated.fields.find(field => field.system === "approval-comments").name;
  process.prompt = process.prompt.replace(/\n(?:如果审核选择为「要求修改」，按审核意见修订上一轮结果|审核动作为「继续执行」时)[\s\S]*$/u, "") + [
    "\n如果方案选择是「同意」，执行已批准的方案，使用 approve_plan 对应的意见。如果审核选择是「要求修改」，或选择「通过」时附带修改意见，按 review 对应的意见继续处理。",
    bareApprovalInstruction,
    "方案选择：{{plan_decision}}",
    "审核选择：{{review_decision}}",
    `审核意见：{{${commentsField}}}`,
    "上一轮结果：{{output}}",
  ].join("\n");
  const oldReset = "'review_decision': '', 'plan_decision': ''" +
    (hadResolution ? ", 'approval_action': '', 'review_feedback': ''" : "");
  const calculate = check.code.replace(checksPlan, "not state.get('plan_decision')")
    .replace(`, ${oldReset}}`, "}")
    .replace(`    ${oldReset},\n`, "");
  check.code = [
    "def evaluate_result():",
    ...calculate.trimEnd().split("\n").map(line => `    ${line}`),
    "result = evaluate_result()",
    `if state.get('review_decision') == '通过' and not state.get('${commentsField}', {}).get('review', '').strip():`,
    "    result.update({'approval_mode': 'none', 'needs_review': False})",
    "return {**result, 'review_decision': '', 'plan_decision': ''}",
  ].join("\n");
  updated.fields = updated.fields.filter(field => !["approval_action", "review_feedback"].includes(field.name));
  const removed = new Set(["execute_plan", "review_resolution"]);
  updated.nodes = updated.nodes.filter(node => !removed.has(node.id));
  const checkLabels = { approve_plan: "需要批准方案", review: "需要人工审核", finish: "无需审核" };
  updated.edges = [
    ...updated.edges.filter(link => !["review", "approve_plan"].includes(link.source) &&
      !removed.has(link.source) && !removed.has(link.target)).map(link =>
      link.source === "review_check" && Object.hasOwn(checkLabels, link.target) ? { ...link, label: checkLabels[link.target] } : link),
    reviewReturn, { ...edge("review", "finish"), label: "终止" },
    planReturn, { ...edge("approve_plan", "finish"), label: "拒绝" },
  ];
  return updated;
}

function preparePlanApproval(workflow) {
  const fromPlan = workflow.edges.filter(link => link.source === "approve_plan");
  if (fromPlan.length === 1 && fromPlan[0].target === "process" && fromPlan[0].feedback && !fromPlan[0].condition &&
      workflow.nodes.find(node => node.id === "review_check")?.code.includes("if state.get('plan_decision') == '拒绝':"))
    return workflow;

  const updated = withApprovalComments(structuredClone(prepareDirectApproval(workflow)));
  const process = updated.nodes.find(node => node.id === "process" && node.type === "agent");
  const check = updated.nodes.find(node => node.id === "review_check" && node.type === "python");
  const planGuard = "not state.get('plan_decision')";
  const reset = "return {**result, 'review_decision': '', 'plan_decision': ''}";
  if (!process || !check?.code.includes(planGuard) || !check.code.trimEnd().endsWith(reset))
    throw new Error("基础开发拒绝回流需要核对现有审核逻辑");

  const comments = updated.fields.find(field => field.system === "approval-comments").name;
  process.prompt += "\n如果方案选择是「拒绝」，原方案未获授权。收到 approve_plan 的修改意见时，仅修订方案，返回 needs_review: true 和 continue_after_approval: true，等待再次批准。没有修改意见时，确认方案已拒绝并收尾。";
  check.code = check.code.replace(planGuard, "state.get('plan_decision') != '同意'").replace(reset, [
    "if state.get('plan_decision') == '拒绝':",
    `    if not state.get('${comments}', {}).get('approve_plan', '').strip():`,
    "        result.update({'approval_mode': 'none', 'needs_review': False})",
    "    elif result['approval_mode'] == 'none':",
    "        result.update({'approval_mode': 'review', 'needs_review': True})",
    reset,
  ].join("\n"));
  updated.edges = [
    ...updated.edges.filter(link => link.source !== "approve_plan"),
    { ...edge("approve_plan", "process"), label: "交回 Codex", feedback: true },
  ];
  return updated;
}

export function prepareBasicDevelopment(workflow) {
  const planned = preparePlanApproval(workflow);
  const reviewLinks = planned.edges.filter(link => link.source === "review");
  const dispatchLinks = planned.edges.filter(link => link.source === "review_dispatch");
  const revise = { ...edge("review_dispatch", "process", "revise_review", true), label: "交回 Codex", feedback: true };
  if (planned.nodes.some(node => node.id === "review_dispatch" && node.type === "python") &&
      reviewLinks.length === 1 && reviewLinks[0].target === "review_dispatch" && !reviewLinks[0].condition &&
      dispatchLinks.length === 2 && dispatchLinks.some(link => link.target === "process" && link.feedback &&
        isDeepStrictEqual(link.condition, revise.condition)) &&
      dispatchLinks.some(link => link.target === "finish" && !link.condition)) return planned;

  const updated = withApprovalComments(structuredClone(planned));
  const review = updated.nodes.find(node => node.id === "review" && node.type === "approval" &&
    node.outputField === "review_decision");
  const process = updated.nodes.find(node => node.id === "process" && node.type === "agent");
  const check = updated.nodes.find(node => node.id === "review_check" && node.type === "python");
  const finish = updated.nodes.find(node => node.id === "finish" && node.type === "python");
  const previousCondition = { field: "review_decision", op: "ne", value: "终止" };
  if (!review || !process || !check || !finish || reviewLinks.length !== 2 ||
      !reviewLinks.some(link => link.target === "process" && isDeepStrictEqual(link.condition, previousCondition)) ||
      !reviewLinks.some(link => link.target === "finish" && !link.condition) ||
      updated.nodes.some(node => node.id === "review_dispatch") ||
      updated.fields.some(field => field.name === "revise_review")) {
    throw new Error("基础开发的结果审核结构需要核对");
  }

  const comments = approvalCommentsName(updated);
  if (process.prompt.includes(bareApprovalInstruction))
    process.prompt = process.prompt.replace(bareApprovalInstruction, "如果尚未审核，按本轮任务要求处理。");
  process.prompt += "\n根据审核意见修订结果时，在 result 中写出可直接使用的完整正文，并保留仍适用的操作步骤。";
  check.code = check.code.replace([
    `if state.get('review_decision') == '通过' and not state.get('${comments}', {}).get('review', '').strip():`,
    "    result.update({'approval_mode': 'none', 'needs_review': False})",
    "",
  ].join("\n"), "");
  updated.fields.push({ name: "revise_review", type: "boolean", default: false, reducer: "replace" });
  const dispatchX = (review.x ?? 815) + 300;
  finish.x = Math.max(finish.x ?? 0, dispatchX + 300);
  if (updated.positions?.end)
    updated.positions.end.x = Math.max(updated.positions.end.x, finish.x + 300);
  updated.nodes.push({
    id: "review_dispatch", type: "python", name: "审核分流",
    x: dispatchX, y: review.y ?? 380,
    code: [
      "decision = state.get('review_decision')",
      `comment = state.get('${comments}', {}).get('review', '').strip()`,
      "return {'revise_review': decision == '要求修改' or (decision == '通过' and bool(comment))}",
    ].join("\n"),
  });
  updated.edges = [
    ...updated.edges.filter(link => link.source !== "review"),
    edge("review", "review_dispatch"),
    revise,
    { ...edge("review_dispatch", "finish"), label: "完成审核" },
  ];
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
  const success = "基础开发已启用审核通过保留正文及有意见返回修订";
  if (workflow === draft) return success;
  if (!apply) return "基础开发结果审核变更通过配置校验";
  await desk.saveWorkflow({ revision, workflow, publish: true });
  return success;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(await updateBasicDevelopmentApproval(new DeskService(), { apply: process.argv[2] === "--apply" }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

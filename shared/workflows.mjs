import { isConnectedAgent } from "./agents.mjs";
import { validToolList } from "./tools.mjs";
import { workspaceAccess } from "./workspace-access.mjs";
import { moduleFields, usesWorkflowSharedContext } from "./workflow-modules.mjs";
export const NODE_TYPES = { agent: "调用 Agent", python: "Python 代码", set: "更新数据", condition: "条件分支", approval: "人工确认", module: "调用模块" };
export const FIELD_TYPES = { string: "文本", number: "数字", boolean: "是 / 否", list: "列表", object: "对象" };
export const OPERATORS = { eq: "等于", ne: "不等于", contains: "包含", gt: "大于", lt: "小于", truthy: "为真" };
const identifier = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const reserved = new Set(["class", "def", "return", "import", "from", "if", "else", "for", "while", "None", "True", "False", "global", "lambda", "try", "except", "with", "as", "pass", "in", "is", "not", "and", "or", "async", "await", "yield", "del", "raise", "break", "continue", "finally", "nonlocal", "assert", "elif"]);
export const validFieldName = name => identifier.test(name) && !reserved.has(name) && !name.startsWith("__");
export const messagesField = { name: "messages", type: "list", default: [], reducer: "append", description: "工作流消息记录" };

export function approvalCommentsName(workflow) {
  if (!Array.isArray(workflow?.nodes) || !Array.isArray(workflow.fields)) return null;
  const approvals = workflow.nodes.filter(node => node.type === "approval");
  if (!approvals.length) return null;
  const usedAsDecision = new Set(approvals.map(node => node.outputField));
  for (let index = 1; ; index++) {
    const name = index === 1 ? "approval_comments" : `approval_comments_${index}`;
    const field = workflow.fields.find(field => field.name === name);
    if (!usedAsDecision.has(name) && (!field || field.type === "object" && field.reducer === "merge")) return name;
  }
}

export function withApprovalComments(workflow) {
  const name = workflow && approvalCommentsName(workflow);
  if (!name || workflow.fields.some(field => field.name === name)) return workflow;
  const field = { name, type: "object", reducer: "merge", default: {}, description: "审核意见（按节点记录）", system: "approval-comments" };
  return { ...workflow, fields: [...workflow.fields, field] };
}

export function createWorkflow(agentId = "", preset = "single") {
  const id = crypto.randomUUID();
  const fields = [
    { name: "input", type: "string", default: "", reducer: "replace", description: "用户交给流程的任务内容" },
    { name: "output", type: "string", default: "", reducer: "replace", description: "流程最终结果" },
    structuredClone(messagesField),
  ];
  const nodes = [{ id: "process", name: "处理请求", type: "agent", agentId, prompt: "请完成以下任务，并直接给出结果：\n{{input}}", inputFields: ["input"], outputField: "output", x: 300, y: 90 }];
  const edges = [{ id: "start-process", source: "__start__", target: "process" }, { id: "process-end", source: "process", target: "__end__" }];
  if (preset === "review") {
    fields.push({ name: "review", type: "string", default: "", reducer: "replace", description: "检查结果与改进意见" });
    nodes.push({ id: "review", name: "检查结果", type: "agent", agentId, prompt: "检查任务是否完成，指出问题并给出最终建议。\n原始任务：{{input}}\n处理结果：{{output}}", inputFields: ["input", "output"], outputField: "review", x: 560, y: 90 });
    edges[1].target = "review"; edges.push({ id: "review-end", source: "review", target: "__end__" });
  }
  if (preset === "approval") {
    fields.push({ name: "approved", type: "boolean", default: false, reducer: "replace", description: "用户是否同意继续" });
    nodes.push({ id: "approve", name: "请用户确认", type: "approval", question: "处理结果已生成，是否同意？", options: ["同意", "取消"], outputField: "approved", x: 560, y: 90 });
    edges[1].target = "approve"; edges.push({ id: "approve-end", source: "approve", target: "__end__" });
  }
  if (preset === "code") {
    nodes[0] = { id: "process", name: "处理数据", type: "python", code: 'return {"output": state["input"].strip()}', x: 300, y: 90 };
  }
  return withApprovalComments({ id, name: "未命名工作流", description: "", cwd: "", fields, nodes, edges, recursionLimit: 50, createdAt: new Date().toISOString() });
}

export function validateWorkflow(workflow, agents = [], ancestors = []) {
  const errors = [];
  if (!workflow || typeof workflow !== "object") return ["工作流格式无效"];
  if (!workflow.name?.trim()) errors.push("请填写工作流名称");
  if (!Array.isArray(workflow.fields) || !Array.isArray(workflow.nodes) || !Array.isArray(workflow.edges)) return [...errors, "State、节点和连线必须是列表"];
  if (ancestors.includes(workflow.id)) return ["工作流不能循环调用模块"];
  const commentsName = approvalCommentsName(workflow);
  const hasSystemField = workflow.fields.some(field => field.name === commentsName && field.system === "approval-comments");
  if (workflow.nodes.length > 100 || workflow.edges.length > 300 || workflow.fields.length > 100 + Number(hasSystemField)) errors.push("工作流过大：最多 100 个节点、300 条连线、100 个字段");
  if (!Number.isInteger(workflow.recursionLimit) || workflow.recursionLimit < 1 || workflow.recursionLimit > 500) errors.push("最大执行步数应为 1–500");
  const fields = new Map();
  for (const field of workflow.fields) {
    if (!validFieldName(field.name || "")) errors.push(`State 字段名无效：${field.name || "空"}`);
    if (fields.has(field.name)) errors.push(`State 字段重复：${field.name}`);
    fields.set(field.name, field);
    if (field.defaultError) errors.push(`字段 ${field.name}：${field.defaultError}`);
    if (!FIELD_TYPES[field.type]) errors.push(`字段 ${field.name} 的类型无效`);
    const matches = field.type === "string" ? typeof field.default === "string" : field.type === "number" ? typeof field.default === "number" && Number.isFinite(field.default) : field.type === "boolean" ? typeof field.default === "boolean" : field.type === "list" ? Array.isArray(field.default) : field.type === "object" ? field.default !== null && typeof field.default === "object" && !Array.isArray(field.default) : false;
    if (!matches) errors.push(`字段 ${field.name} 的默认值与类型不一致`);
    if (!["replace", "append", "merge"].includes(field.reducer) || field.reducer === "append" && field.type !== "list" || field.reducer === "merge" && field.type !== "object") errors.push(`字段 ${field.name} 的更新方式与类型不一致`);
  }
  if (!workflow.nodes.length) errors.push("请至少添加一个节点");
  if (workflow.modulePorts !== undefined) {
    const available = new Set(moduleFields(workflow).map(field => field.name));
    for (const direction of ["inputs", "outputs"]) {
      const ports = workflow.modulePorts?.[direction];
      if (!Array.isArray(ports) || new Set(ports).size !== ports.length || ports.some(name => !available.has(name)))
        errors.push("模块的输入输出必须使用有效的 State 字段");
    }
  }
  const nodes = new Map();
  for (const node of workflow.nodes) {
    if (!identifier.test(node.id || "") || node.id.startsWith("__")) errors.push(`节点 ID 无效：${node.id}`);
    if (nodes.has(node.id)) errors.push(`节点 ID 重复：${node.id}`);
    nodes.set(node.id, node);
    if (!NODE_TYPES[node.type]) errors.push(`未知节点类型：${node.type}`);
    if ([node.code, node.agentProcedure].some(code => typeof code === "string" && /autoloop-path:[a-f0-9]{16}\b/.test(code)))
      errors.push(`节点「${node.name}」有未配置的本机依赖，请在工作流的导入记录中配置`);
    if (node.type === "module") {
      const label = `模块「${node.name}」`;
      const child = Object.hasOwn(workflow.modules || {}, node.id) ? workflow.modules[node.id] : null;
      if (!child || child.id !== node.moduleId || child.publishedAt !== node.moduleVersion) {
        errors.push(`${label}请选择已发布的工作流版本`);
        continue;
      }
      if (!child.modulePorts) {
        errors.push(`${label}的源工作流未开放模块调用`);
        continue;
      }
      const childErrors = validateWorkflow(child, agents, [...ancestors, workflow.id]);
      if (childErrors.length) { errors.push(...childErrors.map(error => `${label}：${error}`)); continue; }
      if (usesWorkflowSharedContext(child) && (fields.get("messages")?.type !== "list" || fields.get("messages").reducer !== "append"))
        errors.push(`${label}读取共享上下文需要主流程的 messages 追加列表`);
      const targetFields = new Map(moduleFields(child).map(field => [field.name, field]));
      for (const direction of ["inputs", "outputs"]) {
        const mapping = node[direction] || {};
        const ports = child.modulePorts[direction];
        const kind = direction === "inputs" ? "输入" : "输出";
        if (typeof mapping !== "object" || Array.isArray(mapping)) {
          errors.push(`${label}的${kind}映射无效`);
          continue;
        }
        for (const port of Object.keys(mapping).filter(port => !ports.includes(port))) {
          errors.push(`${label}的${kind}字段 ${port} 已移除，请删除该映射`);
        }
        const mapped = [];
        for (const port of ports) {
          const parent = fields.get(Object.hasOwn(mapping, port) ? mapping[port] : undefined);
          if (!parent || parent.name === "messages" || parent.system || parent.type !== targetFields.get(port)?.type)
            errors.push(`${label}的${kind}字段 ${port} 需要映射到同类型的 State 字段`);
          else mapped.push(parent.name);
        }
        if (direction === "outputs" && new Set(mapped).size !== mapped.length) errors.push(`${label}的多个输出不能写入同一个字段`);
      }
    }
    if (node.type === "agent") {
      if (node.agentProcedure !== undefined && (typeof node.agentProcedure !== "string" || !node.agentProcedure.trim()))
        errors.push(`节点「${node.name}」的 Agent 执行代码无效`);
      if (node.tools !== undefined && !validToolList(node.tools)) errors.push(`节点「${node.name}」的工具配置无效`);
      if (node.workspaceAccess !== undefined && node.workspaceAccess !== "read" && !workspaceAccess(node.workspaceAccess))
        errors.push(`节点「${node.name}」的工作区权限无效`);
      if (node.readSharedContext !== undefined && typeof node.readSharedContext !== "boolean") errors.push(`节点「${node.name}」的共享上下文设置无效`);
      const messages = fields.get("messages");
      if (node.readSharedContext === true && (messages?.type !== "list" || messages.reducer !== "append"))
        errors.push(`节点「${node.name}」读取共享上下文需要列表字段 messages，更新方式为追加`);
      if (!agents.some(agent => agent.id === node.agentId && isConnectedAgent(agent))) errors.push(`节点「${node.name}」请选择已接入的外部 Agent`);
      if (!node.prompt?.trim()) errors.push(`节点「${node.name}」需要提示词`);
      if (node.contextKey !== undefined && (typeof node.contextKey !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(node.contextKey))) errors.push(`节点「${node.name}」的会话配置无效`);
      for (const name of node.inputFields ?? []) if (!fields.has(name)) errors.push(`节点「${node.name}」读取了不存在的字段 ${name}`);
      for (const match of (node.prompt ?? "").matchAll(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g)) if (!fields.has(match[1])) errors.push(`节点「${node.name}」提示词引用了不存在的字段 ${match[1]}`);
    }
    if (["agent", "approval"].includes(node.type) && !fields.has(node.outputField)) errors.push(`节点「${node.name}」请选择结果写入字段`);
    if (node.type === "python" && !node.code?.trim()) errors.push(`节点「${node.name}」需要 Python 代码`);
    if (node.type === "set") {
      if (node.updateError) errors.push(`节点「${node.name}」更新内容不是合法 JSON`);
      if (!node.updates || typeof node.updates !== "object" || Array.isArray(node.updates)) errors.push(`节点「${node.name}」更新内容必须是 JSON 对象`);
      else for (const name of Object.keys(node.updates)) if (!fields.has(name)) errors.push(`节点「${node.name}」写入了不存在的字段 ${name}`);
    }
    if (node.type === "approval" && (!node.question?.trim() || node.question.length > 200 || !Array.isArray(node.options) || node.options.length < 2 || node.options.length > 5 || node.options.some(option => typeof option !== "string" || !option.trim() || option.length > 200))) errors.push(`节点「${node.name}」需要问题和 2–5 个选项，每项最多 200 字`);
  }
  const outgoing = new Map();
  const incoming = new Map();
  for (const edge of workflow.edges) {
    if (edge.source !== "__start__" && !nodes.has(edge.source) || edge.target !== "__end__" && !nodes.has(edge.target)) errors.push("存在指向已删除节点的连线");
    if (edge.target === "__start__" || edge.source === "__end__") errors.push("开始节点不能作为终点，结束节点不能作为起点");
    if (edge.condition && (!fields.has(edge.condition.field) || !OPERATORS[edge.condition.op])) errors.push("条件连线需要有效的 State 字段和比较方式");
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, []);
    outgoing.get(edge.source).push(edge);
    if (!incoming.has(edge.target)) incoming.set(edge.target, []);
    incoming.get(edge.target).push(edge.source);
  }
  for (const [source, edges] of outgoing) {
    if (edges.some(edge => edge.condition) && edges.filter(edge => !edge.condition).length !== 1) errors.push(`分支「${nodes.get(source)?.name ?? source}」需要恰好一条“否则”连线`);
  }
  const visit = (start, links, next) => { const seen = new Set([start]); const queue = [start]; for (const id of queue) for (const edge of links.get(id) ?? []) { const target = next(edge); if (!seen.has(target)) { seen.add(target); queue.push(target); } } return seen; };
  const reached = visit("__start__", outgoing, edge => edge.target);
  const ended = visit("__end__", incoming, id => id);
  for (const node of workflow.nodes) {
    if (!reached.has(node.id)) errors.push(`节点「${node.name}」未连接到开始节点`);
    if (!ended.has(node.id)) errors.push(`节点「${node.name}」没有通往结束节点的路径`);
  }
  if (!reached.has("__end__")) errors.push("请连接开始与结束，形成完整流程");
  return [...new Set(errors)];
}

const literal = value => `json.loads(${JSON.stringify(JSON.stringify(value))})`;
export function nodeCode(node, stateType = "WorkflowState", moduleIndex) {
  let body;
  if (node.type === "agent") body = node.agentProcedure?.trim() || `return context.agent(${JSON.stringify(node.agentId ?? "")}, ${JSON.stringify(node.prompt ?? "")}, ${JSON.stringify(node.outputField ?? "output")}, state, ${literal(node.inputFields ?? [])}, context_key=${JSON.stringify(node.contextKey ?? "")})`;
  else if (node.type === "approval") body = `return context.approval(${JSON.stringify(node.id)}, ${JSON.stringify(node.question ?? "")}, ${literal(node.options ?? [])}, ${JSON.stringify(node.outputField ?? "approved")}, state)`;
  else if (node.type === "set") body = `return ${literal(node.updates ?? {})}`;
  else if (node.type === "condition") body = "return {}  # 根据条件连线选择下一步";
  else if (node.type === "module") body = moduleIndex === undefined ? 'raise ValueError("请选择模块并保存输入输出映射")' :
    `return context.invoke_module(${JSON.stringify(node.id)}, state, module_graph_${moduleIndex}, module_context_${moduleIndex})`;
  else body = node.code?.trim() || "return {}";
  return `def step_${node.id}(state: ${stateType}):\n${body.split("\n").map(line => `    ${line}`).join("\n")}`;
}

export function generateWorkflowCode(workflow) {
  let next = 0;
  const lines = ["from typing import Any, Annotated, TypedDict", "import json", "import operator", "from langgraph.graph import StateGraph, START, END", "from workflow_runtime import merge_dict", ""];
  function build(graph, name, stateType) {
    const childGraphs = new Map();
    for (const node of graph.nodes) {
      const child = node.type === "module" && Object.hasOwn(graph.modules || {}, node.id) && graph.modules[node.id];
      if (!child) continue;
      const index = next++;
      childGraphs.set(node.id, { index, child });
      build(child, `build_module_${index}`, `ModuleState_${index}`);
    }
    lines.push(...graphCode(graph, name, stateType, childGraphs));
  }
  build(workflow, "build_graph", "WorkflowState");
  return lines.join("\n");
}

function graphCode(workflow, name, stateType, childGraphs) {
  const pyTypes = { string: "str", number: "float", boolean: "bool", list: "list[Any]", object: "dict[str, Any]" };
  const state = workflow.fields.map(field => {
    let type = pyTypes[field.type] || "Any";
    if (field.reducer === "append") type = `Annotated[${type}, operator.add]`;
    if (field.reducer === "merge") type = `Annotated[${type}, merge_dict]`;
    return `    ${field.name}: ${type}${field.description ? `  # ${String(field.description).replace(/[\r\n]/g, " ")}` : ""}`;
  }).join("\n") || "    pass";
  const lines = [`class ${stateType}(TypedDict, total=False):`, state, "", `def ${name}(context, checkpointer):`];
  for (const [id, { index, child }] of childGraphs) {
    const comments = approvalCommentsName(child);
    lines.push(`    module_context_${index} = context.module_context(${JSON.stringify(id)}, ${comments ? JSON.stringify(comments) : "None"})`);
    lines.push(`    module_graph_${index} = build_module_${index}(module_context_${index}, None)`);
  }
  for (const node of workflow.nodes) lines.push(...nodeCode(node, stateType, childGraphs.get(node.id)?.index).split("\n").map(line => `    ${line}`), "");
  lines.push(`    graph = StateGraph(${stateType})`);
  for (const node of workflow.nodes) lines.push(`    graph.add_node(${JSON.stringify(node.id)}, context.checked(step_${node.id}, ${JSON.stringify(node.id)}))`);
  const sources = [...new Set(workflow.edges.map(edge => edge.source))];
  for (const source of sources) {
    const edges = workflow.edges.filter(edge => edge.source === source);
    const sourceCode = source === "__start__" ? "START" : JSON.stringify(source);
    if (edges.some(edge => edge.condition)) {
      const targets = [...new Set(edges.map(edge => edge.target))];
      const mapping = `{${targets.map(target => `${JSON.stringify(target)}: ${target === "__end__" ? "END" : JSON.stringify(target)}`).join(", ")}}`;
      lines.push(`    graph.add_conditional_edges(${sourceCode}, lambda state: context.route(${JSON.stringify(source)}, state), ${mapping})`);
    } else for (const edge of edges) lines.push(`    graph.add_edge(${sourceCode}, ${edge.target === "__end__" ? "END" : JSON.stringify(edge.target)})`);
  }
  lines.push("    return graph.compile(checkpointer=checkpointer)", "");
  return lines;
}

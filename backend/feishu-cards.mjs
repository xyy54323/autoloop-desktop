import { approvalCommentLimit } from "../shared/approval-card.mjs";

const plain = content => ({ tag: "plain_text", content });
const paragraph = content => ({ tag: "div", text: plain(content) });
const formatted = content => ({ tag: "markdown", content: content.replace(/</g, "&lt;") });
const callback = (title, value) => ({
  tag: "button", type: "default", text: plain(title), behaviors: [{ type: "callback", value }],
});
const card = (title, color, elements) => ({
  schema: "2.0",
  config: { enable_forward: false },
  header: { title: plain(title), template: color },
  body: { elements },
});

export function taskCard(workspaces, issuedAt = Date.now()) {
  const workspace = workspaces.length === 1 ? workspaces[0] : null;
  const choice = workspace
    ? paragraph(`工作区 · ${workspace.name}`)
    : {
      tag: "select_static", name: "workspace", required: true, width: "fill",
      placeholder: plain("选择工作区"),
      options: workspaces.map(item => ({ value: item.id, text: plain(item.name) })),
      behaviors: [{ type: "callback", value: { action: "select_workspace", issuedAt } }],
    };
  const submission = { action: "submit_task", issuedAt, ...(workspace && { workspaceId: workspace.id }) };
  return card("发布任务", "blue", [{
    tag: "form", name: "task_form", elements: [
      choice,
      { tag: "input", name: "task", input_type: "multiline_text", required: true,
        max_length: 1500, width: "fill", placeholder: plain("写下任务和希望得到的结果") },
      { tag: "button", name: "submit_task", form_action_type: "submit", type: "primary",
        text: plain("提交任务"), behaviors: [{ type: "callback", value: submission }] },
    ],
  }]);
}

export function resultCard({ workspace, summary, success, workflows = [], runs = [] }) {
  const fields = [`工作区 · ${workspace}`];
  if (workflows.length) fields.push(`工作流 · ${workflows.join("、")}`);
  if (runs.length) fields.push(`运行编号 · ${runs.map(id => `#${id}`).join("、")}`);
  return card(success ? "任务完成" : "任务结果", success ? "green" : "orange", [
    paragraph(fields.join("\n")),
    { tag: "hr" },
    formatted(summary),
  ]);
}

export function approvalCard({ id, workflow, title, text, options, resolution }) {
  return card(resolution ? "审核已处理" : "工作流待审核", resolution ? "grey" : "orange", [
    paragraph(`工作流 · ${workflow}\n${title}`),
    ...(resolution ? [paragraph(resolution)] : [
      paragraph(text),
      {
        tag: "form", name: "approval_form", elements: [
          { tag: "input", name: "comment", input_type: "multiline_text", required: false,
            max_length: approvalCommentLimit, width: "fill", placeholder: plain("审核意见（选填）") },
          ...options.map((option, choice) => ({
            tag: "button", name: `approval_choice_${choice}`, form_action_type: "submit",
            type: "default", width: "fill", text: plain(option),
            behaviors: [{ type: "callback", value: { action: "answer_workflow_approval", approvalId: id, choice } }],
          })),
        ],
      },
    ]),
  ]);
}

function statusElements({ task, workspace, workflow, currentNode, status, summary, graphKey, graphNote, imageKeys = [] }) {
  const details = [task, `工作区 · ${workspace}`, `工作流 · ${workflow}`];
  if (currentNode) details.push(`${status === "待确认" ? "待审核节点" : "当前节点"} · ${currentNode}`);
  return [
    paragraph(details.join("\n")),
    ...(graphKey ? [{ tag: "img", img_key: graphKey, alt: plain("工作流进度图"), preview: true }] : []),
    ...(graphNote ? [paragraph(graphNote)] : []),
    ...(summary ? [{ tag: "hr" }, formatted(summary)] : []),
    ...imageKeys.map((img_key, index) => ({ tag: "img", img_key, alt: plain(`结果图片 ${index + 1}`) })),
  ];
}

export function statusCard(fields) {
  const { status } = fields;
  const colors = { "已完成": "green", "失败": "red", "已停止": "grey", "待确认": "orange" };
  return {
    config: { update_multi: true, enable_forward: false },
    header: { title: plain(status), template: colors[status] || "blue" },
    elements: statusElements(fields),
  };
}

export function taskProgressCard(tasks, selected, page = 0) {
  if (selected) {
    return card(`任务进度 · ${selected.status}`, "blue", [
      ...statusElements(selected),
      ...(selected.done ? [] : [callback("刷新进度", { action: "view_task_progress", id: selected.id, page })]),
      callback("返回任务列表", { action: "view_task_progress", page }),
    ]);
  }
  const pageSize = 8;
  const lastPage = Math.max(0, Math.ceil(tasks.length / pageSize) - 1);
  const index = Math.max(0, Math.min(page, lastPage));
  const elements = tasks.slice(index * pageSize, (index + 1) * pageSize).flatMap(task => [
    paragraph([`${task.status} · ${task.task}`, task.currentNode || task.workflow].join("\n")),
    callback("查看流程", { action: "view_task_progress", id: task.id, page: index }),
  ]);
  if (!elements.length) elements.push(paragraph("当前私聊暂无派发任务。"));
  if (index > 0) elements.push(callback("上一页", { action: "view_task_progress", page: index - 1 }));
  if (index < lastPage) elements.push(callback("下一页", { action: "view_task_progress", page: index + 1 }));
  if (tasks.some(task => !task.done)) elements.push(callback("刷新列表", { action: "view_task_progress", page: index }));
  return card("任务进度", "blue", elements);
}

const plain = content => ({ tag: "plain_text", content });
const paragraph = content => ({ tag: "div", text: plain(content) });
const card = (title, color, elements) => ({
  schema: "2.0",
  config: { enable_forward: false },
  header: { title: plain(title), template: color },
  body: { elements },
});

export function taskCard(workspaces, issuedAt = Date.now()) {
  return card("发布任务", "blue", [{
    tag: "form", name: "task_form", elements: [
      { tag: "select_static", name: "workspace", required: true, width: "fill",
        placeholder: plain("选择工作区"), options: workspaces.map(item => ({ value: item.id, text: plain(item.name) })) },
      { tag: "input", name: "task", input_type: "multiline_text", required: true,
        max_length: 1500, width: "fill", placeholder: plain("写下任务和希望得到的结果") },
      { tag: "button", name: "submit_task", form_action_type: "submit", type: "primary",
        text: plain("提交任务"), behaviors: [{ type: "callback", value: { action: "submit_task", issuedAt } }] },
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
    paragraph(summary),
  ]);
}

import { approvalCommentLimit } from "../shared/approval-card.mjs";
import { marked } from "marked";
import { taskNumber } from "../shared/task-identity.mjs";
import { workspaceAccessLabels } from "../shared/workspace-access.mjs";
import { fencedCodeRanges, transformMarkdownProse } from "./feishu-markdown.mjs";

const plain = content => ({ tag: "plain_text", content });
const paragraph = content => ({ tag: "div", text: plain(content) });
const formatted = content => ({ tag: "markdown", content: transformMarkdownProse(content, text => text.replace(/</g, "&lt;")) });
const graphImage = img_key => ({ tag: "img", img_key, alt: plain("工作流进度图"), preview: true });
const accessOptions = Object.entries(workspaceAccessLabels).map(([value, label]) => ({ value, text: plain(label) }));
export const cardInputLimit = 1000;
const card = (title, color, elements) => ({
  schema: "2.0",
  config: { enable_forward: false },
  header: { title: plain(title), template: color },
  body: { elements },
});
const resultContinuesLabel = "结果 · 第 1 部分。其余内容见此卡片的回复。";
const fitsMessageCard = card => Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) })) <= 28_000;

export function paginateResult(summary, renderFirst, taskId, titlePrefix = "任务结果", renderContinuation) {
  const whole = renderFirst(summary, false);
  if (fitsMessageCard(whole)) return { first: whole, preview: summary, following: [] };

  const fences = fencedCodeRanges(summary);
  const bodyFence = position => fences.find(fence => position >= fence.bodyStart && position <= fence.bodyEnd);
  const markerStart = position => {
    const fence = fences.find(fence => position > fence.start && position < fence.end);
    if (fence && position < fence.bodyStart) return fence.start;
    if (fence && position > fence.bodyEnd) return fence.bodyEnd;
    return position;
  };
  let offset = 0;
  const pageText = end => {
    let text = (bodyFence(offset)?.opener || "") + summary.slice(offset, end);
    const closing = end < summary.length && bodyFence(end);
    if (closing) text += (text.endsWith("\n") ? "" : "\n") + closing.marker;
    return text;
  };
  const take = render => {
    let lower = offset, upper = Math.min(summary.length, offset + 28_000);
    while (lower < upper) {
      const end = Math.ceil((lower + upper) / 2);
      if (fitsMessageCard(render(pageText(end)))) lower = end;
      else upper = end - 1;
    }
    if (lower === offset) throw new Error("飞书结果卡片的标题或附加内容过长");
    let end = lower;
    if (end < summary.length) {
      const text = summary.slice(offset, end);
      const paragraph = text.lastIndexOf("\n\n") + 2;
      const line = text.lastIndexOf("\n") + 1;
      const boundary = paragraph > text.length / 2 ? paragraph : line;
      const fence = bodyFence(end);
      if (fence && fence.start > offset + text.length / 2) end = fence.start;
      else if (boundary > text.length / 2) end = offset + boundary;
      const marker = markerStart(end);
      if (marker > offset) end = marker;
      if (/^[\uDC00-\uDFFF]$/u.test(summary[end])) end--;
    }
    if (end <= offset) throw new Error("飞书结果卡片的可用空间不足");
    let text = pageText(end);
    // Closing a split fence adds a small suffix that a paragraph boundary can introduce.
    if (!fitsMessageCard(render(text))) {
      end = markerStart(lower);
      if (/^[\uDC00-\uDFFF]$/u.test(summary[end])) end--;
      if (end <= offset) throw new Error("飞书结果卡片的可用空间不足");
      text = pageText(end);
      if (!fitsMessageCard(render(text))) throw new Error("飞书结果卡片的可用空间不足");
    }
    offset = end;
    return text;
  };

  const preview = take(text => renderFirst(text, true));
  const following = [];
  while (offset < summary.length) {
    const title = `${titlePrefix} · 第 ${following.length + 2} 部分`;
    const render = renderContinuation || (text => card(title, "green", [
      ...(taskId ? [paragraph(`任务编号 · #${taskId}`)] : []),
      formatted(text),
    ]));
    following.push(render(take(render)));
  }
  return { first: renderFirst(preview, true), preview, following };
}

export const markdownResultNotice = "完整结果见此卡片下方的富文本回复。";

export function markdownResultPosts(summary = "", taskId) {
  const tokens = marked.lexer(summary, { gfm: true });
  if (!tokens.some(token => ["heading", "table", "blockquote"].includes(token.type))) return [];
  const posts = [];
  const title = taskId ? `任务 #${taskId} · 完整结果` : "完整结果";
  const message = text => ({ zh_cn: { title, content: [[{ tag: "md",
    text: transformMarkdownProse(text, prose => prose.replace(/<(?!https?:\/\/[^>\s]+>)/gi, "&lt;")) }]] } });
  let page = "";
  const flush = () => {
    if (page.trim()) posts.push({ post: message(page.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd()) });
    page = "";
  };
  const append = text => {
    if (fitsMessageCard(message(page + text))) {
      page += text;
      return;
    }
    flush();
    if (fitsMessageCard(message(text))) page = text;
    else {
      const { first, following } = paginateResult(text, message, taskId, title, message);
      posts.push(...[first, ...following].map(post => ({ post })));
    }
  };
  for (const token of tokens) {
    if (token.type !== "table" || fitsMessageCard(message(page + token.raw))) {
      append(token.raw);
      continue;
    }
    if (fitsMessageCard(message(token.raw))) {
      flush();
      append(token.raw);
      continue;
    }
    const [header, delimiter, ...rows] = token.raw.trimEnd().split("\n");
    const columns = `${header}\n${delimiter}\n`;
    let chunk = columns;
    for (const [index, row] of rows.entries()) {
      if (!fitsMessageCard(message(chunk + row))) {
        if (chunk !== columns) append(chunk + "\n");
        flush();
        chunk = columns;
      }
      if (fitsMessageCard(message(columns + row))) chunk += row + "\n";
      else {
        const fields = token.rows[index].map((cell, col) => `**${token.header[col].text}**\n\n${cell.text}\n\n`);
        for (const field of fields) append(field);
        flush();
      }
    }
    if (chunk !== columns) append(chunk + "\n");
  }
  flush();
  return posts;
}

export function taskCard(workspaces, issuedAt = Date.now(), workflows = []) {
  if (!workspaces.length)
    return card("发布任务", "blue", [paragraph("请先发送「设置工作区 名称 本机目录」，或在 Autoloop 的「消息接入 → 飞书」添加工作区。")]);
  const workspace = workspaces.length === 1 ? workspaces[0] : null;
  const allowDefaultWorkspace = workflows.some(workflow => workflow.defaultWorkspaceId);
  const workspaceChoice = workspace
    ? paragraph(`工作区 · ${workspace.name}`)
    : {
      tag: "select_static", name: "workspace", required: true, width: "fill",
      placeholder: plain("选择工作区"),
      options: [
        ...(allowDefaultWorkspace ? [{ value: "workflow_default", text: plain("沿用所选工作流的默认工作区") }] : []),
        ...workspaces.map(item => ({ value: item.id, text: plain(item.name) })),
      ],
      ...(allowDefaultWorkspace && { initial_index: 0 }),
      behaviors: [{ type: "callback", value: { action: "select_workspace", issuedAt } }],
    };
  const submission = {
    action: "submit_task", issuedAt, ...(workspace && { workspaceId: workspace.id }),
    attachmentForm: true,
  };
  return card("发布任务", "blue", [{
    tag: "form", name: "task_form", elements: [
      ...(workflows.length ? [{
        tag: "select_static", name: "workflow", width: "fill", placeholder: plain("选择工作流"), initial_index: 0,
        options: [{ value: "auto", text: plain("自动分配工作流") },
          ...workflows.map(item => ({ value: item.id, text: plain(item.name) }))],
        behaviors: [{ type: "callback", value: { action: "select_workflow", issuedAt } }],
      }] : []),
      workspaceChoice,
      {
        tag: "select_static", name: "workspace_access", width: "fill",
        placeholder: plain("工作区权限"), initial_index: workspace?.workspaceAccess === "full" ? 2 : 1,
        options: accessOptions,
        behaviors: [{ type: "callback", value: { action: "select_workspace_access", issuedAt } }],
      },
      { tag: "input", name: "task", input_type: "multiline_text", required: true,
        max_length: cardInputLimit, width: "fill", placeholder: plain("写下任务和希望得到的结果") },
      { tag: "button", name: "submit_task", form_action_type: "submit", type: "primary",
        text: plain("提交任务"), behaviors: [{ type: "callback", value: submission }] },
    ],
  }]);
}

export function taskPermissionCard({ requestId, task, workspace, workflow }) {
  const summary = Array.from(task).slice(0, 180).join("");
  return card("选择工作区权限", "blue", [
    paragraph(`${summary}\n工作区 · ${workspace}\n工作流 · ${workflow}`),
    ...Object.entries(workspaceAccessLabels).map(([access, label]) => ({
      tag: "button", type: "default", text: plain(label),
      behaviors: [{ type: "callback", value: { action: "confirm_task_permission", requestId, access } }],
    })),
  ]);
}

export function newConversationCard() {
  return card("新会话", "blue", [paragraph("接下来会使用新的对话上下文。")]);
}

function continuationForm(legacy = false) {
  const submit = { action: "continue_task" };
  const selectAccess = { action: "select_continuation_access" };
  return {
    tag: "form", name: "task_followup_form", elements: [
      {
        tag: "input", name: "instruction", input_type: "multiline_text", required: true,
        max_length: cardInputLimit, width: "fill", placeholder: plain("补充要求"),
      },
      {
        tag: "select_static", name: "workspace_access", width: "fill",
        placeholder: plain("工作区权限（沿用上轮）"),
        options: [{ value: "inherit", text: plain("沿用上轮权限") }, ...accessOptions],
        ...(legacy ? { value: selectAccess } : { behaviors: [{ type: "callback", value: selectAccess }] }),
      },
      {
        tag: "button", name: "continue_task", type: "primary", text: plain("继续此任务"),
        ...(legacy ? { action_type: "form_submit", value: submit } :
          { form_action_type: "submit", width: "fill", behaviors: [{ type: "callback", value: submit }] }),
      },
    ],
  };
}

function failureElements(failure, legacy = false) {
  if (!failure) return [];
  const fields = [
    ...(failure.nodes.length ? [`失败节点 · ${failure.nodes.join("、")}`] : []),
    `失败原因 · ${failure.reason}`,
  ];
  const elements = [paragraph(fields.join("\n"))];
  if (failure.retryRunId) {
    const button = { tag: "button", type: "primary", text: plain("重试失败步骤") };
    const value = { action: "retry_workflow", runId: failure.retryRunId };
    elements.push(legacy
      ? { tag: "action", actions: [{ ...button, value }] }
      : { ...button, behaviors: [{ type: "callback", value }] });
  }
  return elements;
}

export function resultCard({ task, taskId, workspace, summary, success, stopped, incomplete, failure, workflows = [], runs = [], imageKeys = [], resultContinues }) {
  const fields = [];
  if (task) fields.push(task);
  if (workspace) fields.push(`工作区 · ${workspace}`);
  if (workflows.length) fields.push(`工作流 · ${workflows.join("、")}`);
  if (taskId) fields.push(`任务编号 · #${taskId}`);
  if (runs.length) fields.push(`运行编号 · ${runs.map(id => `#${id}`).join("、")}`);
  return card(stopped ? "任务已停止" : success ? "任务完成" : incomplete ? "任务未完成" : failure ? "任务失败" : "任务结果",
    stopped ? "grey" : success ? "green" : failure ? "red" : "orange", [
    paragraph(fields.join("\n")),
    { tag: "hr" },
    ...(resultContinues ? [paragraph(resultContinuesLabel)] : []),
    ...(failure ? failureElements(failure) : [formatted(summary)]),
    ...imageKeys.map((img_key, index) => ({ tag: "img", img_key, alt: plain(`结果图片 ${index + 1}`) })),
    ...(success && !stopped && taskNumber(taskId) ? [{ tag: "hr" }, continuationForm()] : []),
  ]);
}

export function approvalCard({ id, workflow, title, text, options, resolution, resultContinues }) {
  return card(resolution ? "审核已处理" : "工作流待审核", resolution ? "grey" : "orange", [
    paragraph(`工作流 · ${workflow}\n${title}`),
    ...(resolution ? [paragraph(resolution)] : [
      ...(resultContinues ? [paragraph("审核正文 · 第 1 部分。其余内容见此卡片的回复。")] : []),
      formatted(text),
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

function statusTaskButtons(status, { rule, paused, stop }) {
  if (status !== "执行中") return [];
  const buttons = [];
  if (rule) {
    const resume = paused === true;
    buttons.push({
      tag: "button", type: resume ? "primary" : "default", text: plain(resume ? "继续任务" : "暂停任务"),
      behaviors: [{ type: "callback", value: { action: resume ? "resume_task" : "pause_task", ruleName: rule } }],
      ...(!resume && {
        confirm: { title: plain("暂停任务？"), text: plain("当前运行会继续，之后的事件和定时任务将暂停派发。") },
      }),
    });
  }
  if (stop) {
    buttons.push({
      tag: "button", type: "danger", text: plain("停止任务"),
      value: { action: "stop_workflow", runId: stop.runId, dispatchId: String(stop.dispatchId), attempt: String(stop.attempt) },
      confirm: { title: plain("停止任务？"), text: plain("这次运行将停止，后续节点不会继续执行。") },
    });
  }
  return buttons.length ? [{ tag: "action", actions: buttons }] : [];
}

function statusElements({ task, taskId, runId, workspace, workflow, currentNode, status, summary, graphKey, graphNote, failure, stop, rule, paused, imageKeys = [], resultContinues, attachment }) {
  const details = [task, workspace && `工作区 · ${workspace}`, workflow && `工作流 · ${workflow}`].filter(Boolean);
  if (taskId) details.push(`任务编号 · #${taskId}`);
  if (runId) details.push(`运行编号 · #${runId}`);
  if (attachment) details.push(attachment);
  if (currentNode && !failure) details.push(`${status === "待确认" ? "待审核节点" : "当前节点"} · ${currentNode}`);
  return [
    paragraph(details.join("\n")),
    ...(graphKey ? [graphImage(graphKey)] : []),
    ...(graphNote ? [paragraph(graphNote)] : []),
    ...statusTaskButtons(status, { rule, paused, stop }),
    ...(failure ? [{ tag: "hr" }, ...failureElements(failure, true)] : summary ? [
      { tag: "hr" }, ...(resultContinues ? [paragraph(resultContinuesLabel)] : []), formatted(summary),
    ] : []),
    ...imageKeys.map((img_key, index) => ({ tag: "img", img_key, alt: plain(`结果图片 ${index + 1}`) })),
    ...(status === "已完成" && taskNumber(taskId) ? [{ tag: "hr" }, continuationForm(true)] : []),
  ];
}

const outcomeColors = { "已完成": "green", "未完成": "orange", "失败": "red", "已停止": "grey" };

export function completionNotice({ workflow, task, status, failure, summary, runId, taskId }) {
  const name = workflow || task || "工作流";
  const number = runId ? `运行 #${runId}` : taskId ? `任务 #${taskId}` : "";
  const line = (failure?.reason || summary || "").trim().split(/\r?\n/)[0];
  const preview = Array.from(line).slice(0, 160).join("");
  return card(`${name} · ${status}`, outcomeColors[status], [
    paragraph([number, preview || "详情见原任务卡片。"].filter(Boolean).join("\n")),
  ]);
}

export function statusCard(fields) {
  const { status, graphKey, taskId, runId, stop, rule, paused, attachment } = fields;
  const config = { update_multi: true, enable_forward: false };
  if (graphKey && ["执行中", "待确认", "已派发"].includes(status)) {
    const label = [taskId && `任务编号 · #${taskId}`, runId && `运行编号 · #${runId}`, attachment].filter(Boolean).join("\n");
    return { config, elements: [...(label ? [paragraph(label)] : []), graphImage(graphKey), ...statusTaskButtons(status, { rule, paused, stop })] };
  }
  const colors = { ...outcomeColors, "待确认": "orange" };
  return {
    config,
    header: { title: plain(status), template: colors[status] || "blue" },
    elements: statusElements(fields),
  };
}

function progressTaskButtons(graph) {
  const buttons = [];
  if (graph.taskName) {
    const resume = graph.paused === true;
    buttons.push({
      tag: "button",
      type: resume ? "primary" : "default",
      text: plain(resume ? "继续任务" : "暂停任务"),
      behaviors: [{
        type: "callback",
        value: { action: resume ? "resume_task" : "pause_task", ruleName: graph.taskName },
      }],
      ...(!resume && {
        confirm: {
          title: plain("暂停任务？"),
          text: plain("当前运行会继续，之后的事件和定时任务将暂停派发。"),
        },
      }),
    });
  }
  if (graph.stop) {
    buttons.push({
      tag: "button",
      type: "danger",
      text: plain("终止本次运行"),
      behaviors: [{
        type: "callback",
        value: {
          action: "stop_workflow",
          runId: graph.stop.runId,
          dispatchId: String(graph.stop.dispatchId),
          attempt: String(graph.stop.attempt),
        },
      }],
      confirm: {
        title: plain("终止本次运行？"),
        text: plain("这次运行将停止，后续节点不会继续执行。"),
      },
    });
  }
  return buttons;
}

export function taskProgressCard(graphs, empty = "当前没有运行中的工作流。") {
  const elements = graphs.flatMap((graph, index) => [
    ...(index ? [{ tag: "hr" }] : []),
    ...(graph.taskTitle || graph.taskName || graph.status ? [paragraph([
      graph.taskTitle || graph.taskName || "工作流任务",
      `${graph.status || "状态待确认"}${graph.paused ? " · 已暂停" : ""}`,
    ].join("\n"))] : []),
    ...(graph.graphKey ? [graphImage(graph.graphKey)] : []),
    ...(graph.graphNote ? [paragraph(graph.graphNote)] : []),
    ...(graph.id ? [paragraph(`运行编号 · #${graph.id}`)] : []),
    ...progressTaskButtons(graph),
  ]);
  return {
    schema: "2.0",
    config: { enable_forward: false },
    header: { title: plain("任务进度"), template: "blue" },
    body: { elements: elements.length ? elements : [paragraph(empty)] },
  };
}

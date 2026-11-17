import { marked } from "marked";
import DOMPurify from "dompurify";

export function createStateView(escape, agentName) {
  const markdown = text => DOMPurify.sanitize(marked.parse(text), {
    FORBID_TAGS: ["img", "iframe", "form", "input", "style"],
    FORBID_ATTR: ["style"], ALLOW_DATA_ATTR: false,
  });
  const labels = new Map([["input", "任务输入"], ["output", "执行结果"], ["messages", "消息记录"]]);
  const label = (key, fields) => labels.get(key) || fields.find(field => field.name === key)?.description || key;
  function valueMarkup(value, path, rich = false, depth = 0) {
    if (value === null) return '<span class="state-empty">空值</span>';
    if (value === undefined || value === "") return '<span class="state-empty">暂无内容</span>';
    if (typeof value === "string") return rich ? `<div class="markdown state-markdown">${markdown(value)}</div>` : `<div class="state-value-text">${escape(value)}</div>`;
    if (typeof value === "boolean") return `<span>${value ? "是" : "否"}</span>`;
    if (typeof value !== "object") return `<span>${escape(value)}</span>`;
    if (depth > 8) return `<pre class="flow-json">${escape(JSON.stringify(value, null, 2))}</pre>`;
    if (Array.isArray(value)) return value.length ? `<ol class="state-list">${value.map((item, index) => `<li>${valueMarkup(item, `${path}.${index}`, rich, depth + 1)}</li>`).join("")}</ol>` : '<span class="state-empty">空列表</span>';
    const entries = Object.entries(value);
    return entries.length ? `<dl class="state-properties">${entries.map(([key, item]) => `<div><dt>${escape(key)}</dt><dd>${valueMarkup(item, `${path}.${key}`, ["output", "content"].includes(key), depth + 1)}</dd></div>`).join("")}</dl>` : '<span class="state-empty">空对象</span>';
  }
  function messagesMarkup(messages, path) {
    const roles = new Map([["user", "用户"], ["assistant", "助手"], ["system", "系统"], ["tool", "工具"]]);
    return `<details data-disclosure="${escape(path)}"><summary>消息记录 · ${messages.length} 条</summary><div class="state-messages">${messages.map((message, index) => {
      const record = message && typeof message === "object" && !Array.isArray(message);
      const author = record ? agentName(message.agent) || roles.get(message.role) || message.role || message.agent : "";
      const content = record ? message.output ?? message.content ?? message : message;
      return `<details data-disclosure="${escape(`${path}.${index}`)}"><summary>${escape(author || `消息 ${index + 1}`)}</summary>${valueMarkup(content, `${path}.${index}.content`, true)}</details>`;
    }).join("") || '<p class="state-empty">暂无消息</p>'}</div></details>`;
  }
  return function renderState(value, { fields = [], title = "运行数据", changed = [], key = "state" } = {}) {
    if (value === undefined) return `<section class="state-view"><h3>${escape(title)}</h3><p class="state-empty">尚无数据</p></section>`;
    const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [["value", value]];
    return `<section class="state-view"><h3>${escape(title)}</h3><div class="state-fields">${entries.map(([name, item]) => {
      const nameLabel = label(name, fields), path = `${key}.${name}`;
      if (name === "messages" && Array.isArray(item)) return `<div class="state-field ${changed.includes(name) ? "state-changed" : ""}" data-state-field="${escape(name)}">${messagesMarkup(item, path)}</div>`;
      return `<article class="state-field ${changed.includes(name) ? "state-changed" : ""}" data-state-field="${escape(name)}"><div class="state-field-label"><strong>${escape(nameLabel)}</strong>${nameLabel !== name ? `<code>${escape(name)}</code>` : ""}${changed.includes(name) ? '<span class="state-change-mark">有更新</span>' : ""}</div>${valueMarkup(item, path, name === "output")}</article>`;
    }).join("") || '<p class="state-empty">暂无字段</p>'}</div><details class="state-raw" data-disclosure="${escape(key)}.raw"><summary>原始 JSON</summary><pre class="flow-json">${escape(JSON.stringify(value, null, 2))}</pre></details></section>`;
  };
}

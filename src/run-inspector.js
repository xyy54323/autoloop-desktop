const OPERATIONS = [
  [/^(read|readfile|read_file)$/i, "READ"],
  [/^(glob|grep|search|websearch|web_search|webfetch|web_fetch)$/i, "SEARCH"],
  [/^(bash|shell|exec|command|execute|run_command)$/i, "EXEC"],
  [/^(edit|write|multiedit|apply_patch|file_change)$/i, "EDIT"],
];

function operationFor(name) {
  return OPERATIONS.find(([pattern]) => pattern.test(String(name || "")))?.[1] || "TOOL";
}

function textValue(value, limit = 100000) {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return Array.from(text).slice(0, limit).join("");
}

function firstLine(value, limit = 180) {
  const line = textValue(value).split(/\r?\n/).find(Boolean) || "";
  return Array.from(line).slice(0, limit).join("");
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(item => {
      if (typeof item === "string") return item;
      if (item?.type === "text") return item.text || "";
      if (item?.type === "image") return "[图片]";
      return textValue(item);
    }).filter(Boolean).join("\n");
  }
  return textValue(content);
}

function toolEntry(key, at, operation, target, extra = {}) {
  return {
    key, kind: "tool", at, marker: "→", operation,
    target: firstLine(target), command: extra.command || "", result: extra.result || "",
    note: extra.note || "", failed: Boolean(extra.failed),
  };
}

function addEntry(entries, byKey, entry) {
  const previous = byKey.get(entry.key);
  if (previous) {
    Object.assign(previous, entry);
    return previous;
  }
  entries.push(entry);
  byKey.set(entry.key, entry);
  return entry;
}

function providerItem(entries, byKey, at, item, completed) {
  if (!item || typeof item !== "object") return;
  const type = item.type || "";
  const key = `item:${item.id || `${type}:${entries.length}`}`;
  if (type === "agent_message") {
    if (!completed || typeof item.text !== "string" || !item.text.trim()) return;
    addEntry(entries, byKey, { key, kind: "message", at, marker: "›", label: "AGENT", text: item.text });
    return;
  }
  if (type === "reasoning") {
    if (!item.text) return;
    addEntry(entries, byKey, toolEntry(key, at, "THINK", firstLine(item.text), {
      result: item.text, note: completed ? "思考" : "生成中",
    }));
    return;
  }
  if (type === "command_execution") {
    addEntry(entries, byKey, toolEntry(key, at, "EXEC", item.command, {
      command: item.command || "",
      result: item.aggregated_output || item.output || "",
      note: item.exit_code !== undefined && item.exit_code !== null ? `exit ${item.exit_code}` : item.status || (completed ? "完成" : "执行中"),
      failed: Boolean(item.exit_code) || item.status === "failed",
    }));
    return;
  }
  if (type === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    addEntry(entries, byKey, toolEntry(key, at, "EDIT",
      changes.map(change => change.path || change.file || "").filter(Boolean).join(" · ") || "文件修改", {
        result: textValue(item.changes || item),
        note: item.status || (completed ? "已写入" : "写入中"),
        failed: item.status === "failed",
      }));
    return;
  }
  if (type === "mcp_tool_call") {
    addEntry(entries, byKey, toolEntry(key, at, "TOOL", `${item.server || "mcp"}.${item.tool || "tool"}`, {
      command: textValue(item.arguments),
      result: textValue(item.result ?? item.error),
      note: item.status || (completed ? "完成" : "调用中"),
      failed: Boolean(item.error) || item.status === "failed",
    }));
    return;
  }
  if (type === "web_search") {
    addEntry(entries, byKey, toolEntry(key, at, "SEARCH", item.query || "网页搜索", {
      command: item.query || "",
      result: textValue(item.result),
      note: item.status || (completed ? "完成" : "搜索中"),
    }));
    return;
  }
  if (type === "todo_list") {
    addEntry(entries, byKey, toolEntry(key, at, "PLAN", "更新任务清单", {
      result: textValue(item.items || item),
      note: completed ? "已更新" : "更新中",
    }));
    return;
  }
  if (type === "error") {
    addEntry(entries, byKey, { key, kind: "error", at, marker: "!", label: "ERROR",
      text: item.message || item.error?.message || textValue(item) });
    return;
  }
  addEntry(entries, byKey, { key, kind: "unknown", at, marker: "·", label: "EVENT",
    text: `${type || "unknown"} ${textValue(item)}`, raw: item });
}

function dshToolTarget(input) {
  if (!input || typeof input !== "object") return "";
  if (typeof input.url === "string") return input.url;
  if (typeof input.query === "string") return input.query;
  if (Array.isArray(input.queries)) return input.queries.join(" · ");
  return firstLine(input);
}

function claudeMessage(entries, byKey, at, message) {
  const content = message?.content;
  for (const item of Array.isArray(content) ? content : []) {
    if (item?.type === "text" && item.text?.trim()) {
      addEntry(entries, byKey, { key: `text:${message.id || entries.length}:${entries.length}`, kind: "message",
        at, marker: "›", label: "AGENT", text: item.text });
    } else if (item?.type === "tool_use") {
      const input = item.input || {};
      const operation = operationFor(item.name);
      const target = input.file_path || input.path || input.command || input.pattern || input.query || input.url || item.name || "工具";
      addEntry(entries, byKey, toolEntry(`tool:${item.id || entries.length}`, at, operation, target, {
        command: textValue(input),
        note: item.name || "调用中",
      }));
    } else if (item?.type === "tool_result") {
      const key = `tool:${item.tool_use_id}`;
      const previous = byKey.get(key);
      if (previous) {
        previous.result = contentText(item.content);
        previous.note = item.is_error ? "失败" : "完成";
        previous.failed = Boolean(item.is_error);
      } else {
        addEntry(entries, byKey, toolEntry(key, at, "RESULT", item.tool_use_id || "工具结果", {
          result: contentText(item.content), note: item.is_error ? "失败" : "完成", failed: Boolean(item.is_error),
        }));
      }
    }
  }
}

export function buildTraceEntries(records = []) {
  const entries = [], byKey = new Map();
  records.forEach((record, index) => {
    const at = record?.at || "";
    const event = record?.event;
    if (record?.type === "status") {
      const status = record.status || "recorded";
      const error = status === "failed";
      const labels = {
        started: "Agent 已启动", cached: "复用已完成缓存", completed: "Agent 调用完成",
        failed: "Agent 调用失败", truncated: "过程记录已截断",
      };
      addEntry(entries, byKey, {
        key: `status:${index}`, kind: error ? "error" : "status",
        at, marker: error ? "!" : "·", label: error ? "ERROR" : "STATUS",
        text: record.message || labels[status] || status,
      });
      return;
    }
    if (!event || typeof event !== "object") return;
    if (event.type === "thread.started") {
      addEntry(entries, byKey, { key: "thread.started", kind: "status", at, marker: "·", label: "SESSION",
        text: `Codex 会话 ${event.thread_id || ""}` });
    } else if (event.type === "turn.started") {
      addEntry(entries, byKey, { key: `turn.started:${index}`, kind: "status", at, marker: "·", label: "STATUS",
        text: "开始处理本轮任务" });
    } else if (event.type === "turn.completed") {
      const usage = event.usage || {};
      const parts = [];
      if (usage.input_tokens !== undefined) parts.push(`输入 ${usage.input_tokens}`);
      if (usage.output_tokens !== undefined) parts.push(`输出 ${usage.output_tokens}`);
      addEntry(entries, byKey, { key: `turn.completed:${index}`, kind: "status", at, marker: "·", label: "STATUS",
        text: `本轮完成${parts.length ? ` · ${parts.join(" / ")}` : ""}` });
    } else if (event.type === "turn.failed") {
      addEntry(entries, byKey, { key: `turn.failed:${index}`, kind: "error", at, marker: "!", label: "ERROR",
        text: event.error?.message || "本轮执行失败" });
    } else if (event.type === "error") {
      addEntry(entries, byKey, { key: `error:${index}`, kind: "error", at, marker: "!", label: "ERROR",
        text: event.message || "Agent 报错" });
    } else if (event.type === "item.started" || event.type === "item.updated" || event.type === "item.completed") {
      providerItem(entries, byKey, at, event.item, event.type === "item.completed");
    } else if (event.type === "system" && event.subtype === "init") {
      addEntry(entries, byKey, { key: "claude.init", kind: "status", at, marker: "·", label: "SESSION",
        text: `Claude 会话 ${event.session_id || ""}` });
    } else if (event.type === "assistant") {
      claudeMessage(entries, byKey, at, event.message);
    } else if (event.type === "user") {
      claudeMessage(entries, byKey, at, event.message);
    } else if (event.type === "result") {
      if (event.is_error || event.subtype !== "success") {
        addEntry(entries, byKey, { key: `result:${index}`, kind: "error", at, marker: "!", label: "ERROR",
          text: event.result || event.error || "Claude 执行失败" });
      } else {
        addEntry(entries, byKey, { key: `result:${index}`, kind: "status", at, marker: "·", label: "STATUS",
          text: `Claude 本轮完成${event.duration_ms ? ` · ${event.duration_ms} ms` : ""}` });
      }
    } else if (event.type === "session" && event.sessionId) {
      addEntry(entries, byKey, { key: "dsh.session", kind: "status", at, marker: "·", label: "SESSION",
        text: `Harness 会话 ${event.sessionId}` });
    } else if (event.type === "thinking") {
      if (!event.text?.trim()) return;
      addEntry(entries, byKey, { key: `dsh.thinking:${index}`, kind: "message", at, marker: "›", label: "THINK",
        text: event.text });
    } else if (event.type === "text") {
      if (!event.text?.trim()) return;
      addEntry(entries, byKey, { key: `dsh.text:${index}`, kind: "message", at, marker: "›", label: "AGENT",
        text: event.text });
    } else if (event.type === "tool_call") {
      const key = `dsh.tool:${event.callId || index}`;
      const tool = event.tool || "工具";
      addEntry(entries, byKey, toolEntry(key, at, operationFor(tool), dshToolTarget(event.input), {
        command: textValue(event.input),
        note: tool,
      }));
    } else if (event.type === "tool_result") {
      const key = `dsh.tool:${event.callId || index}`;
      const failed = event.status === "error" || Boolean(event.error);
      const result = event.result ?? event.error?.message ?? event.error;
      const previous = byKey.get(key);
      if (previous) {
        previous.result = textValue(result);
        previous.note = failed ? "失败" : "完成";
        previous.failed = failed;
      } else {
        addEntry(entries, byKey, toolEntry(key, at, "RESULT", event.callId || "工具结果", {
          result: textValue(result),
          note: failed ? "失败" : "完成",
          failed,
        }));
      }
    } else if (event.type === "status") {
      const phase = event.phase || event.status || "状态更新";
      const usage = event.usage || {};
      const tokens = usage.inputTokens !== undefined || usage.outputTokens !== undefined
        ? ` · 输入 ${usage.inputTokens ?? 0} / 输出 ${usage.outputTokens ?? 0}`
        : "";
      const text = phase === "turn_start" ? "开始处理本轮任务"
        : phase === "step_start" ? `开始第 ${event.step ?? "?"} 步`
        : phase === "step_end" ? `第 ${event.step ?? "?"} 步完成${tokens}`
        : phase === "turn_end" ? "本轮任务结束"
        : phase;
      addEntry(entries, byKey, { key: `dsh.status:${index}`, kind: "status", at, marker: "·", label: "STATUS",
        text });
    } else if (event.type === "final") {
      const kind = event.reason?.kind;
      addEntry(entries, byKey, { key: `final:${index}`, kind: kind === "completed" ? "status" : "error",
        at, marker: kind === "completed" ? "·" : "!", label: kind === "completed" ? "STATUS" : "ERROR",
        text: kind === "completed" ? "Harness 本轮完成" : event.reason?.error?.message || kind || "Harness 未完成" });
    } else if (event.type === "stdout") {
      addEntry(entries, byKey, toolEntry(`stdout:${index}`, at, "OUTPUT", firstLine(event.text), {
        result: event.text || "", note: "stdout",
      }));
    } else if (event.type === "stderr") {
      addEntry(entries, byKey, toolEntry(`stderr:${index}`, at, "STDERR", firstLine(event.text), {
        result: event.text || "", note: "stderr", failed: true,
      }));
    } else {
      addEntry(entries, byKey, { key: `unknown:${index}`, kind: "unknown", at, marker: "·", label: "EVENT",
        text: `${event.type || "unknown"} ${textValue(event)}`, raw: event });
    }
  });
  return entries;
}

export function traceSession(records = []) {
  for (const record of records) {
    const event = record?.event;
    if (!event || typeof event !== "object") continue;
    const session = event.thread_id || event.session_id || event.sessionId;
    if (typeof session === "string" && session) return session;
  }
  return "";
}

export function traceOutcome(group, nodeStatus = "") {
  if (nodeStatus === "paused") return { className: "waiting", label: "PAUSED" };
  if (group?.status === "failed" || nodeStatus === "failed") return { className: "failed", label: "FAILED" };
  if (group?.status === "cached") return { className: "completed", label: "CACHED" };
  if (group?.status === "completed" || nodeStatus === "completed") return { className: "completed", label: "COMPLETED" };
  if (group?.status === "truncated") return { className: "failed", label: "TRUNCATED" };
  if (nodeStatus === "waiting") return { className: "waiting", label: "WAITING" };
  if (nodeStatus === "stopped") return { className: "stopped", label: "STOPPED" };
  return { className: "running", label: "RUNNING" };
}

export function orderedTraceIds(run, traces = {}) {
  const ids = [];
  const add = id => {
    if (typeof id === "string" && id && !id.startsWith("__") && traces[id] && !ids.includes(id)) ids.push(id);
  };
  for (const event of run?.events || []) {
    if (event.type === "node_start") add(event.node);
  }
  for (const id of Object.keys(run?.nodes || {})) add(id);
  for (const id of Object.keys(traces)) add(id);
  return ids;
}

export function traceIdsForNode(id, traceIds = []) {
  const root = String(id || "");
  if (!root) return [];
  const prefix = `${root}/`;
  return traceIds.filter(traceId => traceId === root || traceId.startsWith(prefix));
}

function timeLabel(at) {
  const date = new Date(at);
  if (!at || Number.isNaN(date.getTime())) return "--:--:--";
  return date.toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

function pre(value, className = "") {
  return `<pre class="ri-code ${className}">${value}</pre>`;
}

export function renderTraceEntries(records, escape) {
  const entries = buildTraceEntries(records);
  if (!entries.length) return '<div class="ri-empty">这个运行没有可显示的 Agent 过程记录。</div>';
  return entries.map(entry => {
    const time = `<time class="ri-time" datetime="${escape(entry.at || "")}">${escape(timeLabel(entry.at))}</time>`;
    const marker = `<span class="ri-marker" aria-hidden="true">${escape(entry.marker)}</span>`;
    if (entry.kind === "message" || entry.kind === "status" || entry.kind === "error") {
      const text = String(entry.text || "");
      const long = Array.from(text).length > 2400;
      const body = long
        ? `<details class="ri-long-message" data-disclosure="${escape(entry.key)}"><summary><span class="ri-label">${escape(entry.label)}</span><span>${escape(firstLine(text, 120))}</span></summary>${pre(escape(text))}</details>`
        : `<div class="ri-text"><span class="ri-label">${escape(entry.label)}</span>${escape(text)}</div>`;
      return `<div class="ri-row ${entry.kind}" data-trace-key="${escape(entry.key)}">${time}${marker}<div class="ri-body">${body}</div></div>`;
    }
    if (entry.kind === "tool") {
      const details = [
        entry.command && `<div class="ri-detail-label">命令 / 参数</div>${pre(escape(entry.command), "ri-command")}`,
        entry.result && `<div class="ri-detail-label">结果</div>${pre(escape(entry.result), "ri-result")}`,
      ].filter(Boolean).join("");
      return `<div class="ri-row tool ${entry.failed ? "failed" : ""}" data-trace-key="${escape(entry.key)}">${time}${marker}<div class="ri-body"><details class="ri-tool" data-disclosure="${escape(entry.key)}"><summary><span class="ri-op">${escape(entry.operation)}</span><span class="ri-target">${escape(entry.target || "")}</span>${entry.note ? `<span class="ri-note">${escape(entry.note)}</span>` : ""}</summary>${details || '<div class="ri-empty-detail">尚无更多运行信息</div>'}</details></div></div>`;
    }
    return `<div class="ri-row unknown" data-trace-key="${escape(entry.key)}">${time}${marker}<div class="ri-body"><details class="ri-tool" data-disclosure="${escape(entry.key)}"><summary><span class="ri-op">EVENT</span><span class="ri-target">${escape(firstLine(entry.text, 160))}</span></summary>${pre(escape(textValue(entry.raw || entry.text)))}</details></div></div>`;
  }).join("");
}

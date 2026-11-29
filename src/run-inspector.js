import { workflowNodeAtPath } from "../shared/workflow-modules.mjs";
import { runVisuals } from "../shared/run-visuals.mjs";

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
    note: extra.note || "", failed: Boolean(extra.failed), resultAt: extra.resultAt,
  };
}

function addEntry(entries, byKey, entry) {
  const previous = byKey.get(entry.key);
  if (previous) {
    if (entry.kind === "tool") entry.at = previous.at || entry.at;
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
      resultAt: completed ? at : undefined,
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
        resultAt: completed ? at : undefined,
        note: item.status || (completed ? "已写入" : "写入中"),
        failed: item.status === "failed",
      }));
    return;
  }
  if (type === "mcp_tool_call") {
    addEntry(entries, byKey, toolEntry(key, at, "TOOL", `${item.server || "mcp"}.${item.tool || "tool"}`, {
      command: textValue(item.arguments),
      result: textValue(item.result ?? item.error),
      resultAt: completed ? at : undefined,
      note: item.status || (completed ? "完成" : "调用中"),
      failed: Boolean(item.error) || item.status === "failed",
    }));
    return;
  }
  if (type === "web_search") {
    addEntry(entries, byKey, toolEntry(key, at, "SEARCH", item.query || "网页搜索", {
      command: item.query || "",
      result: textValue(item.result),
      resultAt: completed ? at : undefined,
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
        previous.resultAt = at;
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
      if (status === "started") byKey.clear();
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
        previous.resultAt = at;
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

const clock = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const nodeEventStatus = { node_start: "running", node_end: "completed", node_waiting: "waiting", node_error: "failed" };
const nodeStatusText = { running: "开始节点", completed: "节点完成", waiting: "等待人工确认", failed: "节点失败", stopped: "节点停止", cancelled: "节点停止", paused: "节点暂停" };

function terminalText(value) {
  const text = textValue(value).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trimEnd();
  return text.length > 32000 ? `${text.slice(0, 32000)}\n…（该条输出已截断）` : text;
}

export function buildTerminalEntries(run, scope = "") {
  if (!run) return [];
  const lines = [], phases = new Map();
  const inScope = id => typeof id === "string" && id && (!scope || id === scope || id.startsWith(`${scope}/`));
  function add(node, at, kind, marker, value) {
    const text = terminalText(value);
    if (text) lines.push({ node, at, kind, marker, text });
  }
  function phase(node, at, status, duration, error) {
    const text = nodeStatusText[status];
    if (text) add(node, at, status === "failed" ? "error" : status === "completed" ? "success" : "status",
      status === "failed" ? "!" : status === "completed" ? "✓" : "·",
      [text, Number.isFinite(duration) ? `${duration} ms` : "", error].filter(Boolean).join(" · "));
  }
  for (const event of run.events || []) {
    if (!scope && event.type === "graph_error") add("", event.at, "error", "!", event.error);
    const status = nodeEventStatus[event.type];
    if (!status || !inScope(event.node)) continue;
    phases.set(event.node, { ...event, status });
    phase(event.node, event.at, status, event.durationMs, event.error);
  }
  for (const [id, group] of Object.entries(run.traces || {})) {
    if (!inScope(id)) continue;
    for (const entry of buildTraceEntries(group.records)) {
      if (entry.kind === "tool") {
        if (["OUTPUT", "STDERR", "RESULT", "THINK"].includes(entry.operation)) {
          add(id, entry.at, entry.failed ? "error" : entry.operation === "THINK" ? "status" : "output",
            entry.failed ? "!" : "·", entry.result || entry.target);
          continue;
        }
        const command = entry.command || entry.target;
        const detail = entry.target && command !== entry.target ? `${entry.target}\n${command}` : command;
        add(id, entry.at, "tool", entry.operation === "EXEC" ? "$" : "›", detail);
        if (entry.result || entry.resultAt || entry.note) {
          const output = [entry.result, entry.note].filter(Boolean).join("\n");
          add(id, entry.resultAt || entry.at, entry.failed ? "error" : "output", entry.failed ? "!" : "·", output);
        }
      } else if (entry.kind !== "unknown") {
        add(id, entry.at, entry.kind, entry.marker, entry.text);
      }
    }
  }
  for (const [id, node] of runVisuals(run).nodes) {
    if (!inScope(id)) continue;
    const recorded = phases.get(id);
    const { status, startedAt, durationMs, error } = node;
    const end = Date.parse(startedAt) + (Number.isFinite(durationMs) ? durationMs : 0);
    const at = recorded?.status === status ? recorded?.at : !recorded && Number.isFinite(end) ? new Date(end).toISOString() : undefined;
    if (recorded?.status !== status) phase(id, at, status, durationMs, error);
    if (workflowNodeAtPath(run.workflow, id)?.type === "agent" && !run.traces?.[id]?.records?.length && status !== "running")
      add(id, at, "status", "·", "此节点没有保存 Agent 输出流。");
    if (status === "completed" && node.output !== undefined)
      add(id, at, "result", "·", "查看结果");
  }
  const timestamp = value => {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : Infinity;
  };
  return lines.sort((left, right) => timestamp(left.at) - timestamp(right.at));
}

export function renderTerminal(run, scope, escape) {
  const lines = buildTerminalEntries(run, scope);
  if (!lines.length) {
    const status = run?.display?.status ?? run?.status;
    const waiting = ["running", "routing", "queued"].includes(status);
    return `<p class="ri-terminal-note">${waiting ? "正在等待运行输出。" : "没有保存运行输出。"}</p>`;
  }
  const names = new Map();
  const nodeLabel = id => {
    if (!names.has(id)) {
      const parts = id.split("/");
      names.set(id, parts.map((part, index) => workflowNodeAtPath(run.workflow, parts.slice(0, index + 1).join("/"))?.name || part).join(" / "));
    }
    return names.get(id);
  };
  let first = lines.length, size = 0;
  while (first > Math.max(0, lines.length - 800) && size + lines[first - 1].text.length <= 512000) {
    size += lines[--first].text.length;
  }
  const limited = first ? '<p class="ri-terminal-note">较早的输出已省略。</p>' : "";
  return limited + lines.slice(first).map(({ node, at, kind, marker, text }) => {
    const date = new Date(at);
    const time = at && !Number.isNaN(date.getTime()) ? clock.format(date) : "--:--:--";
    const label = node && node !== scope ? `<span class="ri-terminal-node">[${escape(nodeLabel(node))}]</span> ` : "";
    const content = kind === "result"
      ? `<button type="button" class="ri-result-link" data-run-node-result="${escape(node)}" aria-label="查看结果 · ${escape(nodeLabel(node))}">${escape(text)}</button>`
      : escape(text);
    return `<div class="ri-terminal-line ${kind}"><time>${time}</time><div class="ri-terminal-text">${label}<span class="ri-terminal-marker" aria-hidden="true">${marker}</span> ${content}</div></div>`;
  }).join("");
}

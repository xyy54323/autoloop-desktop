import { autoSaveEnabled, setAutoSave } from "./preferences.js";
import { setPageContent } from "./page.js";
import { isWorkflowEnabled } from "../shared/workflow-status.mjs";
import { historyRun, workflowDisplayStatus } from "../shared/run-visuals.mjs";
import { taskNumber, taskOf } from "../shared/task-identity.mjs";
import { workspaceAccessLabels } from "../shared/workspace-access.mjs";
import { EditorState } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  keymap,
  placeholder,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import {
  defaultHighlightStyle,
  syntaxHighlighting,
} from "@codemirror/language";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { scheduleOf, scheduleCron } from "../shared/schedule.mjs";
import { eventTrigger, sameEventTrigger, taskEventWhen } from "../shared/task-events.mjs";
import { feishuEvent, feishuSource } from "../shared/feishu.mjs";
import { createPlatformUI } from "./platform-ui.js";
import { confirmAction } from "./dialog.js";
import { confirmHistoryCleanup, historyCleanupMessage } from "./history-cleanup.js";
import { openContextMenu, closeContextMenu } from "./context-menu.js";
import { renderRunRow } from "./run-row.js";
import { historyKey, nativeFinished } from "../shared/history.mjs";
import { taskSchedule, taskTarget } from "../shared/task-summary.mjs";
import { createOverview } from "./overview.js";
import { mountConnections } from "./connections.js";
import { fillWorkspaceDirectory, mountWorkspaces } from "./workspaces.js";
import { mountStoragePage } from "./storage-ui.js";
import { mountTools } from "./tools-ui.js";
import { approvalCommentLimit, approvalSession } from "../shared/approval-card.mjs";
import { version } from "../package.json";
import releaseNotes from "./release-notes.json";

const $ = (selector) => document.querySelector(selector);
const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ],
  );
const paths = {
  eye: '<path d="M1.5 9s2.8-4.5 7.5-4.5 7.5 4.5 7.5 4.5-2.8 4.5-7.5 4.5S1.5 9 1.5 9Z"/><circle cx="9" cy="9" r="2"/>',
  eyeOff: '<path d="m2.5 2.5 13 13M6.4 4.9A8.7 8.7 0 0 1 9 4.5c4.7 0 7.5 4.5 7.5 4.5a12 12 0 0 1-2.2 2.5M11.6 13.1a8.7 8.7 0 0 1-2.6.4c-4.7 0-7.5-4.5-7.5-4.5a12 12 0 0 1 2.2-2.5"/>',
  messages: '<path d="M3 3h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H8l-4 3v-3H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM5 7h8M5 10h5"/>',
  settings: '<path d="M3 4h12M3 9h12M3 14h12"/><circle cx="6" cy="4" r="2"/><circle cx="12" cy="9" r="2"/><circle cx="7" cy="14" r="2"/>',
  tool: '<path d="M10.4 5.2l2.4 2.4 3.2-1A5 5 0 0 1 9.7 12L5 16.6a2.2 2.2 0 0 1-3.1-3.1L6.6 9A5 5 0 0 1 12 2z"/>',
  window: '<rect x="2" y="3" width="14" height="12" rx="2"/><path d="M2 6h14"/>',
  workflow: '<rect x="1" y="6" width="5" height="6" rx="1"/><rect x="12" y="1" width="5" height="6" rx="1"/><rect x="12" y="11" width="5" height="6" rx="1"/><path d="M6 9h3V4h3M9 9v5h3"/>',
  router: '<path d="M3 4h12M3 9h12M3 14h12"/><circle cx="6" cy="4" r="2"/><circle cx="12" cy="9" r="2"/><circle cx="7" cy="14" r="2"/>',
  file: '<path d="M10 2H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7z"/><path d="M10 2v5h5M6 10h6M6 13h4"/>',
  inbox: '<path d="M3 3h12l2 8v5H1v-5zM1 11h5l1 2h4l1-2h5"/>',
  clock: '<circle cx="9" cy="9" r="7"/><path d="M9 5v4l3 2"/>',
  agent:
    '<rect x="3" y="5" width="12" height="10" rx="2"/><path d="M9 2v3M6 9h.01M12 9h.01M6 12h6M1 9h2M15 9h2"/>',
  plus: '<path d="M9 3v12M3 9h12"/>',
  search: '<circle cx="7.5" cy="7.5" r="4.5"/><path d="m11 11 4 4"/>',
  folder: '<path d="M2 4h5l2 2h7v9H2z"/>',
  play: '<path d="m6 3 9 6-9 6z"/>',
  pause: '<path d="M6 3v12M12 3v12"/>',
  stop: '<rect x="4" y="4" width="10" height="10" rx="1"/>',
  trash: '<path d="M3 5h12M7 2h4l1 3M5 5l1 11h6l1-11M8 8v5M10 8v5"/>',
  check: '<path d="m3 9 4 4 8-8"/>',
  arrow: '<path d="M14 9H3m5-5-5 5 5 5"/>',
  chevron: '<path d="m7 4 5 5-5 5"/>',
};
const icon = (name) =>
  `<svg viewBox="0 0 18 18" aria-hidden="true">${paths[name] ?? paths.file}</svg>`;
for (const element of document.querySelectorAll("[data-icon]"))
  element.innerHTML = icon(element.dataset.icon);

let db;
let view = "overview";
let taskPanelOpen = false;
let selectedTask = null;
let selectedAgent = undefined;
let selectedRun = null;
let editor = null;
let formRevision = "";
let dirty = false;
let busy = false;
let refreshing = false;
let toastTimer;
let olderRuns = [];
let nextBefore = null;
let hasMore = false;
const draftStorageKey = "autoloop.drafts.v1";
let drafts;
try {
  drafts = JSON.parse(localStorage.getItem(draftStorageKey) || "{}");
} catch {
  drafts = {};
}
if (!drafts || typeof drafts !== "object" || Array.isArray(drafts)) drafts = {};
let taskDraftKey = null;
let agentDraftKey = null;
let formBase = null;
let onlyTaskNameChanged = false;
let autoSaveTimer;
let autoSaving = null;
let saveMessage = "自动保存";
const viewNames = {
  overview: "总览",
  tasks: "任务",
  inbox: "待确认",
  history: "运行记录",
  agents: "智能体",
  workflows: "工作流",
  scheduler: "调度设置",
  settings: "设置",
  storage: "存储",
  about: "关于",
  connections: "消息接入",
  workspaces: "工作区",
  tools: "工具",
};
let refreshConnections, refreshWorkspaces;
viewNames.agents = "Agent";
viewNames.scheduler = "Agent";
const platformUI = createPlatformUI({ call: (...args) => window.desk.call(...args), escape, icon, toast, getView: () => view, navigate: async next => { if (!await leave()) return; view = next; dirty = false; selectedRun = null; $("#search").value = ""; render(); }, nativeRefresh: () => refresh() });
const overviewUI = createOverview({ escape, icon, call: (...args) => window.desk.call(...args), openTask,
  openAgent: async () => { if (!await leave()) return; view = "scheduler"; render(); },
  openWorkflow: async (workflowId, runId) => { if (!await leave()) return; editor?.destroy(); editor = null; view = "workflows"; dirty = false; $("#content").classList.remove("tasks-view", "overview-view"); renderSidebar(); await platformUI.openRun(workflowId, runId); },
  openInbox: async () => { if (!await leave()) return; view = "inbox"; render(); },
  getView: () => view,
});
const active = (run) => ["claimed", "queued", "unknown"].includes(run.state);
const stateLabel = (run) =>
  ({
    claimed: run.stopping ? "正在停止" : "运行中",
    queued: run.attempts ? "等待重试" : "排队中",
    unknown: "状态待核实",
    done: "已完成",
    incomplete: "未完成",
    waiting: "待确认",
    nothing: "无需处理",
    failed: "失败",
    cancelled: "已停止",
  })[run.state] ?? run.state;
const stateClass = (run) => {
  if (run.state === "incomplete" || run.state === "waiting") return run.state;
  if (run.state === "claimed") return "running";
  if (run.state === "queued" || run.state === "unknown") return "waiting";
  if (run.state === "cancelled") return "stopped";
  if (run.state === "failed" || run.error) return "failed";
  return run.state === "done" ? "completed" : "stopped";
};
const date = (value) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        timeZone: db?.timezone ?? "Asia/Shanghai",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : "—";
const number = (value) =>
  new Intl.NumberFormat("zh-CN", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value ?? 0);
const flowForRun = (snapshot, id) => snapshot?.platform?.runs?.find(item =>
  item.originAutoloopRun === id || item.autoloopRun === id);
const allRuns = () =>
  [
    ...new Map(
      [...olderRuns, ...(db?.state?.runs ?? [])].map((run) => [run.id, run]),
    ).values(),
  ].filter(run => !db?.history?.native.includes(historyKey(run)) || !nativeFinished(run)).map(run => {
    return historyRun(run, run.state === "done" && flowForRun(db, run.id));
  }).sort((a, b) => b.id - a.id);
const currentTask = () => db?.tasks.find((task) => task.name === selectedTask);
const taskTitle = name => db?.tasks.find(task => task.name === name)?.displayName || name;
const currentLine = () =>
  db?.state?.lines.find((line) => line.name === selectedTask);

function toast(message, error = false) {
  clearTimeout(toastTimer);
  $("#toast").textContent = message;
  $("#toast").className = `toast${error ? " error" : ""}`;
  $("#toast").hidden = false;
  toastTimer = setTimeout(
    () => {
      $("#toast").hidden = true;
    },
    error ? 6500 : 2600,
  );
}

function setDirty(value = true, nameEdit = false) {
  onlyTaskNameChanged = nameEdit && (!dirty || onlyTaskNameChanged);
  dirty = value;
  $("#dirty-indicator").hidden = !value;
  if (value) {
    persistDraft();
    clearTimeout(autoSaveTimer);
    if (autoSaveEnabled()) autoSaveTimer = setTimeout(() => {
      autosaveForm();
    }, 800);
  } else showSaveState("已自动保存");
}

async function leave() {
  if (platformUI.known(view)) {
    try { await platformUI.flush({ allowDraft: true }); return true; }
    catch (error) { toast(error.message, true); return false; }
  }
  if (dirty && !persistDraft()) return false;
  await autosaveForm();
  return true;
}

function showSaveState(message, error = false) {
  saveMessage = message;
  const status = $("#save-state");
  if (status) {
    status.hidden = !error;
    status.textContent = message;
    status.title = message;
    status.classList.toggle("error", error);
  }
  if (view === "tasks" && editor)
    $("#status-left").textContent =
      `${editor.state.doc.length.toLocaleString("zh-CN")} 字`;
  else if (view === "agents" && selectedAgent !== undefined)
    $("#status-left").textContent = error ? message : "";
  $("#status-left").title = error ? message : "";
}

function storeDrafts() {
  localStorage.setItem(draftStorageKey, JSON.stringify(drafts));
}

function currentDraftKey() {
  return view === "tasks"
    ? taskDraftKey
    : view === "agents"
      ? agentDraftKey
      : null;
}

function findDraft(kind, target, preferred) {
  const matches = (entry) =>
    entry?.kind === kind &&
    (kind === "task"
      ? (entry.input.originalName ?? null)
      : (entry.input.id ?? null)) === target;
  if (preferred && matches(drafts[preferred]))
    return [preferred, drafts[preferred]];
  if (target !== null)
    return (
      Object.entries(drafts).find(([, entry]) => matches(entry)) ?? [null, null]
    );
  return [null, null];
}

function captureTaskInput() {
  return {
    revision: formRevision,
    originalName: currentTask()?.name,
    name: $("#task-name").value,
    agent: $("#task-agent")?.value || currentTask()?.to || db.agents[0]?.id,
    workflowId: $("#task-workflow")?.value || undefined,
    cwd: $("#task-cwd").value,
    referenceConversation: $("#task-workflow")?.value ? $("#task-reference-conversation").value : "",
    workspaceAccess: $("#task-workflow")?.value ? $("#task-workspace-access").value || undefined : undefined,
    prompt: editor.state.doc.toString(),
    schedule: $("#task-custom-cron").checked
      ? "cron"
      : $("#task-schedule").value,
    eventSource: $("#task-event-source").value,
    eventTypes: $("#task-event-types").value,
    time: $("#task-time").value,
    weekday: $("#task-weekday").value,
    monthday: $("#task-monthday").value,
    minute: $("#task-minute").value,
    cron: $("#task-cron").value,
    resume: !$("#task-workflow")?.value && $("#task-resume").checked,
  };
}

function captureAgentInput() {
  return {
    revision: formRevision,
    id: selectedAgent,
    name: $("#agent-name").value,
    access: $("#agent-access").value,
    timeout: $("#agent-timeout").value,
    maxActive: $("#agent-parallel").value,
  };
}

function persistDraft() {
  const key = currentDraftKey();
  if (
    !dirty ||
    !key ||
    !((view === "tasks" && editor) || (view === "agents" && $("#agent-name")))
  )
    return true;
  try {
    drafts[key] = {
      kind: view === "tasks" ? "task" : "agent",
      input: view === "tasks" ? captureTaskInput() : captureAgentInput(),
      base: formBase,
      ...(view === "tasks" && onlyTaskNameChanged && currentTask() && { renameOnly: true }),
      updatedAt: Date.now(),
    };
    storeDrafts();
    showSaveState("草稿已保存");
    renderSidebar();
    if (view === "tasks") renderTaskList();
    return true;
  } catch (error) {
    showSaveState(`草稿保存失败：${error.message}`, true);
    return false;
  }
}

function completeDraft(record) {
  const input = record.input;
  if (!input.name?.trim()) return false;
  if (record.renameOnly && input.originalName) return true;
  if (record.kind === "agent")
    return (
      ["read", "edit"].includes(input.access) &&
      Number.isInteger(Number(input.timeout)) &&
      Number(input.timeout) >= 1 &&
      Number(input.timeout) <= 180 &&
      Number.isInteger(Number(input.maxActive)) &&
      Number(input.maxActive) >= 1 &&
      Number(input.maxActive) <= 8
    );
  if (!input.cwd?.trim() || !input.prompt?.trim() || (!input.agent && !input.workflowId)) return false;
  try {
    if (input.schedule === "event") {
      const savedTrigger = eventTrigger(record.base?.when);
      if (input.eventSource !== feishuSource && (savedTrigger?.source !== input.eventSource || savedTrigger?.types.join(", ") !== input.eventTypes)) taskEventWhen(input);
    } else scheduleCron(input);
    return true;
  } catch {
    return false;
  }
}

function savedTriggerMatches(target, input) {
  if (input.schedule === "event") {
    const types = input.eventSource === feishuSource ? [feishuEvent] : [...new Set(input.eventTypes.split(/[,，]/).map(value => value.trim()))];
    return sameEventTrigger(target.when, { source: input.eventSource, types });
  }
  const cron = scheduleCron(input);
  return cron === null ? Boolean(target.when.source) && !eventTrigger(target.when) : target.when.cron === cron;
}

function taskFieldsMatch(target, input) {
  return (input.workflowId ? target.workflowId === input.workflowId : target.to === input.agent) &&
    (input.workspaceAccess === undefined || target.workspaceAccess === input.workspaceAccess) &&
    (target.referenceConversation || "") === (input.referenceConversation || "") &&
    target.cwd === input.cwd.trim() && target.prompt === input.prompt.trim() &&
    Boolean(target.resume) === Boolean(input.resume) && savedTriggerMatches(target, input);
}

function savedTaskForInput(tasks, input) {
  return input.originalName ? tasks.find(task => task.name === input.originalName)
    : tasks.find(task => (task.displayName || task.name) === input.name.trim());
}

function recoverCommittedDrafts() {
  // A close can happen after the main process saves, before its reply reaches this window.
  for (const record of Object.values(drafts)) {
    if (!completeDraft(record)) continue;
    const input = record.input;
    const target =
      record.kind === "task"
        ? savedTaskForInput(db.tasks, input)
        : db.agents.find((agent) =>
            input.id ? agent.id === input.id : agent.name === input.name.trim(),
          );
    if (!target) continue;
    const matches =
      record.kind === "task"
        ? (target.displayName || target.name) === input.name.trim() && (record.renameOnly || taskFieldsMatch(target, input))
        : target.name === input.name.trim() &&
          target.access === input.access &&
          target.timeout === Number(input.timeout) &&
          target.maxActive === Number(input.maxActive);
    if (!matches) continue;
    if (record.kind === "task") input.originalName = target.name;
    else input.id = target.id;
    input.revision = db.revision;
    record.base = target;
  }
  storeDrafts();
}

async function autosaveForm(force = false) {
  clearTimeout(autoSaveTimer);
  if (!force && !autoSaveEnabled()) return true;
  if (autoSaving) {
    await autoSaving.catch(() => {});
    return autosaveForm(force);
  }
  if (!dirty) return true;
  if (!persistDraft()) {
    if (force) throw new Error("无法保存草稿。");
    return false;
  }
  const key = currentDraftKey();
  const record = structuredClone(drafts[key]);
  if (!record) return false;
  if (!force && !completeDraft(record)) return false;
  const input = record.input;
  if (!force && record.kind === "task" && $("#task-name")?.dataset.composing) return false;
  const fingerprint = JSON.stringify(drafts[key].input);
  const newTask = record.kind === "task" && !input.originalName;
  if (newTask && currentDraftKey() === key) $("#task-name").readOnly = true;
  showSaveState("保存中…");
  autoSaving = (async () => {
    try {
      const latest = await window.desk.call("editStatus", { kind: record.kind, name: input.originalName, id: input.id });
      if (input.revision !== latest.revision && JSON.stringify(latest.target) === JSON.stringify(record.base)) input.revision = latest.revision;
      const next = await window.desk.call(
        record.kind === "task" ? "saveTask" : "saveAgent",
        record.renameOnly ? { ...input, renameOnly: true } : input,
      );
      const target =
        record.kind === "task"
          ? savedTaskForInput(next.tasks, input)
          : next.agents.find(
              (agent) =>
                agent.id === input.id ||
                (!input.id && agent.name === input.name.trim()),
            );
      db = next;
      const unchanged =
        drafts[key] && JSON.stringify(drafts[key].input) === fingerprint;
      if (unchanged) delete drafts[key];
      else if (drafts[key]) {
        drafts[key].input.revision = next.revision;
        if (record.kind === "task")
          drafts[key].input.originalName = target.name;
        else drafts[key].input.id = target.id;
        drafts[key].base = target;
      }
      storeDrafts();
      if (currentDraftKey() === key) {
        formRevision = next.revision;
        formBase = target;
        if (record.kind === "task") {
          selectedTask = target.name;
          $("#task-name").readOnly = false;
          $("#document-title").textContent = target.displayName || target.name;
          if (newTask) {
            renderTaskToolbar();
            if ($(".task-panel-heading strong")) $(".task-panel-heading strong").textContent = "编辑任务";
            $("#task-activity").hidden = false;
            renderTaskActivity();
          }
        } else {
          selectedAgent = target.id;
          $("#document-title").textContent = target.name;
          $("#content .eyebrow").textContent = "AGENT";
          $("#content h1").textContent = "编辑智能体";
        }
        dirty = !unchanged;
        $("#dirty-indicator").hidden = !dirty;
        showSaveState(dirty ? "草稿已保存" : "已自动保存");
      }
      renderConnection();
      renderSidebar();
      if (view === "tasks") renderTaskList();
      return true;
    } catch (error) {
      if (newTask && currentDraftKey() === key && !currentTask())
        $("#task-name").readOnly = false;
      showSaveState(`草稿已保存，配置未更新：${error.message}`, true);
      if (force) throw error;
      return false;
    }
  })();
  try {
    return await autoSaving;
  } finally {
    autoSaving = null;
    if (
      autoSaveEnabled() &&
      dirty &&
      drafts[key] &&
      JSON.stringify(drafts[key].input) !== fingerprint
    )
      autoSaveTimer = setTimeout(() => {
        autosaveForm();
      }, 800);
  }
}

async function openDraft(key) {
  if (!(await leave())) return;
  const draft = drafts[key];
  if (!draft) return;
  if (draft.kind === "task") {
    view = "tasks";
    taskPanelOpen = true;
    selectedTask = draft.input.originalName ?? null;
    taskDraftKey = key;
  } else {
    view = "agents";
    selectedAgent = draft.input.id ?? null;
    agentDraftKey = key;
  }
  dirty = true;
  render();
}

async function action(work) {
  if (busy) return;
  busy = true;
  const enabled = [
    ...document.querySelectorAll(
      "#toolbar-actions button:not(:disabled), #task-send-event:not(:disabled), .choice-buttons button:not(:disabled), .card-response button:not(:disabled)",
    ),
  ];
  enabled.forEach((button) => (button.disabled = true));
  try {
    return await work();
  } catch (error) {
    toast(error.message, true);
    if ($("#form-error")) $("#form-error").textContent = error.message;
  } finally {
    busy = false;
    enabled.forEach((button) => {
      if (button.isConnected) button.disabled = false;
    });
  }
}

function renderConnection() {
  const online = Boolean(db?.state);
  $("#connection-dot").className =
    `connection-dot ${online ? "online" : "offline"}`;
  if ($("#task-send-event") && !busy) $("#task-send-event").disabled = !online;
  $("#connection-text").textContent = online
    ? "调度服务已连接"
    : "调度服务离线";
  $("#connection-banner").hidden = online;
  $("#connection-banner").textContent = online
    ? ""
    : `${db?.connectionError || "连接失败"}。可继续编辑任务，运行与回答需要调度服务在线。`;
  $("#task-count").textContent = db?.tasks.length || "";
  $("#inbox-count").textContent = db?.state?.cards.length || "";
  $("#status-right").textContent = db?.state
    ? `${db.state.totals.running} 运行中 · 今日 ${number(db.state.spending?.today?.tokens)} Token`
    : "本地工作区";
}

function renderSidebar() {
  const navView = ["about", "storage"].includes(view) ? "settings" : view === "scheduler" ? "agents" : view;
  $("#add-workflow-folder").hidden = view !== "workflows";
  const hideItems = ["overview", "settings", "connections", "tools", "workspaces"].includes(navView);
  $(".sidebar-list-region").hidden = hideItems;
  document.querySelectorAll(".nav-item").forEach(button => button.classList.toggle("active", button.dataset.view === navView));
  $("#section-title").textContent = viewNames[view];
  if (platformUI.sidebar(view)) return;
  if (hideItems) {
    $("#list-label").textContent = ""; $("#item-list").innerHTML = "";
    $("#add-item").hidden = true; $(".search-wrap").hidden = true; return;
  }
  $(".search-wrap").hidden = false;
  const query = $("#search").value.trim().toLowerCase();
  let items;
  if (view === "agents") {
    $("#list-label").textContent = "智能体列表";
    $("#search").placeholder = "搜索智能体";
    $("#add-item").hidden = false;
    $("#add-item").setAttribute("aria-label", "新建智能体");
    items = (db?.agents ?? [])
      .filter((item) => item.name.toLowerCase().includes(query))
      .map(
        (item) =>
          `<button class="list-item ${selectedAgent === item.id ? "selected" : ""}" data-agent="${escape(item.id)}">${icon("agent")}<span class="item-title">${escape(item.name)}</span>${Object.values(drafts).some((draft) => draft.kind === "agent" && draft.input.id === item.id) ? '<span class="draft-label">草稿</span>' : ""}</button>`,
      );
    items.push(
      ...Object.entries(drafts)
        .filter(
          ([, draft]) =>
            draft.kind === "agent" &&
            !db.agents.some((agent) => agent.id === draft.input.id) &&
            (draft.input.name || "未命名智能体").toLowerCase().includes(query),
        )
        .map(
          ([key, draft]) =>
            `<button class="list-item ${agentDraftKey === key && selectedAgent !== undefined ? "selected" : ""}" data-draft="${escape(key)}">${icon("agent")}<span class="item-title">${escape(draft.input.name || "未命名智能体")}</span><span class="draft-label">草稿</span></button>`,
        ),
    );
  } else {
    $("#list-label").textContent = view === "tasks" ? "任务列表" : "工作区任务";
    $("#search").placeholder = "搜索任务";
    $("#add-item").hidden = false;
    $("#add-item").setAttribute("aria-label", "新建任务");
    items = taskListEntries(query).map(item => {
      const selected = view === "tasks" && taskPanelOpen && (item.key ? taskDraftKey === item.key : selectedTask === item.name);
      const target = item.key ? `data-draft="${escape(item.key)}"` : `data-task="${escape(item.name)}"`;
      const badge = item.draft ? '<span class="draft-label">草稿</span>' : item.active ? '<span class="tiny-dot"></span>' : "";
      return `<div class="sidebar-task-row ${selected ? "selected" : ""} ${item.completed ? "task-completed" : ""}">
        <button class="list-item ${selected ? "selected" : ""}" ${target}>${icon("file")}<span class="item-title">${escape(item.title)}</span>${badge}</button>
        <button type="button" class="sidebar-more" data-task-menu="${escape(item.key || item.name)}" ${item.key ? "data-task-is-draft" : ""} aria-label="${escape(item.title)}的更多操作" title="更多操作" aria-haspopup="menu" aria-expanded="false">⋯</button>
      </div>`;
    });
  }
  const list = $("#item-list");
  const markup = items.length
    ? items.join("")
    : `<div class="list-placeholder">${query ? "没有匹配项" : view === "agents" ? "暂无智能体" : "尚未添加任务"}</div>`;
  if (list._nativeMarkup !== markup || list._nativeFirst !== list.firstChild) {
    list.innerHTML = markup;
    list._nativeMarkup = markup;
    list._nativeFirst = list.firstChild;
  }
  list.querySelectorAll("[data-task-menu]").forEach(button => {
    button.onclick = () => showTaskMenu(button);
    button.parentElement.oncontextmenu = event => {
      event.preventDefault();
      showTaskMenu(button, { x: event.clientX, y: event.clientY });
    };
    button.parentElement.onkeydown = event => {
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        showTaskMenu(button);
      }
    };
  });
  $("#item-list")
    .querySelectorAll("[data-task]")
    .forEach(
      (button) => (button.onclick = () => { closeContextMenu(); openTask(button.dataset.task); }),
    );
  $("#item-list")
    .querySelectorAll("[data-agent]")
    .forEach(
      (button) => (button.onclick = () => openAgent(button.dataset.agent)),
    );
  $("#item-list")
    .querySelectorAll("[data-draft]")
    .forEach(
      (button) => (button.onclick = () => { closeContextMenu(); openDraft(button.dataset.draft); }),
    );
  document
    .querySelectorAll(".nav-item")
    .forEach((button) =>
      button.classList.toggle("active", button.dataset.view === view),
    );
  $("#section-title").textContent = viewNames[view];
}

async function openTask(name = null) {
  if (!(await leave())) return;
  view = "tasks";
  taskPanelOpen = true;
  selectedTask = name;
  taskDraftKey = null;
  selectedRun = null;
  dirty = false;
  render();
}

async function openAgent(id = null) {
  if (!(await leave())) return;
  view = "agents";
  selectedAgent = id;
  agentDraftKey = null;
  dirty = false;
  render();
}

function taskPageContent(form = "") {
  $("#content").classList.add("tasks-view");
  setPageContent(`<section class="task-workspace ${form ? "with-panel" : ""}"><section class="task-catalog"><header class="section-header"><h1>任务</h1><button class="button" id="new-task">${icon("plus")}新建任务</button></header><div id="task-list"></div></section>${form ? `<aside class="task-panel" aria-label="任务编辑面板"><div class="task-panel-heading"><strong>${currentTask() ? "编辑任务" : "新建任务"}</strong><button class="icon-button" id="close-task-panel" aria-label="关闭任务编辑面板">×</button></div><div class="task-panel-actions"></div>${form}</aside>` : ""}</section>`);
  if (form) $(".task-panel-actions").append($("#toolbar-actions"));
  $("#new-task").onclick = () => openTask();
  if ($("#close-task-panel")) $("#close-task-panel").onclick = async () => {
    if (!await leave()) return;
    taskPanelOpen = false; selectedTask = null; taskDraftKey = null; dirty = false; render();
  };
  renderTaskList();
}

function taskListEntries(query) {
  const runs = allRuns();
  const entries = (db?.tasks || []).map(task => {
    const line = db.state?.lines.find(line => line.name === task.name);
    const latest = runs.find(run => run.rule === task.name);
    const running = runs.some(run => run.rule === task.name && active(run));
    const waiting = db.state?.cards.some(card => card.rule === task.name);
    const draft = Boolean(findDraft("task", task.name)[1]);
    const label = line?.paused ? "已暂停" : waiting ? "待确认" : latest?.error ? "失败" : latest ? stateLabel(latest) : "尚未运行";
    const status = line?.paused ? "stopped" : waiting ? "waiting" : latest ? stateClass(latest) : "idle";
    const completed = status === "completed" && !running && !draft && scheduleOf(task).mode === "manual";
    return { task, label, status, name: task.name, title: task.displayName || task.name, draft, completed, active: running || waiting };
  });
  for (const [key, record] of Object.entries(drafts)) {
    if (record.kind === "task" && !db?.tasks.some(task => task.name === record.input.originalName)) entries.push({ key, task: record.input, title: record.input.name || "未命名任务", label: "草稿", status: "idle", draft: true });
  }
  return entries.filter(item => item.title.toLowerCase().includes(query));
}

function renderTaskList() {
  const list = $("#task-list"); if (!list) return;
  const query = $("#search").value.trim().toLowerCase();
  const html = taskListEntries(query).map(item => {
    const selected = taskPanelOpen && (item.key ? taskDraftKey === item.key : selectedTask === item.name);
    const target = item.key ? `data-edit-draft="${escape(item.key)}"` : `data-edit-task="${escape(item.name)}"`;
    const status = item.status === "completed" ? icon("check") : escape(item.label);
    return `<div class="task-row ${selected ? "selected" : ""} ${item.completed ? "task-completed" : ""}">
      <button type="button" class="task-open" ${target}>
        <span class="task-row-copy"><strong>${escape(item.title)}</strong><span>${escape(taskTarget(item.task, db.platform, db.agents))}</span></span>
        <span class="task-row-trailing"><span class="task-row-status ${escape(item.status)}" aria-label="${escape(item.label)}">${status}</span><span>${escape(taskSchedule(item.task))}</span></span>
      </button>
      <button type="button" class="icon-button task-delete" data-task-delete="${escape(item.key || item.name)}" ${item.key ? "data-task-is-draft" : ""} aria-label="删除任务 ${escape(item.title)}" title="删除任务">${icon("trash")}</button>
    </div>`;
  }).join("") || `<div class="task-list-empty"><h2>${query ? "没有匹配的任务" : "还没有任务"}</h2><p>${query ? "试试其他名称。" : "新建任务，选择执行流程和时间。"}</p></div>`;
  if (list._markup === html) return;
  list.innerHTML = html; list._markup = html;
  list.querySelectorAll("[data-edit-task]").forEach(button => button.onclick = () => openTask(button.dataset.editTask));
  list.querySelectorAll("[data-edit-draft]").forEach(button => button.onclick = () => openDraft(button.dataset.editDraft));
  list.querySelectorAll("[data-task-delete]").forEach(button => {
    button.onclick = () => action(() => removeTask(button.dataset.taskDelete, button.hasAttribute("data-task-is-draft")));
  });
}

function showTaskMenu(button, point) {
  if (busy) return;
  if (!point && button.getAttribute("aria-expanded") === "true") {
    closeContextMenu(true);
    return;
  }
  const target = button.dataset.taskMenu;
  const isDraft = button.hasAttribute("data-task-is-draft");
  const anchor = () => [...$("#item-list").querySelectorAll("[data-task-menu]")].find(item =>
    item.dataset.taskMenu === target && item.hasAttribute("data-task-is-draft") === isDraft);
  openContextMenu({
    anchor, point, label: "任务操作",
    items: [
      { id: "rename", label: "重命名", action: async () => {
        const editing = () => view === "tasks" && taskPanelOpen && (isDraft ? taskDraftKey === target : selectedTask === target);
        if (!editing()) {
          if (isDraft) await openDraft(target); else await openTask(target);
        }
        if (editing()) { $("#task-name").focus(); $("#task-name").select(); }
      } },
      { id: "delete", label: "删除", danger: true, action: () => action(() => removeTask(target, isDraft)) },
    ],
    onError: error => toast(error.message, true),
  });
}

async function removeTask(target, isDraft) {
  const draft = isDraft ? drafts[target] : null;
  const name = isDraft ? draft?.input.name || "未命名任务" : taskTitle(target);
  if (!await confirmAction({
    title: "删除任务", confirmLabel: "删除", danger: true,
    message: isDraft ? `删除草稿「${name}」？` : `删除任务「${name}」？已有运行记录会保留。`,
  })) return;
  const matchesOpen = view === "tasks" && taskPanelOpen && (isDraft ? taskDraftKey === target : selectedTask === target);
  clearTimeout(autoSaveTimer);
  try {
    if (autoSaving) await autoSaving.catch(() => {});
    clearTimeout(autoSaveTimer);
    const savedName = isDraft ? drafts[target]?.input.originalName || (matchesOpen && selectedTask) : target;
    if (savedName) db = await window.desk.call("deleteTask", { revision: db.revision, name: savedName });
    if (isDraft) delete drafts[target];
    if (savedName) {
      for (const [key, record] of Object.entries(drafts)) {
        if (record.kind === "task" && record.input.originalName === savedName) delete drafts[key];
      }
    }
    storeDrafts();
    if (matchesOpen) {
      dirty = false;
      taskDraftKey = selectedTask = null;
      taskPanelOpen = false;
      render();
    } else {
      renderConnection();
      renderSidebar();
      renderTaskList();
    }
    toast(isDraft && !savedName ? "草稿已删除" : "任务已删除");
  } finally {
    if (dirty && autoSaveEnabled()) autoSaveTimer = setTimeout(() => autosaveForm(), 800);
  }
}

function renderTask() {
  if (!taskPanelOpen) {
    $("#toolbar-actions").innerHTML = ""; $("#document-title").textContent = "全部任务";
    $("#status-left").textContent = `${db.tasks.length} 个任务`; taskPageContent(); return;
  }
  const task = currentTask();
  if (selectedTask && !task) selectedTask = null;
  const [draftKey, draft] = findDraft("task", selectedTask, taskDraftKey);
  taskDraftKey = draftKey ?? crypto.randomUUID();
  const fields = draft?.input;
  const workflowId = fields?.workflowId ?? task?.workflowId ?? (task ? "" : "auto");
  const workflows = db.platform?.workflows || [];
  const assignedWorkflow = workflows.find(item => item.id === workflowId);
  const unavailableWorkflow = workflowId && workflowId !== "auto" && !isWorkflowEnabled(assignedWorkflow);
  const unavailableOption = unavailableWorkflow
    ? `<option value="${escape(workflowId)}" disabled>${assignedWorkflow ? "工作流已停用，请重新选择" : "工作流已删除，请重新选择"}</option>`
    : "";
  const schedule = fields
    ? { ...fields, mode: fields.schedule }
    : scheduleOf(task);
  const eventSources = db.eventSources || [{ id: "local", name: "本机测试" }];
  formRevision = fields?.revision ?? db.revision;
  formBase = draft?.base ?? task ?? null;
  dirty = Boolean(draft);
  onlyTaskNameChanged = Boolean(draft?.renameOnly);
  $("#document-title").textContent = task?.displayName || task?.name || "新建任务";
  renderTaskToolbar();
  taskPageContent(`<article class="document task-form">
    <input class="document-title-input" id="task-name" aria-label="任务名称" placeholder="未命名任务" value="${escape(fields?.name ?? task?.displayName ?? task?.name ?? "")}" maxlength="100">
    <div class="metadata">
      <div class="meta-row"><span class="meta-label">${icon("workflow")}工作流</span><div class="meta-control"><select id="task-workflow" aria-label="执行工作流">${task && !task.workflowId ? `<option value="">原有直接执行 · ${escape(db.agents.find(agent => agent.id === task.to)?.name || task.to)}</option>` : ""}${unavailableOption}<option value="auto">按调度设置选择</option>${workflows.filter(isWorkflowEnabled).map(item => `<option value="${escape(item.id)}">${escape(item.published.name)}</option>`).join("")}</select><span class="small-note" id="access-note"></span></div></div>
      <div class="meta-row"><span class="meta-label">${icon("folder")}工作目录</span><div class="meta-control"><input class="folder-input" id="task-cwd" aria-label="工作目录" placeholder="选择任务使用的文件夹" value="${escape(fields?.cwd ?? task?.cwd ?? "")}"><button type="button" class="button subtle workspace-picker-button" id="task-workspace-picker">选工作区</button><button class="icon-button" id="pick-folder" aria-label="选择文件夹" title="选择文件夹">${icon("folder")}</button></div></div>
      <div class="meta-row" id="task-reference-row" hidden><label class="meta-label" for="task-reference-conversation">参考对话</label><div class="meta-control"><select id="task-reference-conversation" aria-describedby="task-reference-note"><option value="">不使用参考对话</option></select><span class="small-note" id="task-reference-note" aria-live="polite"></span></div></div>
      <div class="meta-row" id="task-workspace-access-row"><label class="meta-label" for="task-workspace-access">工作区权限</label><div class="meta-control"><select id="task-workspace-access">${task && !task.workspaceAccess ? '<option value="">沿用 Agent 设置</option>' : ""}${Object.entries(workspaceAccessLabels).map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select><span class="small-note" id="task-workspace-access-note" hidden>可访问本机账号可访问的其他目录</span></div></div>
      <div class="meta-row schedule-row"><span class="meta-label">${icon("clock")}触发方式</span><div class="meta-control schedule-controls"><select id="task-schedule" aria-label="触发方式"><option value="manual">手动运行</option><option value="event">收到事件时</option><optgroup label="定时运行"><option value="daily">每天</option><option value="weekly">每周</option><option value="monthly">每月</option><option value="hourly">每小时</option></optgroup></select><span id="custom-schedule-label" hidden>高级定时</span><select id="task-weekday" aria-label="星期" hidden>${[1, 2, 3, 4, 5, 6, 0].map((day, index) => `<option value="${day}">星期${["一", "二", "三", "四", "五", "六", "日"][index]}</option>`).join("")}</select><select id="task-monthday" aria-label="每月日期" hidden>${Array.from({ length: 31 }, (_, day) => `<option value="${day + 1}">${day + 1} 号</option>`).join("")}</select><input id="task-time" type="time" aria-label="执行时刻" value="${schedule.time}" hidden><select id="task-minute" aria-label="每小时的分钟" hidden>${Array.from({ length: 60 }, (_, minute) => `<option value="${minute}">${String(minute).padStart(2, "0")}</option>`).join("")}</select><span id="minute-unit" hidden>分</span><span class="small-note" id="timezone" hidden>${db.timezone === "Asia/Shanghai" ? "北京时间" : escape(db.timezone)}</span></div></div>
      <div id="task-event-fields" hidden>
        <div class="meta-row"><label class="meta-label" for="task-event-source">事件来源</label><div class="meta-control"><select id="task-event-source">${eventSources.map(source => `<option value="${escape(source.id)}">${escape(source.name)}</option>`).join("")}</select></div></div>
        <div class="meta-row"><label class="meta-label" for="task-event-types">事件类型</label><div class="meta-control"><input id="task-event-types" value="${escape(schedule.eventTypes || "")}" placeholder="例如 note.created" maxlength="2000"></div></div>
        <details id="task-event-test" class="schedule-advanced" hidden><summary>测试事件</summary><div class="task-event-test-body"><label for="task-event-detail">测试内容</label><textarea id="task-event-detail" rows="3" maxlength="4000" placeholder="输入一条示例笔记或消息"></textarea><div class="input-action"><button class="button" id="task-send-event" type="button">发送测试事件</button><span class="small-note">会保存任务并实际运行工作流。</span></div></div></details>
      </div>
      <div class="schedule-help small-note" id="monthday-note" hidden>没有所选日期的月份会跳过。</div>
      <details class="schedule-advanced" id="schedule-advanced"><summary>高级设置</summary><label class="checkbox-label"><input type="checkbox" id="task-custom-cron" ${schedule.mode === "cron" ? "checked" : ""}>使用 Cron 表达式</label><div class="advanced-cron" id="task-cron-fields" hidden><input class="cron-input" id="task-cron" aria-label="Cron 表达式" placeholder="0 9 * * *" value="${escape(schedule.cron)}"><span class="small-note">用于复杂的执行周期</span></div></details>
    </div>
    <div class="section-label">任务内容</div>
    <div id="form-error" class="form-error" hidden></div>
    <div class="editor-wrap" id="task-editor"></div>
    <div class="editor-foot"><label class="checkbox-label"><input type="checkbox" id="task-resume" ${(fields?.resume ?? task?.resume) ? "checked" : ""}>沿用上一次会话</label><span>Markdown</span></div>
    <div id="task-activity" class="task-activity" ${task ? "" : "hidden"}></div>
  </article>`);
  $("#task-schedule").value =
    schedule.mode === "cron" ? "manual" : schedule.mode;
  $("#task-event-source").value = schedule.eventSource || "local";
  $("#task-weekday").value = schedule.weekday;
  $("#task-monthday").value = schedule.monthday;
  $("#task-minute").value = schedule.minute;
  $("#task-workflow").value = workflowId;
  $("#task-workspace-access").value = fields?.workspaceAccess ?? task?.workspaceAccess ?? (task ? "" : "edit");
  const updateSchedule = () => {
    const advanced = $("#task-custom-cron").checked;
    const mode = advanced ? "cron" : $("#task-schedule").value;
    const event = mode === "event";
    const feishu = $("#task-event-source").value === feishuSource;
    const testAvailable = event && $("#task-event-source").value === "local" && db.testEventSource === "local";
    $("#task-event-fields").hidden = !event;
    $("#task-event-types").closest(".meta-row").hidden = feishu;
    $("#task-event-test").hidden = !testAvailable;
    $("#task-send-event").disabled = !db.state;
    $("#schedule-advanced").hidden = event;
    $("#task-schedule").hidden = advanced;
    $("#custom-schedule-label").hidden = !advanced;
    $("#task-time").hidden = !["daily", "weekly", "monthly"].includes(mode);
    $("#task-weekday").hidden = mode !== "weekly";
    $("#task-monthday").hidden = mode !== "monthly";
    $("#task-minute").hidden = $("#minute-unit").hidden = mode !== "hourly";
    $("#timezone").hidden = mode === "manual" || event;
    $("#monthday-note").hidden =
      mode !== "monthly" || Number($("#task-monthday").value) <= 28;
    $("#task-cron-fields").hidden = !advanced;
    $("#schedule-advanced summary").textContent = advanced
      ? "高级设置 · 自定义定时"
      : "高级设置";
  };
  const updateAccess = () => {
    $("#access-note").textContent = $("#task-workflow").value === "auto" ? "自动或人工分配，见 Agent → 调度设置" : "";
    $("#task-resume").closest("label").hidden = Boolean($("#task-workflow").value);
    $("#task-workspace-access-row").hidden = !$("#task-workflow").value;
    $("#task-workspace-access-note").hidden = $("#task-workspace-access").value !== "full";
  };
  updateSchedule();
  updateAccess();
  editor = new EditorView({
    parent: $("#task-editor"),
    state: EditorState.create({
      doc: fields?.prompt ?? task?.prompt ?? "",
      extensions: [
        markdown(),
        history(),
        syntaxHighlighting(defaultHighlightStyle),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              action(saveTask);
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.lineWrapping,
        drawSelection(),
        placeholder("写下任务目标、步骤和输出要求…"),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) setDirty();
        }),
        EditorView.contentAttributes.of({
          "aria-label": "任务内容",
          role: "textbox",
          "aria-multiline": "true",
        }),
        EditorView.theme({
          "&": { fontSize: "18px", fontFamily: "var(--ui)" },
          ".cm-content": {
            fontFamily: "inherit",
          },
          ".cm-scroller": {
            overflow: "visible",
            fontFamily: "inherit",
            lineHeight: "1.8",
          },
        }),
      ],
    }),
  });
  const directoryInput = $("#task-cwd");
  const referenceSelect = $("#task-reference-conversation");
  const referenceNote = $("#task-reference-note");
  const referenceRow = $("#task-reference-row");
  const savedReference = fields?.referenceConversation ?? task?.referenceConversation;
  if (savedReference) referenceSelect.add(new Option("已选参考对话", savedReference, false, true));
  let referenceDirectory = directoryInput.value.trim(), referenceTimer, referenceRequest = 0;
  const loadReferences = (delay = 0) => {
    clearTimeout(referenceTimer);
    const request = ++referenceRequest;
    const cwd = directoryInput.value.trim();
    const hasWorkflow = Boolean($("#task-workflow").value);
    if (referenceDirectory !== cwd || !hasWorkflow) referenceSelect.length = 1;
    referenceDirectory = cwd;
    referenceRow.hidden = !hasWorkflow;
    referenceSelect.disabled = true;
    referenceNote.textContent = cwd ? "正在读取工作区对话…" : "选择工作区后可挑选历史对话。";
    if (!cwd || !hasWorkflow) return;
    referenceTimer = setTimeout(async () => {
      if (!referenceSelect.isConnected) return;
      let result;
      try { result = await window.desk.call("referenceConversations", { cwd }); }
      catch { result = null; }
      if (!referenceSelect.isConnected || request !== referenceRequest) return;
      const selected = referenceSelect.value;
      referenceSelect.length = 1;
      const conversations = result?.conversations || [];
      for (const item of conversations) {
        const date = item.updatedAt ? ` · ${new Date(item.updatedAt).toLocaleDateString("zh-CN")}` : "";
        referenceSelect.add(new Option(`${item.title} · ${item.source}${date}`, item.id));
      }
      if (selected && !conversations.some(item => item.id === selected))
        referenceSelect.add(new Option("已选对话暂不可用", selected));
      referenceSelect.value = selected;
      referenceSelect.disabled = referenceSelect.length === 1;
      referenceNote.textContent = !result ? "无法读取这个工作目录的对话。"
        : result.failed.length ? `部分对话无法读取（${result.failed.join("、")}）。`
        : conversations.length ? "所选对话的近期文字将随任务交给工作流。"
        : "此目录暂无可读取的历史对话。";
    }, delay);
  };
  loadReferences();
  const titleInput = $("#task-name");
  titleInput.addEventListener("compositionstart", () => { titleInput.dataset.composing = "true"; });
  titleInput.addEventListener("compositionend", () => {
    delete titleInput.dataset.composing;
    setDirty(true, true);
  });
  titleInput.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing && !titleInput.dataset.composing) {
      event.preventDefault();
      action(saveTask);
    }
  };
  for (const input of $(".task-form").querySelectorAll("input, select"))
    input.addEventListener("input", () => {
      if (input.id === "task-event-source") $("#task-event-types").value = input.value === feishuSource ? feishuEvent : "";
      if (input === directoryInput) loadReferences(250);
      if (input.id === "task-workflow" && referenceRow.hidden === Boolean(input.value)) loadReferences();
      setDirty(true, input === titleInput);
      updateSchedule();
      updateAccess();
    });
  $("#pick-folder").onclick = () =>
    action(async () => {
      const folder = await window.desk.call("pickFolder");
      if (folder && directoryInput.isConnected) {
        directoryInput.value = folder;
        directoryInput.dispatchEvent(new Event("input"));
      }
    });
  $("#task-workspace-picker").onclick = () => action(() => fillWorkspaceDirectory($("#task-cwd"), (...args) => window.desk.call(...args)));
  renderTaskActivity();
  $("#task-send-event").onclick = () => action(async () => {
    const detail = $("#task-event-detail").value.trim();
    if (!detail || [...detail].length > 4000) throw new Error("请输入 1–4000 字的测试内容。");
    if (dirty || autoSaving || !currentTask()) {
      if (!await autosaveForm(true) || dirty) throw new Error("请先保存当前任务。");
    }
    const name = selectedTask;
    const result = await window.desk.call("sendTestEvent", { name, revision: formRevision, detail });
    if (!result.routed.includes(name)) throw new Error(result.paused.includes(name) ? "任务已暂停，测试事件未启动工作流。" : "事件已收到，但没有匹配到当前任务。");
    toast(`测试事件 #${result.event} 已提交，查看总览了解进度`);
    await refresh();
  });
  if (dirty) setDirty(true, onlyTaskNameChanged);
  else showSaveState("自动保存");
}

function renderTaskToolbar() {
  const task = currentTask();
  const line = currentLine();
  $("#toolbar-actions").innerHTML =
    `${task ? `<button class="icon-button task-delete" id="delete-task" title="删除任务" aria-label="删除任务">${icon("trash")}</button><button class="button" id="pause-task" ${db.state ? "" : "disabled"}>${icon(line?.paused ? "play" : "pause")}${line?.paused ? "恢复" : "暂停"}</button>` : ""}<span id="save-state" class="save-status" hidden>${escape(saveMessage)}</span><button class="button" id="save-task">保存</button><button class="button primary" id="run-task" ${db.state ? "" : "disabled"}>${icon("play")}运行</button>`;
  if ($(".task-panel-actions")) $(".task-panel-actions").append($("#toolbar-actions"));
  $("#save-task").onclick = () => action(saveTask);
  $("#run-task").onclick = () =>
    action(async () => {
      if (dirty || !currentTask()) await saveTask(false);
      await window.desk.call("taskAction", {
        action: "run",
        name: selectedTask,
      });
      toast("任务已加入队列");
      await refresh();
      renderTaskActivity();
    });
  if ($("#pause-task"))
    $("#pause-task").onclick = () =>
      action(async () => {
        const paused = currentLine()?.paused;
        const result = await window.desk.call("taskAction", {
          name: selectedTask,
          action: paused ? "resume" : "pause",
        });
        toast(
          paused && result.skipped?.count
            ? `已恢复，暂停期间跳过 ${result.skipped.count} 条事件`
            : paused
              ? "已恢复"
              : "已暂停",
        );
        await refresh();
        if (!dirty) render();
      });
  if ($("#delete-task")) $("#delete-task").onclick = () => action(() => removeTask(task.name, false));
}

async function saveTask(notify = true) {
  if (!dirty && !currentTask()) setDirty();
  await autosaveForm(true);
  render();
  if (notify) toast("已保存");
}

function workflowTask(runId) {
  return db.platform?.runs?.find(run => !run.test && run.hasWorkflow &&
    (run.originAutoloopRun === runId || run.autoloopRun === runId) && taskNumber(taskOf(run)));
}

function renderTaskActivity() {
  if (!$("#task-activity") || !selectedTask) return;
  const runs = allRuns()
    .filter((run) => run.rule === selectedTask)
    .slice(0, 4);
  const line = currentLine();
  $("#task-activity").innerHTML =
    `<div class="section-label">最近运行${line?.paused ? '<span class="small-note"> · 已暂停</span>' : line?.next ? `<span class="small-note"> · 下次 ${escape(date(line.next))}</span>` : ""}</div>${runs.length ? runs.map(run => {
      const continuation = workflowTask(run.id);
      const label = continuation ? `任务 #${taskOf(continuation)} · ` : "";
      return `<div class="activity-row"><span class="state-text ${stateClass(run)}">${escape(stateLabel(run))}</span><span class="result">${label}${escape(run.summary || run.error || "等待执行结果")}</span><time>${escape(date(run.createdAt))}</time>${active(run) ? `<button class="icon-button" data-stop="${run.id}" aria-label="停止任务" title="停止">${icon("stop")}</button>` : ""}${continuation ? `<button class="button subtle" data-run="${run.id}" data-continue>继续此任务</button>` : !active(run) ? `<button class="icon-button" data-run="${run.id}" aria-label="查看运行记录" title="查看记录">${icon("chevron")}</button>` : ""}</div>`;
    }).join("") : '<div class="small-note">尚无运行记录</div>'}`;
  bindRunButtons($("#task-activity"));
}

function renderInbox() {
  const cards = db.state?.cards ?? [];
  $("#document-title").textContent = "待你决定";
  $("#toolbar-actions").innerHTML = "";
  $("#status-left").textContent = `${cards.length} 条待处理`;
  setPageContent(`<article class="document"><div class="eyebrow">INBOX</div><div class="section-header"><h1>待确认</h1><span class="number">${String(cards.length).padStart(2, "0")}</span></div>${cards.length ? cards.map((card) => `<section class="card-document" data-card="${card.id}"><div class="card-meta"><span>${escape(taskTitle(card.rule) || "工作区通知")}</span><span>${escape(date(card.createdAt))}</span><span>#${card.id}</span></div><h2>${escape(card.title)}</h2><div class="card-text">${escape(card.text)}</div>${approvalSession(card) ? `<label class="approval-comment">审核意见（选填）<textarea data-approval-comment maxlength="${approvalCommentLimit}" rows="3"></textarea></label>` : ""}<div class="choice-buttons">${card.options.map((option, index) => `<button class="button ${card.recommend === index ? "primary" : ""}" data-choice="${index}" ${db.state ? "" : "disabled"}>${escape(option)}</button>`).join("")}<button class="button subtle" data-resolve>结束此事项</button></div>${card.kind === "ask" && !approvalSession(card) ? '<form class="card-response"><input name="answer" placeholder="或输入其他回答…" aria-label="其他回答" maxlength="10000"><button class="button" type="submit">发送</button></form>' : ""}</section>`).join("") : `<div class="empty">${icon("check")}<h2>暂时没有需要确认的事</h2><p>智能体需要你决定时，会出现在这里。</p></div>`}</article>`);
  for (const section of $("#content").querySelectorAll("[data-card]")) {
    const id = Number(section.dataset.card);
    const comment = section.querySelector("[data-approval-comment]");
    section.querySelectorAll("[data-choice]").forEach(
      (button) =>
        (button.onclick = () =>
          action(async () => {
            const opinion = comment?.value.trim();
            await window.desk.call("answer", {
              id,
              choice: Number(button.dataset.choice),
              ...(opinion && { text: opinion }),
            });
            await refresh();
            render();
            toast("已回答，任务将继续执行");
          })),
    );
    section.querySelector("[data-resolve]").onclick = () =>
      action(async () => {
        if (
          !(await confirmAction({
            title: "结束事项", confirmLabel: "结束",
            message: "结束此事项？任务不会因这次结案而继续执行。",
          }))
        )
          return;
        await window.desk.call("resolve", {
          id,
          reason: "用户在桌面工作区结束此事项",
        });
        await refresh();
        render();
        toast("已结束");
      });
    const form = section.querySelector("form");
    if (form)
      form.onsubmit = (event) => {
        event.preventDefault();
        action(async () => {
          await window.desk.call("answer", {
            id,
            text: form.elements.answer.value,
          });
          await refresh();
          render();
          toast("已回答");
        });
      };
  }
}

function bindRunButtons(root) {
  root.querySelectorAll("[data-run]").forEach(
    (button) =>
      (button.onclick = async () => {
        if (!(await leave())) return;
        view = "history";
        selectedRun = Number(button.dataset.run);
        dirty = false;
        render();
        if (button.hasAttribute("data-continue")) {
          const form = $("#continue-task");
          if (form) { form.closest("details").open = true; form.elements.instruction.focus(); }
        }
      }),
  );
  root.querySelectorAll("[data-stop]").forEach(
    (button) =>
      (button.onclick = () =>
        action(async () => {
          if (
            !(await confirmAction({ title: "停止运行", message: "停止这次执行？", confirmLabel: "停止", danger: true }))
          )
            return;
          await window.desk.call("stop", { id: Number(button.dataset.stop) });
          toast("已请求停止");
          await refresh();
        })),
  );
}

function renderHistory() {
  if (selectedRun) return renderRecord();
  const runs = allRuns();
  $("#document-title").textContent = "全部记录";
  $("#toolbar-actions").innerHTML = `<button class="button danger" id="clear-history" ${db.state && (runs.some(run => run.canDelete) || hasMore || db.history?.hasHiddenFiles) ? "" : "disabled"}>${icon("trash")}清空记录</button>`;
  $("#clear-history").onclick = () => action(async () => {
    const result = await confirmHistoryCleanup((...args) => window.desk.call(...args), { clear: true }, "清空运行记录", "清空", $("#clear-history"));
    if (result?.empty) toast("没有可清理的记录");
    else if (result) await applyHistoryRemoval(result);
  });
  $("#status-left").textContent = `已加载 ${runs.length} 条记录`;
    setPageContent(`<article class="document"><div class="eyebrow">ACTIVITY</div><div class="section-header"><h1>运行记录</h1><span class="number">${String(runs.length).padStart(2, "0")}</span></div>${runs.length ? `<div class="history-cards">${runs.map((run) => {
      const task = workflowTask(run.id);
      return renderRunRow({
        id: run.id, name: taskTitle(task?.taskName || run.rule), summary: run.summary || run.error || "等待执行结果",
        reference: task ? `任务 #${taskOf(task)} · 运行 #${run.id}` : `#${run.id}`, agent: db.agents.find(agent => agent.id === run.agent)?.name || run.agent,
      canDelete: Boolean(db.state) && run.canDelete, datetime: run.createdAt, time: date(run.createdAt), statusLabel: stateLabel(run), statusClass: stateClass(run),
      }, escape, icon);
    }).join("")}</div>` : `<div class="empty">${icon("clock")}<h2>还没有运行记录</h2><p>执行任务后，在这里查看结果。</p></div>`}${hasMore ? '<button class="button load-more" id="load-more">加载更早记录</button>' : ""}</article>`);
  bindRunButtons($("#content"));
  bindHistoryDeletion($("#content"));
  if ($("#load-more"))
    $("#load-more").onclick = () =>
      action(async () => {
        const previousScroll = $("#content").scrollTop;
        const page = await window.desk.call("snapshot", { before: nextBefore });
        if (!page.state) throw new Error(page.connectionError);
        olderRuns.push(...page.state.runs);
        nextBefore = page.state.nextBefore;
        hasMore = page.state.hasMore;
        renderHistory();
        $("#content").scrollTop = previousScroll;
      });
}

async function applyHistoryRemoval(result) {
  db.history = result.history;
  olderRuns = [];
  selectedRun = null;
  db = await window.desk.call("snapshot");
  nextBefore = db.state?.nextBefore;
  hasMore = db.state?.hasMore ?? false;
  renderConnection();
  if (view === "history") renderHistory();
  toast(historyCleanupMessage(result), Boolean(result.cleanup.failed));
}

function bindHistoryDeletion(root) {
  root.querySelectorAll("[data-delete-history]").forEach(button => {
    button.onclick = () => action(async () => {
      const result = await confirmHistoryCleanup((...args) => window.desk.call(...args), {
        kind: button.dataset.deleteHistory, id: Number(button.dataset.historyId), createdAt: button.dataset.historyCreatedAt,
      }, "删除运行记录", "删除", button);
      if (result?.empty) toast("没有可清理的记录");
      else if (result) await applyHistoryRemoval(result);
    });
  });
}

async function renderRecord() {
  const id = selectedRun;
  const run = allRuns().find((item) => item.id === id);
  const task = workflowTask(id);
  $("#document-title").textContent = `运行 #${id}`;
  $("#toolbar-actions").innerHTML =
    run && active(run)
      ? `<button class="button danger" data-stop="${id}">${icon("stop")}停止</button>`
      : "";
  if (run?.canDelete) $("#toolbar-actions").insertAdjacentHTML("beforeend", `<button class="button danger" data-delete-history="native" data-history-id="${id}" data-history-created-at="${escape(run.createdAt)}">${icon("trash")}删除记录</button>`);
  if (run?.state === "failed" && task?.canRetry) {
    $("#toolbar-actions").insertAdjacentHTML("afterbegin", '<button class="button primary" id="retry-workflow">重试失败步骤</button>');
    $("#retry-workflow").onclick = () => action(async () => {
      const result = await window.desk.call("retryWorkflow", { id: task.id });
      if (result.error) throw new Error(result.error);
      toast(result.duplicate ? "这次重试已提交。" : "已排队重试失败步骤。");
    });
  }
  bindHistoryDeletion($("#toolbar-actions"));
  bindRunButtons($("#toolbar-actions"));
  setPageContent(`<article class="document"><button class="button subtle back-button" id="back-history">${icon("arrow")}运行记录</button><div class="eyebrow">RUN #${id}</div><h1 class="record-title">${escape(taskTitle(task?.taskName || run?.rule) || "运行详情")}</h1><div class="record-meta"><span>${escape(run ? stateLabel(run) : "")}</span><span>${escape(date(run?.createdAt))}</span>${task ? `<span>任务 #${taskOf(task)}</span>` : ""}<span>${escape(db.agents.find((agent) => agent.id === run?.agent)?.name || run?.agent || "")}</span></div>
    ${task ? '<details class="details-toggle"><summary>继续此任务</summary><form id="continue-task"><label class="approval-comment">补充要求<textarea name="instruction" maxlength="4000" rows="3" required></textarea></label><button class="button primary" type="submit">加入任务</button></form></details>' : ""}
    <div id="record-output" class="markdown"><p class="muted">正在读取…</p></div><details class="details-toggle"><summary>执行详情</summary><pre id="record-timeline" class="timeline"></pre></details></article>`);
  const followup = $("#continue-task");
  if (followup) {
    let request;
    followup.onsubmit = event => {
      event.preventDefault();
      const text = followup.elements.instruction.value;
      if (!text.trim()) { toast("请写下要补充的要求"); return; }
      if (!request || request.text !== text) request = { taskId: taskOf(task), text, requestId: crypto.randomUUID() };
      const submit = followup.querySelector("button");
      submit.disabled = true;
      followup.elements.instruction.readOnly = true;
      action(async () => {
        try {
          await window.desk.call("continueTask", request);
          request = null;
          followup.reset();
          toast("已加入任务，前一轮结束后执行");
        } finally {
          submit.disabled = false;
          followup.elements.instruction.readOnly = false;
        }
      });
    };
  }
  $("#back-history").onclick = () => {
    selectedRun = null;
    render();
  };
  try {
    const result = await window.desk.call("runDetails", { id });
    if (view !== "history" || selectedRun !== id) return;
    const output =
      (run?.state === "failed" && run.error) ||
      (["incomplete", "cancelled", "waiting"].includes(run?.state) && flowForRun(db, id)?.summary) ||
      result.attempts
        .map((attempt) => attempt.output)
        .filter(Boolean)
        .join("\n\n---\n\n") ||
      run?.summary ||
      run?.error ||
      "尚无输出。";
    $("#record-output").innerHTML = DOMPurify.sanitize(marked.parse(output), {
      FORBID_TAGS: ["img", "iframe", "form", "input", "style"],
      FORBID_ATTR: ["style"],
      ALLOW_DATA_ATTR: false,
    });
    $("#record-timeline").textContent = JSON.stringify(
      result.timeline,
      null,
      2,
    );
  } catch (error) {
    if ($("#record-output") && selectedRun === id)
      $("#record-output").textContent = error.message;
  }
}

function renderAgents() {
  if (selectedAgent !== undefined) return renderAgentForm();
  $("#document-title").textContent = "全部智能体";
  $("#toolbar-actions").innerHTML =
    `<button class="button" id="new-agent">${icon("plus")}添加智能体</button>`;
  $("#new-agent").onclick = () => openAgent();
  $("#status-left").textContent = `${db.agents.length} 个智能体`;
  setPageContent(`<article class="document"><div class="eyebrow">AGENTS</div><div class="section-header"><h1>智能体</h1><span class="number">${String(db.agents.length).padStart(2, "0")}</span></div>${db.agents
      .map((agent) => {
        const online = db.state?.agents.find(
          (item) => item.id === agent.id,
        )?.online;
        return `<div class="agent-row" data-agent="${escape(agent.id)}" role="button" tabindex="0"><div class="agent-monogram">d.</div><div class="agent-body"><h2>${escape(agent.name)}</h2><p>DeepSeek Harness · ${agent.access === "read" ? "只读" : agent.access === "full" ? "完整权限" : "工作目录可写"} · ${agent.timeout} 分钟</p></div><span class="agent-presence"><span class="connection-dot ${online ? "online" : ""}"></span>${online ? "在线" : "离线"}</span>${icon("chevron")}</div>`;
      })
      .join("")}</article>`);
  $("#content")
    .querySelectorAll("[data-agent]")
    .forEach((row) => {
      row.onclick = () => openAgent(row.dataset.agent);
      row.onkeydown = (event) => {
        if (event.key === "Enter") openAgent(row.dataset.agent);
      };
    });
}

function renderAgentForm() {
  const agent = db.agents.find((item) => item.id === selectedAgent);
  const [draftKey, draft] = findDraft("agent", selectedAgent, agentDraftKey);
  agentDraftKey = draftKey ?? crypto.randomUUID();
  const fields = draft?.input;
  formRevision = fields?.revision ?? db.revision;
  formBase = draft?.base ?? agent ?? null;
  dirty = Boolean(draft);
  $("#document-title").textContent = agent?.name || "新建智能体";
  $("#toolbar-actions").innerHTML =
    `${agent && db.agents.length > 1 ? `<button class="icon-button" id="delete-agent" title="删除智能体" aria-label="删除智能体">${icon("trash")}</button>` : ""}<span id="save-state" class="save-status" hidden>自动保存</span><button class="button primary" id="save-agent">保存</button>`;
  $("#status-left").textContent = "智能体配置";
  setPageContent(`<article class="document"><button class="button subtle back-button" id="back-agents">${icon("arrow")}全部智能体</button><div class="eyebrow">${agent ? "AGENT" : "NEW AGENT"}</div><h1>${agent ? "编辑智能体" : "添加智能体"}</h1><div class="agent-info">执行工具：DeepSeek Harness<br>复用本机安装与模型配置，每次任务独立执行。</div><div class="form-field"><label for="agent-name">名称</label><input id="agent-name" placeholder="例如：笔记助手" value="${escape(agent?.name || "")}" maxlength="100"></div><div class="form-field"><label for="agent-access">权限</label><select id="agent-access"><option value="read">只读</option><option value="edit">工作目录可写</option></select><div class="help">在任务内容中说明角色与工作要求。</div></div><div class="form-columns"><div class="form-field"><label for="agent-timeout">单次执行上限（分钟）</label><input type="number" id="agent-timeout" min="1" max="180" value="${agent?.timeout ?? 30}"></div><div class="form-field"><label for="agent-parallel">同时执行数量</label><input type="number" id="agent-parallel" min="1" max="8" value="${agent?.maxActive ?? 1}"></div></div><div id="form-error" class="form-error"></div></article>`);
  $("#agent-access").value = agent?.access === "edit" ? "edit" : "read";
  if (fields) {
    $("#agent-name").value = fields.name;
    $("#agent-access").value = fields.access;
    $("#agent-timeout").value = fields.timeout;
    $("#agent-parallel").value = fields.maxActive;
  }
  $("#content")
    .querySelectorAll("input, select")
    .forEach((input) => input.addEventListener("input", () => setDirty()));
  $("#back-agents").onclick = async () => {
    if (!(await leave())) return;
    selectedAgent = undefined;
    dirty = false;
    render();
  };
  $("#save-agent").onclick = () => action(saveAgent);
  if ($("#delete-agent"))
    $("#delete-agent").onclick = () =>
      action(async () => {
        clearTimeout(autoSaveTimer);
        if (autoSaving) await autoSaving.catch(() => {});
        if (
          !(await confirmAction({
            title: "删除智能体", confirmLabel: "删除", danger: true,
            message: `删除智能体“${agent.name}”？`,
          }))
        )
          return;
        db = await window.desk.call("deleteAgent", {
          id: agent.id,
          revision: db.revision,
        });
        dirty = false;
        delete drafts[agentDraftKey];
        storeDrafts();
        agentDraftKey = null;
        selectedAgent = undefined;
        render();
        toast("已删除");
      });
  if (dirty) setDirty();
  else showSaveState("自动保存");
}

async function saveAgent() {
  if (!dirty && !selectedAgent) setDirty();
  await autosaveForm(true);
  dirty = false;
  selectedAgent = undefined;
  render();
  toast("已保存");
}

function renderSettings() {
  $("#toolbar-actions").innerHTML = "";
  $("#document-title").textContent = viewNames[view];
  $("#status-left").textContent = "";
  if (view === "storage") {
    mountStoragePage({ call: (...args) => window.desk.call(...args), icon, toast, back: () => {
      view = "settings";
      render();
      $("#open-storage").focus();
    } });
    return;
  }
  if (view === "about") {
    const notes = releaseNotes[version];
    setPageContent(`<article class="document">
      <div class="page-heading">
        <button type="button" class="button subtle" id="back-settings" aria-label="返回设置">${icon("arrow")}</button>
        <h1>关于</h1>
      </div>
      <div class="preference-row version-update-row">
        <button type="button" class="version-link" id="show-version-notes" aria-haspopup="dialog">
          <span>版本号</span><span class="settings-link-value">${escape(version)} ${icon("chevron")}</span>
        </button>
        <button type="button" class="button" id="check-update" aria-haspopup="dialog">检查更新</button>
      </div>
      <div class="preference-row">
        <label for="preference-auto-update">自动更新</label>
        <input id="preference-auto-update" type="checkbox" role="switch" disabled aria-describedby="update-status">
      </div>
      <dialog class="app-confirm release-notes" id="version-notes" aria-labelledby="version-notes-title">
        <div class="confirm-heading">
          <h2 id="version-notes-title">更新说明</h2>
          <form method="dialog"><button class="icon-button confirm-close" aria-label="关闭" autofocus>×</button></form>
        </div>
        ${notes?.length ? `<ul>${notes.map(note => `<li>${escape(note)}</li>`).join("")}</ul>` : "<p>此版本暂无更新说明。</p>"}
      </dialog>
      <dialog class="app-confirm" id="update-dialog" aria-labelledby="update-title" aria-describedby="update-status">
        <div class="confirm-heading"><h2 id="update-title">检查更新</h2></div>
        <p id="update-status">更新服务尚未接入。</p>
        <form method="dialog" class="confirm-actions">
          <button class="button" autofocus>关闭</button>
          <button type="button" class="button primary" disabled>立即更新</button>
        </form>
      </dialog>
    </article>`);
    $("#show-version-notes").onclick = () => $("#version-notes").showModal();
    $("#check-update").onclick = () => $("#update-dialog").showModal();
    $("#back-settings").onclick = () => {
      view = "settings";
      render();
      $("#open-about").focus();
    };
    return;
  }
  setPageContent(`<article class="document">
    <h1>设置</h1>
    <div class="preference-row">
      <label for="preference-autosave">自动保存</label>
      <input id="preference-autosave" type="checkbox" role="switch" ${autoSaveEnabled() ? "checked" : ""}>
    </div>
    <section id="background-settings" hidden>
      <div class="preference-row">
        <label for="preference-background">登录 Windows 后在后台启动</label>
        <input id="preference-background" type="checkbox" role="switch">
      </div>
    </section>
    <button type="button" class="preference-row settings-link" id="open-storage">存储 ${icon("chevron")}</button>
    <button type="button" class="preference-row settings-link" id="open-about">关于 ${icon("chevron")}</button>
  </article>`);
  $("#open-about").onclick = () => {
    view = "about";
    render();
    $("#back-settings").focus();
  };
  $("#open-storage").onclick = () => {
    view = "storage";
    render();
    $("#back-settings").focus();
  };
  $("#preference-autosave").onchange = event => {
    try { setAutoSave(event.target.checked); clearTimeout(autoSaveTimer); platformUI.preferencesChanged(); }
    catch (error) { event.target.checked = autoSaveEnabled(); toast(error.message, true); }
  };
  const settings = $("#background-settings");
  const startup = $("#preference-background");
  void window.desk.call("backgroundSettings").then(({ supported, openAtLogin }) => {
    if (!supported || !settings.isConnected) return;
    startup.checked = openAtLogin;
    settings.hidden = false;
  }).catch(error => toast(error.message, true));
  startup.onchange = async () => {
    const requested = startup.checked;
    startup.disabled = true;
    try {
      const { openAtLogin } = await window.desk.call("backgroundSettings", { openAtLogin: requested });
      startup.checked = openAtLogin;
      if (openAtLogin !== requested) toast("Windows 未应用登录启动设置。", true);
    } catch (error) { startup.checked = !requested; toast(error.message, true); }
    finally { startup.disabled = false; }
  };
}

function render() {
  if (!db) return;
  editor?.destroy();
  editor = null;
  platformUI.dispose();
  $("#content").classList.remove("platform-view", "tasks-view", "overview-view");
  renderSidebar();
  renderConnection();
  $("#dirty-indicator").hidden = !dirty;
  if (["settings", "about", "storage"].includes(view)) renderSettings();
  if (view === "tools") {
    $("#toolbar-actions").innerHTML = "";
    $("#status-left").textContent = "";
    void mountTools({ call: (...args) => window.desk.call(...args), icon, toast });
  }
  if (view === "connections") {
    $("#toolbar-actions").innerHTML = "";
    $("#status-left").textContent = "";
    refreshConnections = mountConnections({ call: (...args) => window.desk.call(...args), icon, toast, refresh });
    void refreshConnections();
  } else refreshConnections = null;
  if (view === "workspaces") {
    $("#toolbar-actions").innerHTML = "";
    $("#status-left").textContent = "";
    refreshWorkspaces = mountWorkspaces({ call: (...args) => window.desk.call(...args), escape, toast });
    void refreshWorkspaces();
  } else refreshWorkspaces = null;
  if (view === "overview") overviewUI.mount(db, allRuns());
  if (view === "tasks") renderTask();
  if (view === "inbox") renderInbox();
  if (view === "history") renderHistory();
  if (platformUI.known(view)) platformUI.mount(view);
}

async function refresh(initial = false) {
  if (refreshing || autoSaving) return;
  refreshing = true;
  try {
    const requestRevision = db?.revision;
    const requestHistoryRevision = db?.history?.revision;
    const next = await window.desk.call("snapshot");
    if (autoSaving || (requestRevision && db?.revision !== requestRevision) || db?.history?.revision !== requestHistoryRevision)
      return;
    const previousRunState = db?.state?.runs.find(
      (run) => run.id === selectedRun,
    )?.state;
    const workflowChanged = view === "history" && (selectedRun
      ? workflowDisplayStatus(flowForRun(db, selectedRun)) !== workflowDisplayStatus(flowForRun(next, selectedRun))
      : db?.platform?.runs?.length !== next.platform?.runs?.length ||
        next.platform?.runs?.some((entry, i) => workflowDisplayStatus(entry) !== workflowDisplayStatus(db?.platform?.runs?.[i])));
    const revisionChanged = db && next.revision !== db.revision;
    const stateChanged =
      !db ||
      next.state?.seq !== db.state?.seq ||
      next.history?.revision !== db.history?.revision ||
      Boolean(next.state) !== Boolean(db.state);
    db = next;
    if (olderRuns.length === 0) {
      nextBefore = db.state?.nextBefore;
      hasMore = db.state?.hasMore ?? false;
    }
    if (initial) {
      recoverCommittedDrafts();
      const latest = Object.entries(drafts).sort(
        (a, b) => b[1].updatedAt - a[1].updatedAt,
      )[0];
      if (latest) {
        const [key, draft] = latest;
        if (draft.kind === "task") {
          view = "tasks";
          taskPanelOpen = true;
          selectedTask = draft.input.originalName ?? null;
          taskDraftKey = key;
        } else {
          view = "agents";
          selectedAgent = undefined;
          agentDraftKey = null;
        }
      } else {
        selectedTask = null;
      }
      render();
    } else {
      renderConnection();
      renderSidebar();
      if (view === "connections") void refreshConnections?.();
      else if (view === "workspaces") void refreshWorkspaces?.();
      else if (revisionChanged && !dirty && !busy && view !== "tools" && view !== "about" && !platformUI.known(view)) render();
      else if (view === "tasks") { renderTaskActivity(); renderTaskList(); }
      else if (view === "overview") overviewUI.update(db, allRuns());
      else if (
        stateChanged &&
        view === "inbox" &&
        !$("#content").contains(document.activeElement)
      )
        renderInbox();
      else if ((stateChanged || workflowChanged) && view === "history" && !selectedRun)
        renderHistory();
      else if (
        view === "history" &&
        selectedRun &&
        !$("#continue-task")?.closest("details")?.open &&
        (workflowChanged || previousRunState !== db.state?.runs.find((run) => run.id === selectedRun)?.state ||
          (!$("#continue-task") && workflowTask(selectedRun)))
      )
        renderRecord();
    }
  } catch (error) {
    toast(error.message, true);
  } finally {
    refreshing = false;
  }
}

document.querySelectorAll(".nav-item").forEach(
  (button) =>
    (button.onclick = async () => {
      if (!(await leave())) return;
      view = button.dataset.view;
      dirty = false;
      selectedRun = null;
      selectedAgent = undefined;
      render();
      $("#content").scrollTop = 0;
    }),
);
$("#add-item").onclick = () => view === "workflows" ? action(platformUI.add) : openTask();
$("#search").addEventListener("input", () => { renderSidebar(); if (view === "tasks") renderTaskList(); });
$("#open-settings").onclick = () =>
  action(() => window.desk.call("openFolder"));
window.desk.onShortcut((type) => {
  if (type === "undo") { if (!platformUI.undo()) window.desk.call("undoText").catch(error => toast(error.message, true)); }
  else if (type === "new-task") openTask();
  else if (type === "save" && view === "tasks" && taskPanelOpen) action(saveTask);
  else if (type === "save" && platformUI.known(view)) action(() => platformUI.flush({ force: true }));
});
document.addEventListener("keydown", event => {
  if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const key = event.key.toLowerCase();
  if (key === "z" && platformUI.undo()) { event.preventDefault(); event.stopPropagation(); }
  if (key === "s" && (platformUI.known(view) || view === "tasks" && taskPanelOpen)) {
    event.preventDefault(); event.stopPropagation();
    action(view === "tasks" ? saveTask : () => platformUI.flush({ force: true }));
  }
}, true);
document.addEventListener("click", (event) => {
  if (event.target.closest("a")) event.preventDefault();
});
window.addEventListener("beforeunload", (event) => {
  clearTimeout(autoSaveTimer);
  if (dirty && !persistDraft()) {
    event.preventDefault();
    event.returnValue = false;
  }
});
await refresh(true);
setInterval(() => refresh(), 2200);

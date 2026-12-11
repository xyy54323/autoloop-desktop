import { pausedScheduleLabel, runVisuals } from "../shared/run-visuals.mjs";
import { workflowResultFiles } from "./workflow-results.js";
import { editExperimentDesign } from "./experiment-design.js";
import { experimentExecutionId } from "../shared/experiment-execution.mjs";
import { checkpointTitle, checkpointNext } from "../shared/checkpoints.mjs";
import { createStateView } from "./state-view.js";
import { WorkflowUndo } from "../shared/workflow-undo.mjs";
import { openContextMenu, closeContextMenu } from "./context-menu.js";
import { autoSaveEnabled } from "./preferences.js";
import { setPageContent } from "./page.js";
import { bindWheelZoom } from "./canvas-zoom.js";
import { positionViewport, viewportCenter } from "./workflow-viewport.js";
import { bindWorkflowSidebarDrag } from "./workflow-sidebar-drag.js";
import { resetWorkflowLineShape, routeWorkflowEdges, workflowEdgeLabel, workflowLineCanBePlaced, workflowLineStyles,
  workflowPolylineCanBePlaced, workflowPort, workflowPortLocks, workflowPortSides } from "../shared/workflow-edge.mjs";
import { beginLineAdjustment, lineHit, moveWorkflowLine, moveWorkflowSegment, restoreWorkflowPolyline, workflowEndpointHit } from "../shared/workflow-edge-edit.mjs";
import { planWorkflowLayout, workflowBounds, workflowFitZoom } from "../shared/workflow-layout.mjs";
import { isWorkflowEnabled } from "../shared/workflow-status.mjs";
import { workflowFolderPath, workflowLibraryChildren, workflowLibraryItem, workflowLibraryMoveError } from "../shared/workflow-library.mjs";
import { moduleFields, resolveWorkflowModules } from "../shared/workflow-modules.mjs";
import { agentStatus, agentStatusText, canCallAgent, isConnectedAgent } from "../shared/agents.mjs";
import { orderedTraceIds, renderTerminal, traceIdsForNode, traceOutcome, traceSession } from "./run-inspector.js";
import { confirmAction } from "./dialog.js";
import { confirmHistoryCleanup, historyCleanupMessage } from "./history-cleanup.js";
import { renderRunRow } from "./run-row.js";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { python } from "@codemirror/lang-python";
import { syntaxHighlighting, defaultHighlightStyle } from "@codemirror/language";
import { createWorkflow, validateWorkflow, generateWorkflowCode, nodeCode, messagesField, withApprovalComments, NODE_TYPES, FIELD_TYPES, OPERATORS } from "../shared/workflows.mjs";
import { tools, toolEnabled, routerTools } from "../shared/tools.mjs";
import { workspaceAccessLabels } from "../shared/workspace-access.mjs";
import { fillWorkspaceDirectory } from "./workspaces.js";
import { showWorkflowPackageInbox } from "./workflow-package-ui.js";

export function createPlatformUI({ call, escape: e, icon, toast, getView, navigate, nativeRefresh }) {
  const $ = selector => document.querySelector(selector);
  let data = null, runtime = null, workflow = null, base = null, selectedId = null;
  let tab = "graph", selected = null, drawer = null, codeEditor = null, expandedAgent = null;
  let zoom = 1, drag = null, linking = null, connecting = null, dirty = false, saveTimer, saving = Promise.resolve();
  let fitOnOpen = false;
  let selectedNodes = new Set(), selectedEdges = new Set(), marquee = null;
  const editUndo = new WorkflowUndo();
  const modelLists = new Map();
  let pendingAgentToggle = null;
  let showUnconnectedAgents = false;
  let activeRun = null, runDetail = null, loading = false, readEpoch = 0, deleting = false;
  let monitorEpoch = 0;
  let monitoring = false, autoFollow = true, awaitedNative = null, watchLoading = false, checkpointData = { checkpoints: [] }, checkpointSelected = null, checkpointError = "";
  let runModulePath = [];
  let runInspectorTab = "trace";
  let workflowActionBusy = false;
  let pendingWorkflowToggle = null;
  let sidebarRename = null, renamePending = Promise.resolve(), sidebarSignature = "", sidebarNode = null;
  let closedFolders = new Set();
  try { closedFolders = new Set(JSON.parse(localStorage.getItem("autoloop.closed-workflow-folders") || "[]")); } catch {}
  const localKey = "autoloop.workflow-drafts.v2";
  let workflowDrafts = {};
  try {
    const saved = JSON.parse(localStorage.getItem(localKey) || "{}");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) workflowDrafts = saved;
    const legacy = JSON.parse(localStorage.getItem("autoloop.workflow-draft.v1") || "null");
    if (legacy?.workflow?.id) { workflowDrafts[legacy.workflow.id] ||= legacy; localStorage.setItem(localKey, JSON.stringify(workflowDrafts)); localStorage.removeItem("autoloop.workflow-draft.v1"); }
  } catch {}
  const localSettings = "autoloop.settings-drafts.v2";
  const legacySettings = "autoloop.settings-draft.v1";
  let settingsDrafts = {};
  const settingsKey = (kind, input) => kind === "external" ? `external:${input.id}` : "router";
  try {
    const saved = JSON.parse(localStorage.getItem(localSettings) || "{}");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) settingsDrafts = saved;
    const legacy = JSON.parse(localStorage.getItem(legacySettings) || "null");
    if (legacy?.input && ["router", "external"].includes(legacy.kind)) {
      const key = settingsKey(legacy.kind, legacy.input);
      settingsDrafts[key] ||= legacy;
      localStorage.setItem(localSettings, JSON.stringify(settingsDrafts));
      localStorage.removeItem(legacySettings);
    }
  } catch {}
  const settingsFor = (kind, id) => settingsDrafts[kind === "external" ? `external:${id}` : "router"];
  function storeSettings() { localStorage.setItem(localSettings, JSON.stringify(settingsDrafts)); }
  function settingsStatus(record, message, error) {
    if ((record.kind === "router" && getView() === "scheduler") || (record.kind === "external" && getView() === "agents" && (!expandedAgent || expandedAgent === record.input.id))) {
      status(error || message, Boolean(error)); if (error && $("#platform-save-state")) $("#platform-save-state").title = error;
    }
  }
  const knownViews = ["agents", "workflows", "scheduler"];
  const detectedAgents = snapshot => (snapshot?.agents || []).filter(agent => agentStatus(agent).discovered);
  const connected = () => (data?.agents || []).filter(isConnectedAgent);
  const agentOptions = current => connected().map(agent => `<option value="${e(agent.id)}" ${agent.id === current ? "selected" : ""}>${e(agent.name)}</option>`).join("");
  const stateOptions = current => (workflow?.fields || []).map(field => `<option value="${e(field.name)}" ${field.name === current ? "selected" : ""}>${e(field.name)} · ${e(FIELD_TYPES[field.type])}</option>`).join("");
  const labels = { agents: "Agent", workflows: "工作流", scheduler: "Agent" };
  function status(message, error = false) { const label = $("#platform-save-state"); if (label) { label.hidden = !error; label.textContent = message; label.title = message; label.classList.toggle("error", error); } }
  async function act(work) { try { return await work(); } catch (error) { status(error.message, true); toast(error.message, true); } }
  function disposeEditor() { codeEditor?.destroy(); codeEditor = null; }
  function entry() { return data?.workflows.find(item => item.id === selectedId); }
  function resolvedDraft() {
    return resolveWorkflowModules(workflow, data?.workflows || []);
  }
  async function load() { data = await call("getPlatform"); return data; }
  async function flush({ allowDraft = false, force = false } = {}) {
    if (sidebarRename) sidebarRename.commit();
    await renamePending;
    clearTimeout(saveTimer);
    if (dirty && workflow) remember();
    storeSettings();
    await saving;
    if (!force && !autoSaveEnabled()) return;
    if (dirty && workflow && (!force || getView() === "workflows")) {
      try { await saveWorkflow(); }
      catch (error) { if (!allowDraft) throw error; status("草稿已保留，尚未同步"); }
    }
    if (!force) await saveSettings();
    else if (getView() === "scheduler") await saveSettings(record => record.kind === "router");
    else if (getView() === "agents") await saveSettings(record => record.kind === "external" && (!expandedAgent || record.input.id === expandedAgent));
  }
  function storeWorkflowDrafts() { localStorage.setItem(localKey, JSON.stringify(workflowDrafts)); }
  function remember() { if (workflow) workflowDrafts[workflow.id] = { workflow: structuredClone(workflow), base: structuredClone(base), updatedAt: Date.now() }; storeWorkflowDrafts(); }
  function change({ record = true } = {}) {
    workflow = withApprovalComments(workflow);
    if (record) {
      const input = document.activeElement;
      const typing = input?.matches("input:not([type=checkbox]):not([type=radio]), textarea, [contenteditable=true]");
      editUndo.record(workflow, { group: typing ? `${tab}:${drawer?.id || ""}:${input.id || input.dataset.field || input.className}` : null });
    }
    dirty = true; remember(); status("草稿已保存");
    clearTimeout(saveTimer); if (autoSaveEnabled()) saveTimer = setTimeout(() => { act(saveWorkflow); }, 650);
    renderIssues(); if (tab === "graph") drawGraph();
  }
  function cancelGraphGesture() {
    if (drag?.moved) {
      workflow = drag.before;
      if (drawer?.type === "edge") drawer.edge = workflow.edges.find(edge => edge.id === drawer.edge.id);
    }
    if (marquee) selectedNodes = marquee.previous;
    drag = null; marquee = null; linking = null; connecting = null; drawGraph();
    if (dirty && autoSaveEnabled()) saveTimer = setTimeout(() => act(saveWorkflow), 650);
  }
  function undo() {
    const focused = document.activeElement;
    if (getView() !== "workflows" || !workflow || !selectedId || monitoring || $(".app-confirm[open]") || focused?.closest("input:not([type=checkbox]):not([type=radio]), textarea, [contenteditable=true], .cm-editor")) return false;
    if (loading || deleting || workflowActionBusy) return true;
    if (drag || marquee || linking) {
      cancelGraphGesture();
      return true;
    }
    const restored = editUndo.undo(workflow.id); if (!restored) return true;
    workflow = restored;
    const ids = new Set(["__start__", "__end__", ...workflow.nodes.map(node => node.id)]);
    selectedNodes = new Set([...selectedNodes].filter(id => ids.has(id)));
    selectedEdges = new Set(workflow.edges.filter(edge => selectedEdges.has(edge.id)).map(edge => edge.id));
    if (!ids.has(selected)) selected = null;
    if (drawer?.type === "node" && !workflow.nodes.some(node => node.id === drawer.id)) drawer = null;
    if (drawer?.type === "edge") { const edge = workflow.edges.find(edge => edge.id === drawer.edge.id); drawer = edge ? { ...drawer, edge } : null; }
    change({ record: false }); renderWorkflow();
    $("#graph-canvas")?.focus({ preventScroll: true });
    return true;
  }
  document.addEventListener("focusin", () => editUndo.breakGroup(workflow?.id));
  function saveWorkflow() {
    const operation = saving.then(async () => {
      if (!dirty || !workflow) return;
      const sent = structuredClone(workflow), expected = JSON.stringify(base);
      status("保存中…");
      const fresh = await call("getPlatform");
      const current = fresh.workflows.find(item => item.id === sent.id)?.draft ?? null;
      if (JSON.stringify(current) !== expected && JSON.stringify(current) !== JSON.stringify(sent)) throw new Error("工作流已被其他窗口修改，本地草稿已保留");
      data = await call("saveWorkflow", { revision: fresh.revision, workflow: sent });
      base = structuredClone(sent);
      dirty = JSON.stringify(workflow) !== JSON.stringify(sent);
      if (dirty) remember(); else { delete workflowDrafts[sent.id]; storeWorkflowDrafts(); }
      status(dirty ? "草稿已保存" : "已自动保存");
      if (getView() === "workflows") { sidebar("workflows"); renderIssues(); }
    });
    saving = operation.catch(() => {}); return operation;
  }
  function saveSettings(include = () => true) {
    const operation = saving.then(async () => {
      for (const [key, record] of Object.entries(settingsDrafts)) {
        if (!record?.input || !include(record)) continue;
        const sent = structuredClone(record);
        try {
          const fresh = await call("getPlatform");
          if (sent.kind === "router" && sent.input.mode === "agent" && !fresh.agents.some(agent => agent.id === sent.input.agentId && isConnectedAgent(agent))) throw new Error("选择调度 Agent 后生效");
          const input = { ...sent.input, revision: fresh.revision };
          if (sent.kind === "external") delete input.access;
          data = await call(sent.kind === "external" ? "saveExternal" : "saveRouter", input);
          if (JSON.stringify(settingsDrafts[key]?.input) === JSON.stringify(sent.input)) delete settingsDrafts[key];
          storeSettings(); settingsStatus(sent, "已自动保存");
          if (sent.kind === "external" && sent.input.model !== data.agents.find(agent => agent.id === sent.input.id)?.model)
            void loadAgentModels(sent.input.id, true);
        } catch (error) {
          if (JSON.stringify(settingsDrafts[key]?.input) === JSON.stringify(sent.input)) settingsDrafts[key].error = error.message;
          storeSettings(); settingsStatus(sent, "草稿已保留，未生效", error.message);
        }
      }
    });
    saving = operation.catch(() => {}); return operation;
  }
  function saveControls() { return `<span id="platform-save-state" class="save-status" hidden></span>${autoSaveEnabled() ? "" : '<button class="button" id="save-platform">保存</button>'}`; }
  function bindManualSave() { if ($("#save-platform")) $("#save-platform").onclick = () => act(() => flush({ force: true })); }
  async function saveStoredWorkflow(id) {
    const record = workflowDrafts[id]; if (!record) return;
    const fresh = await call("getPlatform"), current = fresh.workflows.find(item => item.id === id)?.draft;
    if (JSON.stringify(current) !== JSON.stringify(record.base) && JSON.stringify(current) !== JSON.stringify(record.workflow)) throw new Error("工作流已被其他窗口修改，本地草稿已保留");
    data = await call("saveWorkflow", { revision: fresh.revision, workflow: record.workflow });
    delete workflowDrafts[id]; storeWorkflowDrafts();
  }
  function preferencesChanged() {
    clearTimeout(saveTimer);
    if (autoSaveEnabled()) saveTimer = setTimeout(() => act(async () => { if (dirty && workflow) await saveWorkflow(); await saveSettings(); }), 650);
  }
  function settingsChanged(kind, input) {
    const record = { kind, input }; settingsDrafts[settingsKey(kind, input)] = record; storeSettings();
    status("草稿已保存"); clearTimeout(saveTimer); if (autoSaveEnabled()) saveTimer = setTimeout(() => { act(saveSettings); }, 650);
  }
  async function selectWorkflow(id) {
    await flush();
    if (getView() !== "workflows") return;
    disposeEditor();
    selectedId = id; workflow = structuredClone(data.workflows.find(item => item.id === id)?.draft || null); base = structuredClone(workflow);
    const current = data.workflows.find(item => item.id === id);
    dirty = isWorkflowEnabled(current) && hasWorkflowChanges(current) && !current.errors?.length;
    const local = workflowDrafts[id]; if (local?.workflow) { workflow = structuredClone(local.workflow); base = structuredClone(local.base); dirty = true; }
    workflow = withApprovalComments(workflow);
    base = withApprovalComments(base);
    fitOnOpen = true;
    if (dirty) { remember(); if (autoSaveEnabled()) saveTimer = setTimeout(() => act(saveWorkflow), 650); }
    editUndo.bind(workflow);
    monitorEpoch++;
    runModulePath = [];
    selectedNodes.clear(); selectedEdges.clear(); drag = null; marquee = null; linking = null;
    tab = "graph"; selected = null; drawer = null; activeRun = null; runDetail = null; monitoring = false; autoFollow = true; awaitedNative = null; checkpointData = { checkpoints: [] }; checkpointSelected = null; checkpointError = "";
    renderWorkflow(); sidebar("workflows"); await syncRun();
  }
  async function addWorkflow() {
    await flush();
    const preset = $("#workflow-preset")?.value || "single";
    const created = createWorkflow(connected()[0]?.id || "", preset);
    const count = data.workflows.length + 1; created.name = `工作流 ${count}`;
    data = await call("saveWorkflow", { revision: data.revision, workflow: created });
    await selectWorkflow(created.id);
  }
  function workflowTree(query) {
    function branch(parentId) {
      return workflowLibraryChildren(data, parentId).map(({ kind, item }) => {
        if (kind === "workflow") {
          const name = item.draft.name;
          if (query && ![name, workflowFolderPath(data.workflowFolders, parentId)].some(text => text.toLowerCase().includes(query))) return "";
          const picked = selectedId === item.id ? "selected" : "";
          return `<div class="sidebar-flow-row ${picked}" data-parent-folder="${e(parentId)}" data-flow-row="${e(item.id)}"><button class="list-item ${picked}" data-flow="${e(item.id)}" data-workflow-drag="workflow">${icon("workflow")}<span class="item-title">${e(name)}</span></button><button class="sidebar-more" data-flow-menu="${e(item.id)}" aria-label="${e(name)}的更多操作" title="更多操作" aria-haspopup="menu" aria-expanded="false" ${workflowActionBusy || deleting ? "disabled" : ""}>⋯</button></div>`;
        }
        const { id, name } = item;
        const contents = branch(id);
        if (query && !contents && !name.toLowerCase().includes(query)) return "";
        const expand = Boolean(query) || !closedFolders.has(id);
        return `<section class="workflow-library-folder">
          <div class="workflow-folder-row" data-parent-folder="${e(parentId)}" data-drop-folder="${e(id)}"><button class="list-item" data-folder-toggle="${e(id)}" data-workflow-drag="folder" aria-expanded="${expand}">${icon("chevron")}${icon("folder")}<span class="item-title">${e(name)}</span></button><button class="sidebar-more" data-folder-menu="${e(id)}" aria-label="${e(name)}的文件夹操作" aria-haspopup="menu" aria-expanded="false">⋯</button></div>
          <div class="workflow-folder-items" ${expand ? "" : "hidden"}>${contents}</div>
        </section>`;
      }).join("");
    }
    return (data && branch("")) ||
      '<div class="list-placeholder">没有匹配项</div>';
  }
  async function organize(input) {
    await saving;
    const fresh = await call("getPlatform");
    data = await call("organizeWorkflows", { revision: fresh.revision, ...input });
    sidebar("workflows");
  }
  function folderForm(title, label, field) {
    return new Promise(resolve => {
      const dialog = document.createElement("dialog");
      dialog.className = "app-confirm";
      dialog.setAttribute("aria-label", title);
      dialog.innerHTML = `<form method="dialog"><div class="confirm-heading"><h2>${e(title)}</h2></div><div class="form-field"><label for="organize-value">${e(label)}</label>${field}</div><div class="confirm-actions"><button class="button" value="cancel" formnovalidate>取消</button><button class="button primary" value="save">保存</button></div></form>`;
      dialog.addEventListener("close", () => {
        const value = dialog.returnValue === "save" ? dialog.querySelector("#organize-value").value : null;
        dialog.remove();
        resolve(value);
      }, { once: true });
      document.body.append(dialog);
      dialog.showModal();
    });
  }
  async function editFolder(action, folder) {
    const name = await folderForm(action === "rename" ? "重命名文件夹" : "新建文件夹", "文件夹名称",
      `<input id="organize-value" maxlength="60" value="${e(action === "rename" ? folder.name : "")}" required autofocus>`);
    if (name !== null) await organize({ action, ...(action === "rename" ? { id: folder.id } : { parentId: folder?.id || "" }), name });
  }
  function showFolderMenu(button) {
    const id = button.dataset.folderMenu;
    const folder = data?.workflowFolders?.find(item => item.id === id);
    if (!folder) return;
    openContextMenu({ anchor: () => $("#item-list").querySelector(`[data-folder-menu="${CSS.escape(id)}"]`), label: "文件夹操作", items: [
      { id: "create-folder", label: "新建文件夹", action: () => editFolder("create", folder) },
      { id: "rename-folder", label: "重命名文件夹", action: () => editFolder("rename", folder) },
      { id: "delete-folder", label: "删除空文件夹", danger: true, action: () => organize({ action: "delete", id }) },
    ], onError: error => toast(error.message, true) });
  }
  async function moveWorkflow(item) {
    const folders = data.workflowFolders || [];
    const options = folders.map(folder => `<option value="${e(folder.id)}" ${item.folderId === folder.id ? "selected" : ""}>${e(workflowFolderPath(folders, folder.id))}</option>`).join("");
    const folderId = await folderForm("移动工作流", "目标文件夹", `<select id="organize-value" autofocus><option value="">工作流列表根目录</option>${options}</select>`);
    if (folderId === null) return;
    await moveLibraryItem({ kind: "workflow", id: item.id }, { folderId });
  }
  async function moveLibraryItem({ kind, id }, { folderId, anchor, placement }) {
    const change = kind === "folder" ? { action: "move-folder", id, parentId: folderId } : { action: "move", id, folderId };
    await organize({ ...change, anchor, placement });
    const folders = data.workflowFolders || [];
    const visited = new Set();
    let folder = folders.find(entry => entry.id === folderId);
    while (folder && !visited.has(folder.id)) {
      visited.add(folder.id);
      closedFolders.delete(folder.id);
      folder = folders.find(entry => entry.id === folder.parentId);
    }
    refreshFolders();
  }
  function refreshFolders() {
    localStorage.setItem("autoloop.closed-workflow-folders", JSON.stringify([...closedFolders]));
    sidebar("workflows");
  }
  function canMoveLibraryItem(source, target) {
    const item = workflowLibraryItem(data, source);
    return item && (target.anchor || (item.parentId ?? item.folderId) !== target.folderId) &&
      !workflowLibraryMoveError(data, source, target);
  }
  function sidebar(view) {
    if (getView() !== view || !knownViews.includes(view)) return false;
    $("#list-label").textContent = view === "workflows" ? "工作流列表" : ["agents", "scheduler"].includes(view) ? "本机 Agent" : "";
    $("#add-item").hidden = view !== "workflows";
    $("#search").placeholder = view === "workflows" ? "搜索工作流" : "搜索 Agent";
    $(".search-wrap").hidden = view === "scheduler";
    const query = $("#search").value.toLowerCase();
    if (view === "workflows") {
      const list = $("#item-list");
      if (sidebarRename && list.contains(sidebarRename.input)) return true;
      const signature = JSON.stringify([selectedId, query, workflowActionBusy, deleting, [...closedFolders], data?.workflowFolders, (data?.workflows || []).map(item => [item.id, item.draft.name, item.folderId, item.libraryOrder, isWorkflowEnabled(item)])]);
      if (signature === sidebarSignature && list.firstChild === sidebarNode) return true;
      list.innerHTML = workflowTree(query);
      sidebarSignature = signature; sidebarNode = list.firstChild;
      list.querySelectorAll("[data-folder-toggle]").forEach(button => button.onclick = () => {
        const id = button.dataset.folderToggle;
        if (closedFolders.has(id)) closedFolders.delete(id); else closedFolders.add(id);
        refreshFolders();
        list.querySelector(`[data-folder-toggle="${CSS.escape(id)}"]`)?.focus();
      });
      list.querySelectorAll("[data-folder-menu]").forEach(button => button.onclick = () => showFolderMenu(button));
      list.querySelectorAll("[data-flow]").forEach(button => button.onclick = () => { closeContextMenu(); act(() => selectWorkflow(button.dataset.flow)); });
      list.querySelectorAll("[data-flow-menu]").forEach(button => button.onclick = () => showWorkflowMenu(button.dataset.flowMenu));
      list.querySelectorAll("[data-flow-row]").forEach(row => {
        row.oncontextmenu = event => { if (event.target.closest("input")) return; event.preventDefault(); showWorkflowMenu(row.dataset.flowRow, { x: event.clientX, y: event.clientY }); };
        row.onkeydown = event => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); showWorkflowMenu(row.dataset.flowRow); } };
      });
    } else if (["agents", "scheduler"].includes(view)) {
      $("#item-list").innerHTML = detectedAgents(data).filter(agent => agent.name.toLowerCase().includes(query)).map(agent => `<button class="list-item" data-external="${e(agent.id)}">${icon("agent")}<span class="item-title">${e(agent.name)}</span><span class="connection-dot ${isConnectedAgent(agent) ? "online" : ""}"></span></button>`).join("");
      $("#item-list").querySelectorAll("[data-external]").forEach(button => button.onclick = () => {
        expandedAgent = button.dataset.external;
        if (!isConnectedAgent(data.agents.find(agent => agent.id === expandedAgent))) showUnconnectedAgents = true;
        if (getView() === "scheduler") navigate("agents"); else renderAgents(true);
      });
    } else $("#item-list").innerHTML = '<div class="list-placeholder">Autoloop 触发与排队<br>调度 Agent 选择工作流<br>LangGraph 执行节点</div>';
    return true;
  }
  async function mount(view) {
    disposeEditor(); loading = true;
    $("#status-left").textContent = "";
    $("#content").classList.toggle("platform-view", view === "workflows" && Boolean(selectedId));
    $("#document-title").textContent = labels[view];
    setPageContent('<div class="platform-loading">正在读取本机配置…</div>');
    try {
      await load();
      if (getView() !== view) return;
      if (!runtime) runtime = await call("runtimeStatus");
      if (getView() !== view) return;
      if (view === "agents") renderAgents(true);
      if (view === "scheduler") renderRouter();
      if (view === "workflows") {
        if (!selectedId) { const id = Object.keys(workflowDrafts).sort((a,b) => (workflowDrafts[b].updatedAt || 0) - (workflowDrafts[a].updatedAt || 0)).find(id => data.workflows.some(item => item.id === id)); if (id) selectedId = id; }
        if (selectedId && data.workflows.some(item => item.id === selectedId)) await selectWorkflow(selectedId);
        else renderOverview();
      }
      sidebar(view);
    } catch (error) {
      if (getView() === view) setPageContent(`<div class="platform-loading">${e(error.message)}</div>`);
    }
    finally { loading = false; }
  }
  const grip = () => '<svg viewBox="0 0 12 18" aria-hidden="true"><g fill="currentColor" stroke="none"><circle cx="4" cy="5" r="1"/><circle cx="8" cy="5" r="1"/><circle cx="4" cy="9" r="1"/><circle cx="8" cy="9" r="1"/><circle cx="4" cy="13" r="1"/><circle cx="8" cy="13" r="1"/></g></svg>';
  async function saveAgentOrder(ids, focus) {
    const reordered = new Set(ids);
    const previous = data.agents.filter(agent => reordered.has(agent.id));
    if (previous.every((agent, index) => agent.id === ids[index])) return;
    try {
      await flush({ allowDraft: true });
      const fresh = await call("getPlatform");
      const visibleIds = new Set(detectedAgents(fresh).map(agent => agent.id));
      if (ids.some(id => !visibleIds.has(id))) { data = fresh; return; }
      let index = 0;
      const fullOrder = fresh.agents.map(agent => reordered.has(agent.id) ? ids[index++] : agent.id);
      data = await call("reorderAgents", { revision: fresh.revision, ids: fullOrder });
    } finally {
      if (getView() === "agents") {
        renderAgents(); sidebar("agents");
        if (focus) $(`[data-drag-agent="${focus}"]`)?.focus();
      }
    }
  }
  function bindAgentSorting(list) {
    const rowIds = () => [...list.children].map(row => row.dataset.agentId);
    let moving = null;
    list.onpointerdown = event => {
      const handle = event.target.closest("[data-drag-agent]");
      if (!handle || event.button !== 0) return;
      moving = { startY: event.clientY, moved: false, row: handle.closest("[data-agent-id]") };
      list.setPointerCapture(event.pointerId); event.preventDefault();
    };
    list.onpointermove = event => {
        if (!moving || Math.abs(event.clientY - moving.startY) < 4 && !moving.moved) return;
        moving.moved = true;
        const row = moving.row; row.classList.add("agent-moving");
        const target = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-agent-id]");
        if (target && target !== row && target.parentElement === list) {
          const box = target.getBoundingClientRect();
          list.insertBefore(row, event.clientY < box.top + box.height / 2 ? target : target.nextSibling);
        }
        const box = $("#content").getBoundingClientRect();
        if (event.clientY > box.bottom - 40) $("#content").scrollTop += 15;
        else if (event.clientY < box.top + 40) $("#content").scrollTop -= 15;
    };
    list.onpointerup = () => {
      const finished = moving; moving = null;
      finished?.row.classList.remove("agent-moving");
      if (finished?.moved) act(() => saveAgentOrder(rowIds()));
    };
    list.onpointercancel = () => { if (moving) { moving = null; renderAgents(); } };
    list.onlostpointercapture = () => { if (moving) { moving = null; renderAgents(); } };
    list.querySelectorAll("[data-drag-agent]").forEach(handle => {
      handle.onkeydown = event => {
        if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault();
        const ids = rowIds(), from = ids.indexOf(handle.dataset.dragAgent), to = from + (event.key === "ArrowUp" ? -1 : 1);
        if (to < 0 || to >= ids.length) return;
        [ids[from], ids[to]] = [ids[to], ids[from]];
        act(() => saveAgentOrder(ids, handle.dataset.dragAgent));
      };
    });
  }
  function agentTabs(active) {
    return `<div class="agent-tabs" role="tablist" aria-label="Agent 设置"><button role="tab" data-agent-tab="agents" aria-selected="${active === "agents"}">本机接入</button><button role="tab" data-agent-tab="scheduler" aria-selected="${active === "scheduler"}">调度设置</button></div>`;
  }
  function bindAgentTabs() {
    $("#content").querySelectorAll("[data-agent-tab]").forEach(button => button.onclick = () => navigate(button.dataset.agentTab));
  }
  function modelOptions(id, value = "") {
    const list = modelLists.get(id)?.models || [];
    return '<option value="">沿用默认模型</option>' + list.map(model => `<option value="${e(model.id)}" ${model.id === value ? "selected" : ""}>${e(model.label)}</option>`).join("");
  }
  function selectedAgentModel(id) {
    return settingsFor("external", id)?.input.model ?? data.agents.find(agent => agent.id === id)?.model ?? "";
  }
  function modelCountText(id) {
    const list = modelLists.get(id);
    if (!list || (list.loading && !list.models)) return "正在读取模型…";
    const count = list.models?.length || 0;
    if (list.error) return count ? `已读取 ${count} 个本机模型（部分）` : "暂未读取到模型";
    return `${count} 个本机模型`;
  }
  function updateModelUI(id) {
    if (getView() !== "agents") return;
    const summary = $(`[data-agent-model-count="${CSS.escape(id)}"]`);
    if (summary) summary.textContent = modelCountText(id);
    const select = $("#external-model"); if (select?.dataset.modelAgent !== id) return;
    const list = modelLists.get(id), value = selectedAgentModel(id);
    select.innerHTML = modelOptions(id, value); select.disabled = Boolean(list?.loading);
    const help = $("#external-model-help");
    const removed = Boolean(value && list?.hasConfiguration && !select.value);
    help.textContent = list?.loading ? "正在读取模型…" : list?.error ||
      (removed ? "原模型已不在本机列表中，将沿用默认模型。" : list?.models?.length ? "" : "未读取到本机模型");
    help.hidden = !help.textContent;
  }
  async function loadAgentModels(id, refresh) {
    const previous = modelLists.get(id);
    if (previous && (!refresh || previous.loading)) return;
    const list = { ...previous, loading: true }; modelLists.set(id, list); updateModelUI(id);
    try { Object.assign(list, await call("agentModels", { id })); }
    catch { Object.assign(list, { models: [], hasConfiguration: false, error: "模型列表读取失败" }); }
    finally { list.loading = false; updateModelUI(id); }
  }
  async function toggleAgent(button) {
    if (pendingAgentToggle) return;
    const id = button.dataset.connectAgent;
    const enabled = !data.agents.find(agent => agent.id === id).enabled;
    const restoreFocus = document.activeElement === button;
    const page = $("#content");
    pendingAgentToggle = id;
    button.setAttribute("aria-busy", "true");
    page.querySelectorAll("[data-connect-agent]").forEach(toggle => { toggle.disabled = true; });
    try {
      await flush();
      const fresh = await call("getPlatform");
      const agent = settingsFor("external", id)?.input || fresh.agents.find(agent => agent.id === id);
      data = await call("saveExternal", { revision: fresh.revision, ...agent, access: undefined, enabled, model: agent.model || "" });
      delete settingsDrafts[`external:${id}`]; storeSettings();
    } finally {
      pendingAgentToggle = null;
      if (getView() === "agents" && !loading) {
        renderAgents(); sidebar("agents");
        if (restoreFocus) {
          const toggle = $(`[data-connect-agent="${CSS.escape(id)}"]`);
          if (toggle && !toggle.closest(".unconnected-agents:not([open])")) toggle.focus();
          else $(".unconnected-agents > summary")?.focus();
        }
      }
    }
    await nativeRefresh();
  }
  function renderAgents(refreshModels = false) {
    $("#content").classList.remove("platform-view");
    $("#document-title").textContent = "本机 Agent 接入";
    $("#toolbar-actions").innerHTML = saveControls();
    const agents = detectedAgents(data);
    const expandedEntry = agents.find(agent => agent.id === expandedAgent);
    if (!expandedEntry) expandedAgent = null;
    const agentRow = agent => {
      const expanded = expandedAgent === agent.id;
      const draft = settingsFor("external", agent.id)?.input || agent;
      const state = agentStatus(agent);
      const connection = state.connected ? "已接入" : agent.enabled ? "未接入（启动入口不可用）" : "未接入";
      return `<section class="external-item ${expanded ? "expanded" : ""}" data-agent-id="${e(agent.id)}">
        <div class="external-row">
          <button class="agent-drag-handle" data-drag-agent="${e(agent.id)}" aria-label="拖动排序 ${e(agent.name)}" title="拖动排序 · 上下方向键调整">${grip()}</button>
          <button class="external-expand" data-expand-agent="${e(agent.id)}" aria-expanded="${expanded}">
            <span class="external-mark ${e(agent.id)}">${e(agent.abbreviation)}</span>
            <span class="external-copy">
              <span class="external-name">${e(agent.name)} <span class="external-version">${e(agent.version || "")}${agent.sourceLabel ? ` · ${e(agent.sourceLabel)}` : ""}</span></span>
              <span class="external-status"><span class="connection-dot ${state.connected ? "online" : ""}" aria-hidden="true"></span>${connection} · <span data-agent-model-count="${e(agent.id)}">${modelCountText(agent.id)}</span></span>
            </span>${icon("chevron")}
          </button>
          <button type="button" class="connection-switch" role="switch" aria-label="启用 ${e(agent.name)} 接入" aria-checked="${Boolean(agent.enabled)}" title="${e(agent.enabled ? "取消接入" : state.callable ? "接入" : agent.error || "启动入口不可用")}" data-connect-agent="${e(agent.id)}" ${pendingAgentToggle === agent.id ? 'aria-busy="true"' : ""} ${pendingAgentToggle || (!state.callable && !agent.enabled) ? "disabled" : ""}><span aria-hidden="true"></span></button>
        </div>${expanded ? `<div class="external-settings" data-agent-settings="${e(agent.id)}"><p class="agent-readiness">${e(agent.error || agentStatusText(agent))}</p>${(agent.evidence || []).length ? `<details class="agent-evidence"><summary>发现依据</summary>${agent.evidence.map(item => `<div><span>${e(item.label)}</span><code>${e(item.path)}</code></div>`).join("")}</details>` : ""}<div class="form-field"><label>CLI 启动文件</label><div class="input-action"><input id="external-program" value="${e(draft.program || "")}" placeholder="选择本机 CLI 文件"><button class="button" id="external-browse">浏览</button></div></div><div class="form-field"><label for="external-timeout">单次执行上限（分钟）</label><input id="external-timeout" type="number" min="1" max="180" value="${e(draft.timeout)}"></div><div class="form-field"><label for="external-model">模型</label><select id="external-model" data-model-agent="${e(agent.id)}">${modelOptions(agent.id, draft.model)}</select><div class="help" id="external-model-help" hidden></div></div></div>` : ""}</section>`;
    };
    const active = agents.filter(isConnectedAgent);
    const inactive = agents.filter(agent => !isConnectedAgent(agent));
    const agentList = group => `<div class="external-list" data-agent-list>${group.map(agentRow).join("")}</div>`;
    const connectedList = active.length ? agentList(active)
      : `<p class="agent-list-empty">${inactive.length ? "暂无已接入的 Agent" : "暂未检测到本机 Agent"}</p>`;
    const unconnectedList = inactive.length ? `<details class="unconnected-agents" ${showUnconnectedAgents ? "open" : ""}>
      <summary>未接入 <span>${inactive.length} 个</span></summary>${agentList(inactive)}
    </details>` : "";
    setPageContent(`<article class="document platform-document"><div class="eyebrow">INTEGRATIONS</div><h1>Agent</h1>${agentTabs("agents")}${connectedList}${unconnectedList}</article>`);
    const unconnected = $(".unconnected-agents");
    if (unconnected) unconnected.ontoggle = () => { if (unconnected.isConnected) showUnconnectedAgents = unconnected.open; };
    bindAgentTabs(); bindManualSave();
    $("#content").querySelectorAll("[data-expand-agent]").forEach(button => button.onclick = () => act(async () => { await flush(); expandedAgent = expandedAgent === button.dataset.expandAgent ? null : button.dataset.expandAgent; renderAgents(Boolean(expandedAgent)); }));
    $("#content").querySelectorAll("[data-connect-agent]").forEach(button => button.onclick = () => act(() => toggleAgent(button)));
    $("#content").querySelectorAll("[data-agent-list]").forEach(bindAgentSorting);
    if (settingsFor("external", expandedAgent)) status("草稿已保留，未生效");
    if (expandedEntry) {
      const agent = expandedEntry;
      const capture = event => {
        const select = $("#external-model"), list = modelLists.get(agent.id);
        const preserve = event?.target !== select && (select.disabled || list?.error || !list?.hasConfiguration);
        const model = preserve ? selectedAgentModel(agent.id) : select.value;
        settingsChanged("external", { id: agent.id, enabled: agent.enabled, program: $("#external-program").value, timeout: $("#external-timeout").value, model });
      };
      $("#content").querySelectorAll(".external-settings input, .external-settings select").forEach(input => input.oninput = capture);
      $("#external-browse").onclick = () => act(async () => { const program = await call("pickAgent"); if (program) { $("#external-program").value = program; capture(); } });
      updateModelUI(expandedAgent);
    }
    agents.forEach(agent => loadAgentModels(agent.id, refreshModels));
  }
  function renderRouter() {
    $("#content").classList.remove("platform-view");
    const router = settingsFor("router")?.input || data.router;
    $("#document-title").textContent = "选择工作流的 Agent";
    $("#toolbar-actions").innerHTML = saveControls();
    setPageContent(`<article class="document platform-document"><div class="eyebrow">DISPATCHER</div><h1>Agent</h1>${agentTabs("scheduler")}<p class="platform-description">Autoloop 负责触发和排队；调度 Agent 根据任务内容，从已启用的工作流中选择一个执行。</p><div class="form-field"><label for="router-mode">分配方式</label><select id="router-mode"><option value="ask">由我选择工作流</option><option value="agent">由调度 Agent 自动选择</option></select></div><div class="form-field"><label for="router-agent">调度 Agent</label><select id="router-agent"><option value="">请选择已接入的 Agent</option>${agentOptions(router.agentId)}</select><div class="help">只允许选择现有工作流，调度调用使用只读权限。</div></div><div class="form-field"><label for="router-instruction">分配要求</label><textarea id="router-instruction" rows="4">${e(router.instruction)}</textarea></div></article>`);
    bindAgentTabs(); bindManualSave();
    $("#router-instruction").parentElement.insertAdjacentHTML("afterend", toolAssignment("调度节点工具", routerTools(router), "data-router-tool"));
    if (settingsFor("router")) status("草稿已保留，未生效");
    $("#router-mode").value = router.mode;
    $("#router-agent").disabled = router.mode !== "agent";
    const update = () => {
      $("#router-agent").disabled = $("#router-mode").value !== "agent";
      settingsChanged("router", { mode: $("#router-mode").value, agentId: $("#router-agent").value, instruction: $("#router-instruction").value, tools: checkedTools("data-router-tool") });
    };
    $("#content").querySelectorAll("input, select, textarea").forEach(input => input.oninput = update);
  }
  function toolAssignment(label, selected, marker) {
    return `<fieldset class="tool-assignment"><legend>${label}</legend><ul>${tools.map(tool =>
      `<li><label><input type="checkbox" ${marker}="${tool.id}" ${selected.includes(tool.id) ? "checked" : ""}><span>${tool.name}${toolEnabled(data, tool.id) ? "" : "（已停用）"}</span></label></li>`
    ).join("")}</ul></fieldset>`;
  }
  function checkedTools(marker) {
    return [...$("#content").querySelectorAll(`[${marker}]:checked`)].map(input => input.getAttribute(marker));
  }
  async function removeWorkflow(id) {
    if (deleting) return;
    const target = data.workflows.find(item => item.id === id); if (!target) return;
    const name = workflow?.id === id ? workflow.name : target.draft.name;
    const { tasks, taskRevision } = await call("workflowDeletionPreview", { id });
    const affected = tasks.length ? `\n以下 ${tasks.length} 个任务会暂停，重新选择工作流后可恢复：\n${tasks.join("、")}` : "";
    if (!await confirmAction({ title: "删除工作流", message: `删除工作流“${name}”？已有运行记录会保留。${affected}`, confirmLabel: tasks.length ? "暂停任务并删除" : "删除", danger: true })) return;
    deleting = true; sidebarBusy(); readEpoch++; clearTimeout(saveTimer);
    try {
      await saving;
      const fresh = await call("getPlatform");
      data = await call("deleteWorkflow", { revision: fresh.revision, id, taskRevision });
      editUndo.remove(id);
      delete workflowDrafts[id]; storeWorkflowDrafts();
      if (selectedId === id) { dirty = false; workflow = null; base = null; selectedId = null; drawer = null; activeRun = null; runDetail = null; disposeEditor(); }
      if (getView() === "workflows") { if (!selectedId) renderOverview(); sidebar("workflows"); }
      toast("工作流已删除");
    } finally {
      deleting = false; sidebarBusy();
      if (autoSaveEnabled() && dirty && workflow) saveTimer = setTimeout(() => act(saveWorkflow), 650);
    }
  }
  function sidebarBusy() {
    document.querySelectorAll("#item-list [data-flow-menu], #content [data-toggle-flow]").forEach(button => {
      button.disabled = workflowActionBusy || deleting;
      if (!button.dataset.toggleFlow) return;
      const pending = pendingWorkflowToggle?.id === button.dataset.toggleFlow;
      const enabled = pending ? pendingWorkflowToggle.enabled : isWorkflowEnabled(data?.workflows.find(item => item.id === button.dataset.toggleFlow));
      button.setAttribute("aria-checked", String(enabled));
      if (pending) button.setAttribute("aria-busy", "true"); else button.removeAttribute("aria-busy");
      button.title = pending ? (enabled ? "正在启用" : "正在关闭") : (enabled ? "关闭" : "启用");
    });
  }
  function showWorkflowMenu(id, point) {
    if (workflowActionBusy || deleting) return;
    const item = data?.workflows.find(item => item.id === id); if (!item) return;
    const trigger = [...$("#item-list").querySelectorAll("[data-flow-menu]")].find(button => button.dataset.flowMenu === id);
    if (!point && trigger?.getAttribute("aria-expanded") === "true") { closeContextMenu(true); return; }
    openContextMenu({
      anchor: () => [...$("#item-list").querySelectorAll("[data-flow-menu]")].find(button => button.dataset.flowMenu === id), point,
      items: [
        { id: "rename", label: "重命名", action: () => renameFromSidebar(id) },
        { id: "toggle", label: isWorkflowEnabled(item) ? "关闭" : "启用", action: () => switchWorkflow(id, !isWorkflowEnabled(item)) },
        { id: "move-workflow", label: "移动到文件夹", action: () => moveWorkflow(item) },
        { id: "export-workflow", label: "导出工作流", action: () => exportWorkflow(id) },
        { id: "delete", label: "删除", danger: true, action: () => removeWorkflow(id) },
      ], onError: error => toast(error.message, true),
    });
  }
  async function exportWorkflow(id) {
    await flush({ force: selectedId === id });
    await saveStoredWorkflow(id);
    if (await call("exportWorkflowPackage", { id })) toast("已导出工作流包");
  }
  function renameFromSidebar(id) {
    if (sidebarRename) sidebarRename.commit();
    const item = data.workflows.find(item => item.id === id);
    const row = [...$("#item-list").querySelectorAll("[data-flow-row]")].find(row => row.dataset.flowRow === id);
    if (!item || !row) return;
    clearTimeout(saveTimer);
    if (dirty && workflow) remember();
    const open = row.querySelector("[data-flow]"), more = row.querySelector("[data-flow-menu]");
    open.hidden = true; more.hidden = true;
    const form = document.createElement("form"), input = document.createElement("input");
    form.className = "sidebar-rename";
    input.setAttribute("aria-label", "工作流新名称"); input.maxLength = 120; input.value = item.draft.name;
    form.append(input); row.prepend(form);
    let finished = false;
    const cleanup = restoreFocus => {
      form.remove(); open.hidden = false; more.hidden = false;
      if (sidebarRename?.input === input) sidebarRename = null;
      if (restoreFocus && more.isConnected) more.focus();
      if (autoSaveEnabled() && dirty && workflow) saveTimer = setTimeout(() => act(saveWorkflow), 650);
    };
    const commit = () => {
      if (finished) return; finished = true;
      const name = input.value.trim();
      if (name === item.draft.name) { cleanup(false); return; }
      input.readOnly = true;
      const pendingSave = saving, previousRename = renamePending;
      renamePending = (async () => {
        try {
          await previousRename; await pendingSave;
          const fresh = await call("getPlatform");
          if (fresh.workflows.find(entry => entry.id === id)?.draft.name !== item.draft.name) throw new Error("名称已被其他窗口修改，请刷新后重试");
          data = await call("renameWorkflow", { revision: fresh.revision, id, name });
          const updated = data.workflows.find(entry => entry.id === id).draft.name;
          editUndo.rename(id, updated);
          if (workflowDrafts[id]) { workflowDrafts[id].workflow.name = updated; workflowDrafts[id].base.name = updated; storeWorkflowDrafts(); }
          if (workflow?.id === id) { workflow.name = updated; if (base) base.name = updated; if (dirty) remember(); if ($("#workflow-name")) $("#workflow-name").value = updated; $("#document-title").textContent = updated; }
          cleanup(false);
          if (getView() === "workflows") { if (!selectedId) renderOverview(); sidebar("workflows"); }
          await nativeRefresh();
        } catch (error) { cleanup(false); toast(error.message, true); }
      })();
    };
    sidebarRename = { id, input, commit };
    form.onsubmit = event => { event.preventDefault(); commit(); };
    input.onblur = commit;
    input.onkeydown = event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finished = true; cleanup(true); } };
    input.focus(); input.select();
  }
  function hasWorkflowChanges(item) {
    if (!item.published) return false;
    const { publishedAt, modules, ...published } = item.published;
    const { modules: _draftModules, ...resolved } = resolveWorkflowModules(item.draft, data.workflows);
    return JSON.stringify(published) !== JSON.stringify(resolved.modulePorts ? withApprovalComments(resolved) : resolved);
  }
  async function switchWorkflow(id, enabled) {
    if (workflowActionBusy || deleting) return;
    workflowActionBusy = true; pendingWorkflowToggle = { id, enabled }; sidebarBusy();
    try {
      await flush({ force: selectedId === null || selectedId === id, allowDraft: true });
      await saveStoredWorkflow(id);
      const fresh = await call("getPlatform");
      data = await call("setWorkflowEnabled", { revision: fresh.revision, id, enabled });
      if (getView() === "workflows") { if (!selectedId) renderOverview(); sidebar("workflows"); }
      await nativeRefresh();
      toast(enabled ? "工作流已启用" : "工作流已关闭");
    } finally { workflowActionBusy = false; pendingWorkflowToggle = null; sidebarBusy(); }
  }
  function editWorkflowName(button) {
    const id = button.dataset.renameFlow, item = data.workflows.find(item => item.id === id);
    const card = button.closest(".workflow-card"), form = card.querySelector(".workflow-rename"), input = form.querySelector("input");
    form.hidden = false; input.value = item.draft.name; input.focus(); input.select();
    let finished = false;
    const cancel = () => { finished = true; form.hidden = true; button.focus(); };
    const save = async () => {
      if (finished) return;
      if (input.value.trim() === item.draft.name) { cancel(); return; }
      finished = true;
      try {
        await flush();
        const fresh = await call("getPlatform");
        if (fresh.workflows.find(entry => entry.id === id)?.draft.name !== item.draft.name) throw new Error("名称已被其他窗口修改，请刷新后重试");
        data = await call("renameWorkflow", { revision: fresh.revision, id, name: input.value });
        editUndo.rename(id, data.workflows.find(item => item.id === id).draft.name);
        if (workflowDrafts[id]) { workflowDrafts[id].workflow.name = data.workflows.find(item => item.id === id).draft.name; workflowDrafts[id].base.name = workflowDrafts[id].workflow.name; storeWorkflowDrafts(); }
        if (getView() === "workflows") {
          if (!selectedId) renderOverview();
          sidebar("workflows");
        }
        await nativeRefresh();
      } catch (error) { finished = false; toast(error.message, true); input.focus(); }
    };
    form.onsubmit = event => { event.preventDefault(); save(); };
    input.onblur = save;
    input.onkeydown = event => { if (event.key === "Escape") { event.preventDefault(); cancel(); } };
    const close = form.querySelector("[data-cancel-rename]");
    close.onpointerdown = event => event.preventDefault(); close.onclick = cancel;
  }
  function renderOverview() {
    if (getView() !== "workflows") return;
    disposeEditor(); selectedId = null; workflow = null;
    $("#content").classList.remove("platform-view"); $("#document-title").textContent = "全部工作流";
    $("#toolbar-actions").innerHTML = "";
    setPageContent(`<article class="document platform-document"><div class="eyebrow">WORKFLOWS</div><h1>工作流</h1><p class="platform-description">用节点描述步骤，用 State 传递数据，用连线决定下一步。</p><div class="workflow-create-row"><select id="workflow-preset" aria-label="工作流模板"><option value="single">单步 Agent 处理</option><option value="review">生成 → 检查</option><option value="approval">处理 → 人工确认</option><option value="code">纯 Python 数据处理</option></select><button class="button" id="create-from-preset">从模板创建</button><button class="button" id="workflow-import">导入工作流</button><span class="runtime-badge ${runtime?.available ? "ready" : ""}">${runtime?.available ? `LangGraph ${e(runtime.version)}` : "LangGraph 未安装"}</span></div><div class="workflow-catalog">${data.workflows.map(item => {
      const enabled = isWorkflowEnabled(item);
      return `<article class="workflow-card" data-flow-card="${e(item.id)}"><button class="workflow-open" data-workflow="${e(item.id)}"><span class="workflow-card-top"><strong>${e(item.draft.name || "未命名工作流")}</strong></span><span class="small-note" title="${e(item.draft.description || "")}">${item.draft.description && item.draft.description !== item.draft.name ? e(item.draft.description) + " · " : ""}${item.draft.nodes.length} 个节点 · ${item.draft.fields.length} 个 State 字段${enabled && item.errors?.length ? " · 修改未生效" : ""}</span></button><form class="workflow-rename" hidden><input aria-label="新名称" maxlength="120"><button class="button" type="submit">保存</button><button class="button subtle" type="button" data-cancel-rename>取消</button></form><div class="workflow-card-actions"><button class="button subtle" data-rename-flow="${e(item.id)}">重命名</button><button class="workflow-switch" role="switch" aria-label="启用工作流 ${e(item.draft.name)}" aria-checked="${enabled}" title="${enabled ? "关闭" : "启用"}" data-toggle-flow="${e(item.id)}"><span aria-hidden="true"></span></button><button class="icon-button workflow-delete" data-delete-flow="${e(item.id)}" aria-label="删除工作流 ${e(item.draft.name)}" title="删除工作流">${icon("trash")}</button></div></article>`;
    }).join("") || '<div class="empty"><h2>创建你的第一个工作流</h2><p>从模板开始，再调整节点和数据字段。</p></div>'}</div></article>`);
    $("#content").querySelectorAll("[data-delete-flow]").forEach(button => button.onclick = () => act(() => removeWorkflow(button.dataset.deleteFlow)));
    $("#content").querySelectorAll("[data-rename-flow]").forEach(button => button.onclick = () => editWorkflowName(button));
    $("#content").querySelectorAll("[data-toggle-flow]").forEach(button => button.onclick = () => act(() => switchWorkflow(button.dataset.toggleFlow, button.getAttribute("aria-checked") !== "true")));
    $("#create-from-preset").onclick = () => act(addWorkflow);
    $("#workflow-import").onclick = () => showWorkflowPackageInbox({
      call, escape: e, toast, openWorkflow: selectWorkflow, changed: syncWorkflowCatalog,
    });
    $("#content").querySelectorAll("[data-workflow]").forEach(button => button.onclick = () => act(() => selectWorkflow(button.dataset.workflow)));
    sidebarBusy();
  }
  async function syncWorkflowCatalog() {
    if (getView() !== "workflows" || selectedId || workflowActionBusy || deleting || sidebarRename ||
        $("#content .workflow-rename:not([hidden])")) return;
    const next = await call("getPlatform");
    if (getView() !== "workflows" || selectedId || workflowActionBusy || deleting || sidebarRename ||
        $("#content .workflow-rename:not([hidden])") || next.revision === data?.revision) return;
    data = next;
    renderOverview();
    sidebar("workflows");
  }
  function renderIssues() {
    const box = $("#flow-issues"); if (!box || !workflow) return;
    const current = entry();
    const savedErrors = current && JSON.stringify(current.draft) === JSON.stringify(workflow) ? current.errors || [] : [];
    const syncErrors = current?.moduleSyncErrors || [];
    const errors = monitoring ? [] : [...new Set([...syncErrors, ...validateWorkflow(resolvedDraft(), data.agents), ...savedErrors])];
    box.hidden = !errors.length;
    const summary = syncErrors.length ? "子流程同步失败，当前继续使用上一个可运行版本"
      : isWorkflowEnabled(current) ? `${errors.length} 项需要完善，当前修改未生效` : `${errors.length} 项需要完善后才能启用`;
    updateMarkup(box, `<details${syncErrors.length ? " open" : ""}><summary>${summary}</summary>${errors.map(error => `<div>${e(error)}</div>`).join("")}</details>`);
  }
  function renderWorkflow() {
    if (getView() !== "workflows") return;
    const oldGraph = $("#workflow-graph");
    const center = oldGraph?._graph === graphWorkflow() ? viewportCenter($("#graph-canvas")) : null;
    disposeEditor();
    if (!workflow) return renderOverview();
    $("#content").classList.add("platform-view");
    $("#document-title").textContent = workflow.name;
    $("#toolbar-actions").innerHTML = saveControls();
    setPageContent(`<section class="flow-workspace"><div class="flow-heading"><button class="icon-button" id="back-workflows" title="全部工作流">${icon("arrow")}</button><input id="workflow-name" value="${e(workflow.name)}" aria-label="工作流名称" maxlength="120"></div><div class="flow-tools"><div class="flow-tabs"><button data-flow-tab="graph" class="${tab === "graph" ? "selected" : ""}">流程图</button><button data-flow-tab="state" class="${tab === "state" ? "selected" : ""}">State 字段</button><button data-flow-tab="runs" class="${tab === "runs" ? "selected" : ""}">执行记录</button><button data-flow-tab="checkpoints" class="${tab === "checkpoints" ? "selected" : ""}">Checkpoint</button></div><div class="flow-tool-actions"><button class="button subtle" id="flow-settings">流程设置</button><button class="button subtle" id="flow-source">代码</button><button class="button primary" id="run-workflow">运行测试</button></div></div><div id="flow-issues" class="flow-issues" hidden></div><div class="flow-body"><div id="flow-primary" class="flow-primary"></div><aside id="flow-drawer" class="flow-drawer" hidden></aside></div></section>`);
    bindManualSave();
    $("#workflow-name").readOnly = monitoring;
    if (monitoring && runDetail?.workflow) $("#workflow-name").value = runDetail.workflow.name;
    $("#flow-settings").disabled = monitoring;
    $("#run-workflow").hidden = monitoring;
    $("#workflow-name").oninput = () => { workflow.name = $("#workflow-name").value; $("#document-title").textContent = workflow.name; change(); };
    $("#back-workflows").onclick = () => act(async () => { await flush(); renderOverview(); sidebar("workflows"); });
    $("#run-workflow").onclick = () => { drawer = { type: "run" }; renderDrawer(); };
    $("#flow-settings").onclick = () => { drawer = { type: "settings" }; renderDrawer(); };
    $("#flow-source").onclick = () => { drawer = { type: "source" }; renderDrawer(); };
    $("#content").querySelectorAll("[data-flow-tab]").forEach(button => button.onclick = () => { tab = button.dataset.flowTab; drawer = null; renderWorkflow(); });
    renderIssues();
    if (tab === "graph") renderGraph(center);
    if (tab === "state") { if (monitoring) updateMarkup($("#flow-primary"), `<div class="state-editor">${stateMarkup(runDetail?.state)}</div>`); else renderFields(); }
    if (tab === "runs") renderRuns();
    if (tab === "checkpoints") { renderCheckpoints(); loadCheckpoints(); }
    renderDrawer(); status(dirty ? "草稿已保存" : "已自动保存");
  }

  const runNames = { routing: "分配中", running: "运行中", waiting: "待确认", done: "已完成", failed: "失败", cancelled: "已停止", queued: "排队中", paused: "已暂停" };
  const runStatus = run => run?.display?.status ?? run?.status ?? run?.state;
  const runIssue = run => run?.display?.error ?? run?.error;
  function runName(run) {
    const status = runStatus(run);
    if (run?.display?.schedulePaused) return pausedScheduleLabel;
    if (runIssue(run) && status === "paused") return "已暂停 · 等待重试";
    if (runIssue(run) && status === "queued") return "等待重试";
    return runNames[status] || status || "排队中";
  }
  function graphWorkflow() {
    if (!monitoring) return workflow;
    return runModulePath.reduce((graph, id) => graph?.modules?.[id], runDetail?.workflow);
  }
  const tracePath = id => [...runModulePath, id].join("/");
  function enterModule(id) {
    if (monitoring) {
      if (!graphWorkflow()?.modules?.[id]) return;
      runModulePath.push(id);
      selected = null;
      drawer = null;
      renderWorkflow();
    } else {
      const node = workflow.nodes.find(node => node.id === id && node.type === "module");
      if (node?.moduleId) void act(() => selectWorkflow(node.moduleId));
    }
  }
  const renderState = createStateView(e, id => data?.agents.find(agent => agent.id === id)?.name);
  const stateMarkup = (value, options = {}) => renderState(value, { fields: graphWorkflow()?.fields || [], ...options });
  function updateMarkup(element, html) {
    if (element._markup === html) return;
    const scroll = element.scrollTop, opened = new Map([...element.querySelectorAll("details[data-disclosure]")].map(item => [item.dataset.disclosure, item.open]));
    element.innerHTML = html; element._markup = html; element.scrollTop = scroll;
    element.querySelectorAll("details[data-disclosure]").forEach(item => { item.open = opened.get(item.dataset.disclosure) || false; });
  }
  function runOptions() { return (data?.runs || []).filter(run => run.workflowId === selectedId).map(run => `<option value="${e(run.id)}" ${activeRun === run.id ? "selected" : ""}>${e(runName(run))} · ${e(new Date(run.createdAt).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }))}</option>`).join(""); }
  function renderWatch() {
    const bar = $("#run-watch"); if (!bar) return;
    const html = `<select id="watch-run" aria-label="查看运行实例"><option value="" ${!monitoring ? "selected" : ""}>编辑草稿</option>${awaitedNative && !activeRun ? `<option value="pending" selected>排队 #${awaitedNative}</option>` : ""}${runOptions()}</select>${monitoring ? `<span class="live-run-status ${e(runStatus(runDetail) || "routing")}">${e(runName(runDetail))}</span><button class="button subtle" id="watch-trace">整轮记录</button><button class="button subtle" id="watch-state">State</button><button class="button subtle" id="watch-checkpoints">Checkpoint</button>` : ""}`;
    if (bar._markup === html) return;
    bar.innerHTML = html; bar._markup = html;
    $("#watch-run").onchange = event => act(() => chooseRun(event.target.value));
    if ($("#watch-trace")) $("#watch-trace").onclick = () => { runInspectorTab = "trace"; selected = null; drawer = { type: "run-all" }; renderDrawer(); drawGraph(); };
    if ($("#watch-state")) $("#watch-state").onclick = () => { drawer = { type: "run-detail" }; renderDrawer(); };
    if ($("#watch-checkpoints")) $("#watch-checkpoints").onclick = () => { tab = "checkpoints"; drawer = null; renderWorkflow(); };
    if (runModulePath.length) {
      bar.insertAdjacentHTML("beforeend", `<button type="button" class="button subtle" id="watch-module-back">${icon("arrow")}返回上层</button><span class="small-note">${e(graphWorkflow()?.name || "")}</span>`);
      $("#watch-module-back").onclick = () => { runModulePath.pop(); selected = null; drawer = null; renderWorkflow(); };
    }
  }
  async function chooseRun(id) {
    const epoch = ++monitorEpoch;
    if (id === "pending") return;
    runModulePath = [];
    selectedNodes.clear(); selectedEdges.clear(); selected = null;
    autoFollow = false; awaitedNative = null; checkpointSelected = null; checkpointData = { checkpoints: [] }; checkpointError = ""; drawer = null;
    if (!id) { monitoring = false; activeRun = null; runDetail = null; renderWorkflow(); return; }
    const requested = selectedId, detail = await call("workflowRun", { id });
    if (getView() !== "workflows" || requested !== selectedId || epoch !== monitorEpoch) return;
    activeRun = id; runDetail = detail; monitoring = true; renderWorkflow();
  }
  async function syncRun() {
    if (watchLoading || !selectedId) return;
    const requested = selectedId, epoch = monitorEpoch;
    let candidate = activeRun;
    if (autoFollow && (!candidate || ["done", "cancelled", "failed"].includes(runDetail?.status))) candidate = (data?.runs || []).find(run => run.workflowId === selectedId && (awaitedNative ? run.autoloopRun === awaitedNative : ["running", "waiting", "routing"].includes(run.state)))?.id || activeRun;
    if (!candidate) return;
    watchLoading = true;
    try {
      const detail = await call("workflowRun", { id: candidate });
      if (getView() !== "workflows" || requested !== selectedId || epoch !== monitorEpoch) return;
      const switched = !monitoring || activeRun !== candidate || !runDetail?.workflow !== !detail.workflow;
      if (switched) { selectedNodes.clear(); selectedEdges.clear(); selected = null; runModulePath = []; }
      if (activeRun !== candidate) { checkpointData = { checkpoints: [] }; checkpointSelected = null; checkpointError = ""; }
      activeRun = candidate; runDetail = detail; monitoring = true; awaitedNative = null;
      if (switched && ["graph", "state"].includes(tab)) { drawer = null; renderWorkflow(); }
    } finally { watchLoading = false; }
  }
  function traceClock(value) {
    const date = new Date(value);
    return value && !Number.isNaN(date.getTime())
      ? date.toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })
      : "";
  }
  function nodeTraceRecord(traceId) {
    return runVisuals(runDetail).nodes.get(traceId);
  }
  function runStatusLabel(status) {
    return ({ routing: "ROUTING", running: "RUNNING", waiting: "WAITING", done: "COMPLETED", failed: "FAILED", cancelled: "STOPPED" })[status] || String(status || "UNKNOWN").toUpperCase();
  }
  function traceAgentName(agentId) {
    return data?.agents?.find(agent => agent.id === agentId)?.name || agentId || "Agent";
  }
  function runNodeInspectorModel(id) {
    const traceId = tracePath(id);
    const traces = runDetail?.traces || {};
    const orderedIds = orderedTraceIds(runDetail, traces);
    const groups = traceIdsForNode(traceId, orderedIds).map(id => ({
      traceId: id, group: traces[id], record: nodeTraceRecord(id),
    }));
    const group = traces[traceId];
    const node = nodeTraceRecord(traceId);
    return { traceId, group, groups, node, outcome: traceOutcome(group, node?.status) };
  }
  function runAllInspectorModel() {
    const traces = runDetail?.traces || {};
    const ids = orderedTraceIds(runDetail, traces);
    const status = runStatus(runDetail);
    const className = { failed: "failed", cancelled: "stopped", done: "completed", waiting: "waiting", paused: "waiting", queued: "waiting" }[status] || "running";
    return { traces, ids, outcome: { className, label: runStatusLabel(status) } };
  }
  function inspectorMetaMarkup() {
    if (drawer?.type === "run-node") {
      const { group, groups, node, outcome } = runNodeInspectorModel(drawer.id);
      const records = groups.flatMap(item => item.group?.records || []);
      const session = traceSession(records);
      const eventCount = groups.reduce((sum, item) =>
        sum + (item.group?.eventCount ?? item.group?.records?.length ?? 0), 0);
      const agents = [...new Set(groups.map(item => traceAgentName(item.group?.agent)).filter(Boolean))];
      const countLabel = groups.length > 1 ? `${groups.length} 个 Agent 节点` : agents[0] || "Agent";
      return `<span class="ri-status ${outcome.className}"><i></i>${e(outcome.label)}</span>${session ? `<span class="ri-session" title="${e(session)}">session ${e(session.slice(0, 12))}</span>` : ""}${eventCount ? `<span>${e(countLabel)} · ${e(eventCount)} 条事件</span>` : ""}${groups.some(item => item.group?.truncated) ? '<span class="ri-warning">只显示最近的记录</span>' : ""}${node?.durationMs !== undefined ? `<span>${e(node.durationMs)} ms</span>` : ""}`;
    }
    const model = runAllInspectorModel();
    const total = model.ids.reduce((sum, id) => sum + (model.traces[id]?.eventCount ?? model.traces[id]?.records?.length ?? 0), 0);
    return `<span class="ri-status ${model.outcome.className}"><i></i>${e(model.outcome.label)}</span>${total ? `<span>${e(model.ids.length)} 个节点 · ${e(total)} 条事件</span>` : ""}${model.ids.some(id => model.traces[id]?.truncated) ? '<span class="ri-warning">部分节点只显示最近记录</span>' : ""}`;
  }
  function nodeIOMarkup(id) {
    const value = nodeTraceRecord(tracePath(id));
    if (!value) return '<div class="ri-empty">该节点尚未执行。</div>';
    return `<div class="ri-io">${value.error ? `<p class="error">${e(value.error)}</p>` : ""}${stateMarkup(value.input, { title: "输入", key: "node-input" })}<div id="run-node-output" tabindex="-1">${stateMarkup(value.output, { title: "输出更新", key: "node-output" })}</div></div>`;
  }
  function runAllIOMarkup() {
    return `<div class="ri-io">${runDetail?.error ? `<p class="error">${e(runDetail.error)}</p>` : ""}${workflowResultFiles(runDetail, e)}${stateMarkup(runDetail?.state, { title: "本轮 State", key: "run-state" })}</div>`;
  }
  function inspectorLiveMarkup() {
    const status = runStatus(runDetail);
    if (runDetail?.display?.schedulePaused || ["paused", "queued"].includes(status)) return `<span>${e(runName(runDetail))}</span>`;
    if (drawer?.type === "run-node") {
      const { groups, node, outcome } = runNodeInspectorModel(drawer.id);
      if (["running", "routing"].includes(status) && (node?.status === "running" || groups.some(item => item.record?.status === "running" && item.group?.status === "started"))) return '<span class="ri-caret"></span><span>Agent 正在执行，记录会自动刷新</span>';
      if (groups.length && groups.every(item => item.group?.status === "cached")) return '<span>本轮复用了已完成的结果</span>';
      if (outcome.className === "failed") return `<span class="ri-live-error">${e(node?.error || "Agent 调用失败")}</span>`;
      const updatedAt = groups.map(item => item.group?.updatedAt).filter(Boolean).sort().at(-1);
      return updatedAt ? `<span>最后记录 ${e(traceClock(updatedAt))}</span>` : "";
    }
    if (["routing", "running"].includes(status)) return '<span class="ri-caret"></span><span>工作流正在执行，记录会自动刷新</span>';
    if (status === "waiting") return '<span>工作流正在等待人工确认</span>';
    return runDetail?.updatedAt ? `<span>最后更新 ${e(traceClock(runDetail.updatedAt))}</span>` : "";
  }
  function inspectorRowsMarkup() {
    const isNode = drawer?.type === "run-node";
    if (runInspectorTab === "trace") return renderTerminal(runDetail, isNode ? tracePath(drawer.id) : "", e);
    return isNode ? nodeIOMarkup(drawer.id) : runAllIOMarkup();
  }
  function inspectorContentMarkup() {
    return `<div class="ri-panel"><div class="ri-scroll${runInspectorTab === "trace" ? " ri-terminal" : ""}" id="run-inspector-scroll" tabindex="0"><div id="run-inspector-rows">${inspectorRowsMarkup()}</div></div><div class="ri-live" id="run-inspector-live">${inspectorLiveMarkup()}</div></div>`;
  }
  function runInspectorMarkup() {
    return `<div class="run-inspector" data-run-inspector-scope="${drawer?.type === "run-node" ? "node" : "run"}">
      <div class="ri-head"><div class="ri-meta" id="run-inspector-meta">${inspectorMetaMarkup()}</div></div>
      ${drawer?.type === "run-node" && graphWorkflow()?.modules?.[drawer.id] ? '<div class="ri-actions"><button type="button" class="ri-link" id="open-run-module">查看内部流程</button></div>' : ""}
      <div class="ri-tabs" role="tablist"><button type="button" data-run-inspector-tab="trace" class="${runInspectorTab === "trace" ? "selected" : ""}" role="tab" aria-selected="${runInspectorTab === "trace"}">运行终端</button><button type="button" data-run-inspector-tab="io" class="${runInspectorTab === "io" ? "selected" : ""}" role="tab" aria-selected="${runInspectorTab === "io"}">输入输出</button></div>
      <div id="run-inspector-content">${inspectorContentMarkup()}</div>
    </div>`;
  }
  function refreshRunInspector() {
    if (!["run-node", "run-all"].includes(drawer?.type)) return;
    const panel = $("#run-inspector-meta");
    if (!panel) return;
    const currentScroll = $("#run-inspector-scroll");
    const scrollPosition = currentScroll ? {
      top: currentScroll.scrollTop,
      atBottom: currentScroll.scrollHeight - currentScroll.scrollTop - currentScroll.clientHeight < 24,
    } : null;
    currentScroll?.classList.toggle("ri-terminal", runInspectorTab === "trace");
    updateMarkup(panel, inspectorMetaMarkup());
    updateMarkup($("#run-inspector-rows"), inspectorRowsMarkup());
    updateMarkup($("#run-inspector-live"), inspectorLiveMarkup());
    $("#flow-drawer").querySelectorAll("[data-run-inspector-tab]").forEach(button => {
      const selected = button.dataset.runInspectorTab === runInspectorTab;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-selected", String(selected));
    });
    const nextScroll = $("#run-inspector-scroll");
    if (scrollPosition && nextScroll) {
      nextScroll.scrollTop = runInspectorTab === "trace" && scrollPosition.atBottom
        ? nextScroll.scrollHeight
        : Math.min(scrollPosition.top, Math.max(0, nextScroll.scrollHeight - nextScroll.clientHeight));
    }
  }
  function openRunNodeResult(traceId) {
    const modulePath = traceId.split("/");
    const id = modulePath.pop();
    const changedModule = modulePath.join("/") !== runModulePath.join("/");
    runModulePath = modulePath;
    selectedEdges.clear();
    selectedNodes = new Set([id]);
    selected = id;
    runInspectorTab = "io";
    drawer = { type: "run-node", id };
    if (changedModule) renderWorkflow();
    else { renderDrawer(); drawGraph(); }
    const output = $("#run-node-output");
    output?.focus({ preventScroll: true });
    output?.scrollIntoView({ block: "start" });
  }
  function bindRunInspector() {
    $("#flow-drawer").querySelectorAll("[data-run-inspector-tab]").forEach(button => button.onclick = () => {
      if (runInspectorTab === button.dataset.runInspectorTab) return;
      runInspectorTab = button.dataset.runInspectorTab;
      refreshRunInspector();
      const scroll = $("#run-inspector-scroll");
      if (scroll) scroll.scrollTop = runInspectorTab === "trace" ? scroll.scrollHeight : 0;
    });
    $("#run-inspector-rows").onclick = event => {
      const result = event.target.closest("[data-run-node-result]");
      if (result) openRunNodeResult(result.dataset.runNodeResult);
    };
    if ($("#open-run-module")) $("#open-run-module").onclick = () => enterModule(drawer.id);
    requestAnimationFrame(() => {
      const scroll = $("#run-inspector-scroll");
      if (scroll && runInspectorTab === "trace") scroll.scrollTop = scroll.scrollHeight;
    });
  }
  async function loadCheckpoints(before) {
    if (tab !== "checkpoints") return;
    if (!activeRun) {
      const latest = (data?.runs || []).find(run => run.workflowId === selectedId);
      if (latest) { await chooseRun(latest.id); return; }
      renderCheckpoints(); return;
    }
    const id = activeRun;
    try {
      const page = await call("workflowCheckpoints", { id, ...(before ? { before } : {}) });
      if (tab !== "checkpoints" || activeRun !== id || getView() !== "workflows") return;
      const items = [...new Map([...checkpointData.checkpoints, ...page.checkpoints].map(item => [item.id, item])).values()].sort((a,b) => b.id.localeCompare(a.id));
      checkpointData = { ...page, checkpoints: items, nextBefore: before ? page.nextBefore : checkpointData.nextBefore || page.nextBefore, hasMore: before ? page.hasMore : checkpointData.checkpoints.length > 30 ? checkpointData.hasMore : page.hasMore };
      checkpointError = ""; renderCheckpoints();
    } catch (error) { if (activeRun === id) { checkpointError = error.message; renderCheckpoints(); } }
  }
  function renderCheckpoints() {
    const target = $("#flow-primary"); if (!target) return;
    const selected = checkpointData.checkpoints.find(item => item.id === checkpointSelected) || checkpointData.checkpoints[0];
    const graph = runDetail?.workflow;
    const nextLabel = selected ? checkpointNext(selected, graph) : "";
    const html = `<div class="checkpoint-view"><select id="checkpoint-run" aria-label="检查点所属运行"><option value="">选择运行记录</option>${runOptions()}</select>
      ${checkpointError ? `<p class="error">${e(checkpointError)}</p>` : ""}
      <div class="checkpoint-layout"><div class="checkpoint-timeline">${checkpointData.checkpoints.map(item => `<button class="checkpoint-item ${selected?.id === item.id ? "selected" : ""}" data-checkpoint="${e(item.id)}"><strong>${e(checkpointTitle(item, graph))}</strong><time>${e(item.createdAt ? new Date(item.createdAt).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "")}</time><span>${e(checkpointNext(item, graph) ? `下一步：${checkpointNext(item, graph)}` : "无后续节点")}</span></button>`).join("") || '<p class="small-note">尚无检查点</p>'}${checkpointData.hasMore ? '<button class="button" id="older-checkpoints">加载更早</button>' : ""}</div>
      <div class="checkpoint-snapshot">${selected ? `<h3>${e(checkpointTitle(selected, graph))}</h3><p class="small-note">下一步：${e(nextLabel || "无")}</p>${nextLabel && ["done", "failed"].includes(runDetail?.status) ? `<div class="form-field"><button class="button primary" id="resume-checkpoint">从此检查点继续</button><div class="help">使用当前已发布的工作流版本，从「${e(nextLabel)}」开始，已完成的步骤不会重跑。</div></div>` : ""}${stateMarkup(selected.state, { changed: selected.changed })}<details class="checkpoint-meta" data-disclosure="checkpoint-meta"><summary>检查点信息</summary><code>${e(selected.id)}</code></details>` : ""}</div></div></div>`;
    updateMarkup(target, html);
    $("#checkpoint-run").onchange = event => { if (event.target.value) act(() => chooseRun(event.target.value)); };
    target.querySelectorAll("[data-checkpoint]").forEach(button => button.onclick = () => { checkpointSelected = button.dataset.checkpoint; renderCheckpoints(); });
    if ($("#older-checkpoints")) $("#older-checkpoints").onclick = () => act(() => loadCheckpoints(checkpointData.nextBefore));
    if ($("#resume-checkpoint")) $("#resume-checkpoint").onclick = () => act(async () => {
      const result = await call("retryWorkflow", { id: activeRun, checkpointId: selected.id, latest: true });
      if (result.error) throw new Error(result.error);
      toast(result.duplicate ? "这个检查点已提交继续" : "已按当前版本排队继续");
    });
  }

  function positions() {
    const graph = graphWorkflow(); if (!graph) return [];
    const maxX = Math.max(300, ...graph.nodes.map(node => node.x || 300));
    return [{ id: "__start__", name: "开始", x: graph.positions?.start?.x ?? 40, y: graph.positions?.start?.y ?? 100, width: 90, height: 54, system: true }, ...graph.nodes.map(node => ({ ...node, x: node.x ?? 300, y: node.y ?? 100, width: 190, height: 86 })), { id: "__end__", name: "结束", x: graph.positions?.end?.x ?? maxX + 270, y: graph.positions?.end?.y ?? 100, width: 90, height: 54, system: true }];
  }
  function renderGraph(center) {
    drag = null; marquee = null; linking = null; connecting = null;
    $("#flow-primary").innerHTML = `<div class="run-watch" id="run-watch"></div><div class="graph-toolbar" ${monitoring ? "hidden" : ""}><button class="button" id="add-node" aria-haspopup="menu" aria-expanded="false">添加节点</button><button class="button subtle" id="auto-layout">自动布局</button><button class="button subtle" id="export-workflow">导出工作流</button><span class="graph-zoom"><button class="icon-button" id="zoom-out" aria-label="缩小流程图">−</button><span id="zoom-label">${Math.round(zoom * 100)}%</span><button class="icon-button" id="zoom-in" aria-label="放大流程图">+</button></span></div><div class="graph-canvas" id="graph-canvas" tabindex="0" aria-label="流程画布"><svg id="workflow-graph" role="img" aria-label="工作流图"></svg></div>`;
    renderWatch();
    const add = $("#add-node");
    add.onclick = () => {
      if (add.getAttribute("aria-expanded") === "true") { closeContextMenu(true); return; }
      const bounds = add.getBoundingClientRect();
      openContextMenu({
        anchor: () => add, point: { x: bounds.left, y: bounds.bottom }, label: "添加节点",
        items: Object.entries(NODE_TYPES).map(([type, label]) => ({ id: type, label, action: () => addNode(type) })),
        onError: error => toast(error.message, true),
      });
    };
    $("#export-workflow").onclick = () => act(() => exportWorkflow(selectedId));
    const autoLayout = $("#auto-layout");
    autoLayout.onclick = () => act(async () => {
      autoLayout.disabled = true;
      const initial = JSON.stringify(workflow);
      try {
        if (drawer) { drawer = null; renderDrawer(); }
        const canvas = $("#graph-canvas");
        const plan = await planWorkflowLayout(workflow, { width: canvas.clientWidth, height: canvas.clientHeight });
        if (!autoLayout.isConnected || initial !== JSON.stringify(workflow) || drag || linking || marquee) return;
        for (const [id, { x, y }] of plan.positions) setPosition(id, x, y);
        for (const edge of workflow.edges) {
          restoreAutoRoute(edge);
          delete edge.labelOffset;
        }
        fitOnOpen = true;
        change();
        canvas.focus({ preventScroll: true });
      } finally { autoLayout.disabled = false; }
    });
    const stepZoom = direction => {
      const next = Math.min(1.5, Math.max(.5, zoom + direction * .1));
      if (next === zoom) return;
      zoom = next;
      drawGraph();
    };
    $("#zoom-in").onclick = () => stepZoom(1);
    $("#zoom-out").onclick = () => stepZoom(-1);
    const canvas = $("#graph-canvas");
    canvas.classList.toggle("edge-editable", !monitoring);
    bindWheelZoom(canvas, { stepZoom, anchorToPointer: false, isInteracting: () => drag || marquee || linking });
    canvas.oncontextmenu = event => {
      if (monitoring || drag || marquee || linking) return;
      const svg = $("#workflow-graph");
      const label = event.target.closest("[data-edge-label]")?.dataset.edgeLabel;
      const wire = hitGraphLine(svg, event, point(event), Boolean(label));
      const edge = workflow.edges.find(item => item.id === (wire?.id || label));
      if (!edge) return;
      event.preventDefault();
      if (!selectedEdges.has(edge.id)) selectEdges([edge.id]);
      const batch = workflow.edges.filter(item => selectedEdges.has(item.id));
      const anchor = () => canvas.querySelector(`[data-edge="${CSS.escape(edge.id)}"]`);
      anchor()?.setAttribute("tabindex", "-1");
      const apply = edit => {
        for (const item of batch) edit(item);
        change();
        if (batch.includes(drawer?.edge)) renderDrawer();
        canvas.focus({ preventScroll: true });
      };
      openContextMenu({
        anchor, label: "线条风格", point: { x: event.clientX, y: event.clientY }, onError: error => toast(error.message),
        items: [
          ...Object.entries(workflowLineStyles).map(([style, name]) => ({
            id: `line-style-${style}`, label: name, checked: batch.every(item => (item.lineStyle || "curve") === style),
            action: () => apply(item => setLineStyle(item, style)),
          })),
          { id: "line-reset", label: "恢复自动走线", action: () => apply(restoreAutoRoute) },
          { id: "line-select-all", label: "全选连线", action: () => {
            selectEdges($("#workflow-graph")._edgeRoutes.keys());
            canvas.focus({ preventScroll: true });
          } },
        ],
      });
    };
    canvas.onpointerdown = event => {
      if (monitoring || event.button !== 0) return;
      canvas.focus({ preventScroll: true });
      const port = graphPort(event.target);
      const at = point(event);
      const svg = $("#workflow-graph");
      const label = event.target.closest("[data-edge-label]");
      const stroke = event.target.closest(".edge-hit");
      const wire = (label || stroke || port) && hitGraphLine(svg, event, at, Boolean(label));
      const endpoint = wire && !label && !event.ctrlKey && !event.metaKey && reconnectFrom(svg, wire, port, at);
      if (endpoint || port) {
        if (endpoint) connecting = null;
        linking = { ...endpoint, port, point: at, clientX: event.clientX, clientY: event.clientY };
        canvas.setPointerCapture(event.pointerId);
        event.preventDefault();
        return;
      }
      const edgeId = wire?.id || label?.dataset.edgeLabel;
      if (edgeId) {
        const route = svg._edgeRoutes.get(edgeId);
        if (!route) return;
        const edge = workflow.edges.find(item => item.id === edgeId);
        if (event.ctrlKey || event.metaKey) {
          const ids = new Set(selectedEdges);
          if (ids.has(edgeId)) ids.delete(edgeId); else ids.add(edgeId);
          selectEdges(ids);
          event.preventDefault();
          return;
        }
        const labelAnchor = !wire
          ? { x: at.x - route.labelX + route.labelAnchor.x, y: at.y - route.labelY + route.labelAnchor.y }
          : null;
        const segment = wire && edge.lineStyle === "orthogonal" && route.waypoints
          ? { points: route.waypoints, index: wire.hit.index, start: at } : null;
        const line = wire && !segment ? beginLineAdjustment(route, wire.hit) : null;
        if (!labelAnchor && !line && !segment) { selectEdge(edge); return; }
        clearTimeout(saveTimer);
        drag = { edge, labelAnchor, line, segment, lockedPorts: workflowPortLocks(edge),
          sourceSide: route.sourceSide, targetSide: route.targetSide,
          clientX: event.clientX, clientY: event.clientY,
          moved: false, before: structuredClone(workflow) };
        canvas.setPointerCapture(event.pointerId); event.preventDefault(); return;
      }
      const node = event.target.closest("[data-node]");
      selectedEdges.clear();
      if (node) {
        const id = node.dataset.node;
        if (event.ctrlKey) {
          if (selectedNodes.has(id)) selectedNodes.delete(id); else selectedNodes.add(id);
          selected = null; drawer = null; renderDrawer(); drawGraph(); event.preventDefault(); return;
        }
        if (!selectedNodes.has(id)) selectedNodes = new Set([id]);
        const all = positions();
        clearTimeout(saveTimer);
        drag = { id, start: at, clientX: event.clientX, clientY: event.clientY, moved: false, before: structuredClone(workflow), all,
          nodes: all.filter(item => selectedNodes.has(item.id)) };
        drawGraph();
      } else {
        marquee = { start: at, end: at, base: event.ctrlKey ? new Set(selectedNodes) : new Set(), previous: new Set(selectedNodes) };
        selectedNodes = new Set(marquee.base); selected = null; drawer = null; renderDrawer(); drawGraph();
      }
      canvas.setPointerCapture(event.pointerId); event.preventDefault();
    };
    canvas.onpointermove = event => {
      if (drag) {
        const at = point(event);
        if (Math.abs(event.clientX - drag.clientX) + Math.abs(event.clientY - drag.clientY) > 4) drag.moved = true;
        if (drag.moved) {
          if (drag.edge) {
            setEdgeDragPosition(drag, at);
            drawGraph(); return;
          }
          const moveX = at.x - drag.start.x, moveY = at.y - drag.start.y;
          const dx = Math.max(20 - Math.min(...drag.nodes.map(node => node.x)), moveX);
          const dy = Math.max(25 - Math.min(...drag.nodes.map(node => node.y)), moveY);
          for (const system of drag.all.filter(node => node.system)) setPosition(system.id, system.x, system.y);
          for (const node of drag.nodes) setPosition(node.id, node.x + dx, node.y + dy);
          drawGraph();
        }
      }
      if (marquee) {
        marquee.end = point(event); const box = selectionBox();
        selectedNodes = new Set([...marquee.base, ...positions().filter(node => node.x < box.x + box.width && node.x + node.width > box.x && node.y < box.y + box.height && node.y + node.height > box.y).map(node => node.id)]);
        drawGraph();
      }
      if (linking) {
        linking.point = point(event);
        linking.moved ||= movedLink(linking, event);
        if (linking.end && linking.moved) linking.destination = reconnectPort(canvas, linking, event, linking.point);
        drawGraph();
      }
    };
    canvas.onpointerup = event => {
      if (linking) {
        const gesture = linking;
        linking = null;
        const moved = gesture.moved || movedLink(gesture, event);
        if (gesture.end) {
          const edge = workflow.edges.find(item => item.id === gesture.edgeId);
          if (edge && !moved) selectEdge(edge);
          if (edge && moved) reconnectEdge(edge, gesture, reconnectPort(canvas, gesture, event, point(event)));
        } else {
          const destination = graphPort(document.elementFromPoint(event.clientX, event.clientY));
          if (moved) {
            connecting = null;
            connectGraphPorts(gesture.port, destination);
          } else if (connecting) {
            const from = connecting;
            connecting = null;
            connectGraphPorts(from, destination);
          } else if (validLinkPort(destination, "source")) connecting = destination;
        }
        drawGraph();
      }
      if (drag) {
        if (drag.edge && drag.moved) setEdgeDragPosition(drag, point(event));
        const completed = drag; drag = null;
        if (completed.edge && completed.applied) change();
        else if (completed.edge && completed.moved) drawGraph();
        else if (completed.moved) {
          const moved = new Set(completed.nodes.map(node => node.id));
          const routes = $("#workflow-graph")._edgeRoutes;
          for (const edge of workflow.edges) {
            if ((moved.has(edge.source) || moved.has(edge.target)) && routes.get(edge.id)?.recovered)
              resetWorkflowLineShape(edge);
          }
          change();
        }
        else if (completed.edge) selectEdge(completed.edge);
        else if (selectedNodes.size === 1) selectNode(completed.id);
        if ((!completed.moved || completed.edge && !completed.applied) && dirty && autoSaveEnabled())
          saveTimer = setTimeout(() => act(saveWorkflow), 650);
      }
      if (marquee) { marquee = null; drawGraph(); }
    };
    canvas.onpointercancel = cancelGraphGesture;
    canvas.onlostpointercapture = () => { if (drag || marquee || linking) cancelGraphGesture(); };
    canvas.onkeydown = event => {
      if (event.key === "Escape") { event.preventDefault(); cancelGraphGesture(); }
      if (monitoring || drag || marquee || linking || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "a") return;
      event.preventDefault();
      if (selectedEdges.size) {
        selectEdges($("#workflow-graph")._edgeRoutes.keys());
        return;
      }
      selectedNodes = new Set(positions().map(node => node.id));
      selected = null; connecting = null;
      if (drawer) { drawer = null; renderDrawer(); }
      drawGraph();
    };
    canvas.onclick = event => {
      if (monitoring) { const node = event.target.closest("[data-node]"); if (node) selectNode(node.dataset.node); return; }
    };
    canvas.ondblclick = event => { const node = event.target.closest("[data-node]"); if (node) enterModule(node.dataset.node); };
    drawGraph(center);
  }
  function graphPort(element) {
    const handle = element?.closest("[data-port]");
    return handle && { node: handle.dataset.portNode, side: handle.dataset.port };
  }
  function validLinkPort(port, end) {
    return port && port.node !== (end === "source" ? "__end__" : "__start__");
  }
  function samePort(first, second) {
    return first.node === second.node && first.side === second.side;
  }
  function movedLink(gesture, event) {
    return Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) > 4;
  }
  function reconnectFrom(svg, wire, port, at) {
    const route = svg._edgeRoutes.get(wire.id);
    const end = workflowEndpointHit(route, wire.hit, zoom);
    if (!end) return null;
    const edge = workflow.edges.find(item => item.id === wire.id);
    const other = end === "source" ? "target" : "source";
    const original = { node: edge[end], side: route[end + "Side"] };
    if (port) {
      const anchor = end === "source" ? route.points[0] : route.points.at(-1);
      // Leave the center of each node port available for starting a new connection.
      if (!samePort(port, original) || Math.hypot(at.x - anchor.x, at.y - anchor.y) * zoom <= 3) return null;
    }
    return { end, other, edgeId: edge.id, original,
      opposite: { node: edge[other], side: route[other + "Side"] },
      fixed: end === "source" ? route.points.at(-1) : route.points[0] };
  }
  function reconnectPort(canvas, gesture, event, at) {
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    if (!canvas.contains(hit)) return null;
    const allowed = port => validLinkPort(port, gesture.end) && !samePort(port, gesture.opposite);
    const direct = graphPort(hit);
    if (direct) return allowed(direct) ? direct : null;
    let nearest = null, radius = 10 / zoom;
    for (const node of positions()) {
      for (const side of Object.keys(workflowPortSides)) {
        const anchor = workflowPort(node, side);
        const distance = Math.hypot(at.x - anchor.x, at.y - anchor.y);
        const port = { node: node.id, side };
        if (distance > radius || !allowed(port)) continue;
        nearest = port;
        radius = distance;
      }
    }
    return nearest;
  }
  function reconnectEdge(edge, { end, other, original, opposite }, destination) {
    if (!destination || samePort(destination, original)) return;
    if (edge[end] !== destination.node) {
      delete edge.label;
      delete edge.feedback;
    }
    edge[end] = destination.node;
    edge[end + "Side"] = destination.side;
    edge[other + "Side"] = opposite.side;
    clearEdgeBend(edge);
    change();
    if (drawer?.edge === edge) renderDrawer();
  }
  function connectGraphPorts(from, to) {
    if (!validLinkPort(from, "source") || !validLinkPort(to, "target")) return;
    if (samePort(from, to)) return;
    workflow.edges.push({ id: crypto.randomUUID(), autoRoute: true, source: from.node, target: to.node,
      sourceSide: from.side, targetSide: to.side });
    change();
  }
  function clearEdgeBend(edge) {
    delete edge.manualCurve;
    delete edge.manualPolyline;
    delete edge.bendOffset;
  }
  function restoreAutoRoute(edge) {
    clearEdgeBend(edge);
    delete edge.sourceSide;
    delete edge.targetSide;
    edge.autoRoute = true;
  }
  function setLineStyle(edge, style) {
    if (style === "orthogonal" && edge.lineStyle !== style && (edge.manualCurve || edge.bendOffset))
      resetWorkflowLineShape(edge);
    edge.lineStyle = style;
    edge.autoRoute = true;
  }
  function hitGraphLine(svg, event, point, onLabel) {
    const selectedEdge = drawer?.edge?.id;
    let best;
    for (const element of document.elementsFromPoint(event.clientX, event.clientY)) {
      if (!element.matches(".edge-hit") || !svg.contains(element)) continue;
      const id = element.parentElement.dataset.edge;
      const hit = lineHit(svg._edgeRoutes.get(id), point);
      if (!hit || (onLabel && hit.distance * zoom > 3)) continue;
      const distance = hit.distance * zoom;
      if (!best || distance < best.distance - .5 ||
          (Math.abs(distance - best.distance) <= .5 && id === selectedEdge)) best = { id, hit, distance };
    }
    return best;
  }
  function setEdgeDragPosition(gesture, at) {
    const { edge, labelAnchor, line, segment, sourceSide, targetSide, lockedPorts } = gesture;
    if (segment) {
      const { points, index, start } = segment;
      const shape = moveWorkflowSegment(points, index, start, at);
      const waypoints = restoreWorkflowPolyline(points[0], points.at(-1), shape);
      if (!workflowPolylineCanBePlaced(positions(), waypoints, sourceSide, targetSide)) return;
      clearEdgeBend(edge);
      Object.assign(edge, { sourceSide, targetSide, manualPolyline: { ...shape, lockedPorts } });
    } else if (line) {
      const curve = moveWorkflowLine(line, at);
      if (!workflowLineCanBePlaced(positions(), line.from, line.to, curve)) return;
      clearEdgeBend(edge);
      Object.assign(edge, { sourceSide, targetSide, manualCurve: { ...curve, lockedPorts } });
    } else {
      edge.labelOffset = { x: Math.round(at.x - labelAnchor.x), y: Math.round(at.y - labelAnchor.y) };
    }
    gesture.applied = true;
  }
  function selectionBox() { const x = Math.min(marquee.start.x, marquee.end.x), y = Math.min(marquee.start.y, marquee.end.y); return { x, y, width: Math.abs(marquee.end.x - marquee.start.x), height: Math.abs(marquee.end.y - marquee.start.y) }; }
  function point(event) { const svg = $("#workflow-graph"); return new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM().inverse()); }
  function setPosition(id, x, y) { if (id.startsWith("__")) { workflow.positions ||= {}; workflow.positions[id === "__start__" ? "start" : "end"] = { x, y }; } else Object.assign(workflow.nodes.find(node => node.id === id), { x, y }); }
  function drawGraph(center = null) {
    const svg = $("#workflow-graph"), graph = graphWorkflow(); if (!svg) return; if (!graph) { svg.innerHTML = ""; svg._markup = ""; return; }
    const canvas = $("#graph-canvas");
    svg._graph = graph;
    const nodes = positions();
    const byId = new Map(nodes.map(node => [node.id, node]));
    const conditionalSources = new Set(graph.edges.filter(edge => edge.condition).map(edge => edge.source));
    const edges = graph.edges.flatMap(edge => {
      const source = byId.get(edge.source), target = byId.get(edge.target);
      return source && target ? [{ ...edge, source, target, label: workflowEdgeLabel(edge, conditionalSources.has(edge.source)) }] : [];
    });
    const routeKey = JSON.stringify([nodes.map(({ id, x, y, width, height }) => [id, x, y, width, height]),
      edges.map(({ id, source, target, sourceSide, targetSide, autoRoute, feedback, lineStyle, manualCurve, manualPolyline, bendOffset, label, labelOffset }) =>
        [id, source.id, target.id, sourceSide, targetSide, autoRoute, feedback, lineStyle, manualCurve, manualPolyline, bendOffset, label, labelOffset])]);
    if (svg._routeKey !== routeKey) {
      svg._routes = routeWorkflowEdges(nodes, edges);
      svg._edgeRoutes = new Map(edges.map((edge, index) => [edge.id, svg._routes[index]]));
      svg._routeKey = routeKey;
    }
    const routes = svg._routes;
    if (!drag && canvas.clientWidth && canvas.clientHeight) {
      const bounds = workflowBounds(nodes, routes);
      if (fitOnOpen || !center && !svg._zoom) {
        zoom = workflowFitZoom(bounds.right - bounds.left, bounds.bottom - bounds.top, canvas.clientWidth, canvas.clientHeight);
        center = { x: (bounds.left + bounds.right) / 2, y: (bounds.top + bounds.bottom) / 2 };
        fitOnOpen = false;
      }
      positionViewport(canvas, svg, bounds, zoom, center || viewportCenter(canvas));
    }
    const visual = monitoring ? runVisuals(runDetail) : { nodes: new Map(), edges: new Set() };
    const states = new Map(nodes.map(node => [node.id, visual.nodes.get(tracePath(node.id))?.status]));
    if (monitoring && edges.some(edge => edge.source.id === "__start__" && visual.edges.has(`${tracePath("__start__")}:${tracePath(edge.target.id)}`))) states.set("__start__", "completed");
    if (monitoring && (runModulePath.length ? visual.nodes.get(runModulePath.join("/"))?.status === "completed" : runDetail?.status === "done")) states.set("__end__", "completed");
    const detached = linking?.moved ? linking.edgeId : null;
    const edgeMarkup = edges.map((edge, index) => {
      if (edge.id === detached) return "";
      const { source, target } = edge;
      const { d } = routes[index];
      const selectedClass = selectedEdges.has(edge.id) ? "selected" : "";
      const targetStatus = states.get(target.id);
      const stateClass = visual.edges.has(`${tracePath(source.id)}:${tracePath(target.id)}`)
        ? (["running", "paused"].includes(targetStatus) ? targetStatus : "traversed") : "";
      return `<g class="graph-edge ${selectedClass} ${stateClass}" data-edge="${e(edge.id)}"><path class="edge-hit" d="${d}"/><path class="edge-line" d="${d}" stroke-linejoin="round" marker-end="url(#flow-arrow)"/></g>`;
    }).join("");
    const labelMarkup = edges.map(({ id, label }, index) => {
      if (!label || id === detached) return "";
      const { labelX, labelY, labelBounds: box } = routes[index];
      return `<g class="graph-edge-label" data-edge-label="${e(id)}"><rect class="edge-label-hit" x="${box.left}" y="${box.top}" width="${box.right - box.left}" height="${box.bottom - box.top}"/><text x="${labelX}" y="${labelY}" text-anchor="middle">${e(label)}</text></g>`;
    }).join("");
    const destination = linking?.destination;
    const markedPort = destination || connecting;
    let preview = "";
    if (linking && (!linking.end || detached)) {
      const fixed = linking.fixed || workflowPort(byId.get(linking.port.node), linking.port.side);
      const moving = destination ? workflowPort(byId.get(destination.node), destination.side) : linking.point;
      const [from, to] = linking.end === "source" ? [moving, fixed] : [fixed, moving];
      preview = `<path class="edge-draft" d="M${from.x},${from.y} L${to.x},${to.y}" marker-end="url(#flow-arrow)"/>`;
    }
    const nodeMarkup = nodes.map(node => {
      const local = { ...node, x: 0, y: 0 };
      const handles = Object.keys(workflowPortSides).map(side => {
        const anchor = workflowPort(local, side);
        const marked = markedPort?.node === node.id && markedPort.side === side;
        const legacyRole = side === "left" && node.id !== "__start__" ? `data-in="${e(node.id)}"` :
          side === "right" && node.id !== "__end__" ? `data-out="${e(node.id)}"` : "";
        return `<circle class="node-handle ${marked ? "connecting-port" : ""}" data-port="${side}" data-port-node="${e(node.id)}" ${legacyRole} cx="${anchor.x}" cy="${anchor.y}" r="6"/>`;
      }).join("");
      const nodeTitle = node.name.length > 14 ? node.name.slice(0, 13) + "…" : node.name;
      const agentName = data.agents.find(agent => agent.id === node.agentId)?.name || "未选择";
      const detail = node.system ? "" : `<text class="node-type" x="16" y="58">${e(NODE_TYPES[node.type])}${node.type === "agent" ? " · " + e(agentName) : ""}</text>`;
      const picked = monitoring ? selected === node.id : selectedNodes.has(node.id);
      return `<g class="graph-node ${node.system ? "system" : ""} ${picked ? "selected" : ""} ${states.get(node.id) || ""}" transform="translate(${node.x},${node.y})" data-node="${e(node.id)}"><rect width="${node.width}" height="${node.height}" rx="${node.system ? 25 : 10}"/><text class="node-title" x="${node.system ? node.width / 2 : 16}" y="${node.system ? 33 : 31}" ${node.system ? 'text-anchor="middle"' : ""}>${e(nodeTitle)}</text>${detail}${handles}</g>`;
    }).join("");
    const markup = `<defs><marker id="flow-arrow" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M1 1 L8 4.5 L1 8" fill="none" stroke="#8897a5" stroke-width="1.3"/></marker></defs>${edgeMarkup}${labelMarkup}${preview}${nodeMarkup}`;
    const box = marquee && selectionBox();
    const fullMarkup = markup + (box ? `<rect class="graph-selection-box" x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}"/>` : "");
    if (svg._markup !== fullMarkup) { svg.innerHTML = fullMarkup; svg._markup = fullMarkup; }
    if ($("#zoom-label")) $("#zoom-label").textContent = `${Math.round(zoom * 100)}%`;
  }
  function selectEdge(edge) {
    selectedNodes.clear(); selectedEdges = new Set([edge.id]); selected = null; drawer = { type: "edge", edge };
    renderDrawer(); drawGraph();
  }
  function selectEdges(ids) {
    selectedEdges = new Set(ids); selectedNodes.clear(); selected = null; connecting = null;
    if (drawer && (selectedEdges.size !== 1 || !selectedEdges.has(drawer.edge?.id))) {
      drawer = null; renderDrawer();
    }
    drawGraph();
  }
  function selectNode(id) { selectedEdges.clear(); selectedNodes = new Set([id]); if (monitoring) { if (drawer?.type !== "run-node" || drawer.id !== id) runInspectorTab = "trace"; selected = id; drawer = { type: "run-node", id }; renderDrawer(); drawGraph(); return; } if (id.startsWith("__")) { selected = null; drawer = { type: "settings" }; } else { selected = id; drawer = { type: "node", id }; } renderDrawer(); drawGraph(); }
  function addNode(type) {
    const id = `node_${crypto.randomUUID().slice(0, 8)}`;
    const last = workflow.nodes.at(-1);
    const node = { id, name: NODE_TYPES[type], type, agentId: connected()[0]?.id || "", prompt: "请处理：{{input}}", inputFields: workflow.fields.some(field => field.name === "input") ? ["input"] : [], outputField: workflow.fields.find(field => field.name === "output")?.name || workflow.fields[0]?.name, code: 'return {"output": state.get("input", "")}', updates: {}, question: "是否继续？", options: ["继续", "取消"], x: last ? (last.x || 300) + 245 : 300, y: last?.y || 90 };
    if (type === "approval") { if (!workflow.fields.some(field => field.name === "approved")) workflow.fields.push({ name: "approved", type: "boolean", default: false, reducer: "replace", description: "用户是否同意" }); node.outputField = "approved"; }
    const terminal = workflow.edges.find(edge => edge.target === "__end__" && !edge.condition);
    if (terminal) {
      terminal.target = id;
      delete terminal.targetSide;
      clearEdgeBend(terminal);
      workflow.edges.push({ id: crypto.randomUUID(), autoRoute: true, source: id, target: "__end__" });
    }
    workflow.nodes.push(node); change(); selectNode(id);
  }

  function renderFields() {
    const reducerNames = { replace: "覆盖旧值", append: "追加到列表", merge: "合并对象" };
    $("#flow-primary").innerHTML = `<div class="state-editor"><div class="state-intro"><h2>State：步骤之间共享的数据</h2><p>节点读取这些字段，再把结果写回来。先使用默认字段，需要时再添加。</p></div><div class="state-table-wrap"><table class="state-table"><thead><tr><th>字段名</th><th>类型</th><th>默认值</th><th>更新方式</th><th>启动输入</th><th></th></tr></thead><tbody>${workflow.fields.map((field, index) => `<tr data-field-row="${index}"><td><input data-field="name" aria-label="字段名" value="${e(field.name)}"><input class="field-description" data-field="description" aria-label="字段说明" value="${e(field.description || "")}" placeholder="字段说明"></td><td><select data-field="type">${Object.entries(FIELD_TYPES).map(([value, label]) => `<option value="${value}" ${field.type === value ? "selected" : ""}>${label}</option>`).join("")}</select></td><td>${field.type === "boolean" ? `<select data-field="default"><option value="false" ${field.default === false ? "selected" : ""}>否</option><option value="true" ${field.default === true ? "selected" : ""}>是</option></select>` : `<input data-field="default" aria-label="默认值" value="${e(field._defaultText ?? (field.type === "string" ? field.default : JSON.stringify(field.default)))}">`}</td><td><select data-field="reducer">${["replace", ...(field.type === "list" ? ["append"] : field.type === "object" ? ["merge"] : [])].map(value => `<option value="${value}" ${field.reducer === value ? "selected" : ""}>${reducerNames[value]}</option>`).join("")}</select></td><td><input type="checkbox" data-field="input" ${(field.input ?? (field.name === "input")) ? "checked" : ""} aria-label="作为启动输入"></td><td><button class="icon-button" data-delete-field="${index}" title="删除字段">${icon("trash")}</button></td></tr>`).join("")}</tbody></table></div><button class="button" id="add-state-field">添加字段</button></div>`;
    $("#add-state-field").onclick = () => { let n = workflow.fields.length + 1; while (workflow.fields.some(field => field.name === `field_${n}`)) n++; workflow.fields.push({ name: `field_${n}`, type: "string", default: "", reducer: "replace", description: "" }); change(); renderFields(); };
    $("#flow-primary").querySelectorAll("[data-field-row]").forEach(row => row.querySelectorAll("[data-field]").forEach(input => input.oninput = () => {
      const field = workflow.fields[Number(row.dataset.fieldRow)], key = input.dataset.field;
      if (key === "type") { field.type = input.value; field.default = { string: "", number: 0, boolean: false, list: [], object: {} }[field.type]; field.reducer = "replace"; delete field._defaultText; delete field.defaultError; change(); renderFields(); return; }
      if (key === "default") { field._defaultText = input.value; try { field.default = field.type === "string" ? input.value : JSON.parse(input.value); delete field.defaultError; } catch { field.defaultError = "默认值不是合法 JSON"; } }
      else field[key] = key === "input" ? input.checked : input.value;
      change();
    }));
    $("#flow-primary").querySelectorAll("[data-delete-field]").forEach(button => button.onclick = () => { workflow.fields.splice(Number(button.dataset.deleteField), 1); change(); renderFields(); });
  }

  function nodeInputChoices(node) {
    const selected = new Set(node.inputFields || []);
    return workflow.fields.filter(field => field.name !== "messages")
      .sort((a, b) => Number(selected.has(b.name)) - Number(selected.has(a.name)) || a.name.localeCompare(b.name))
      .map(({ name }) => `<label><input type="checkbox" data-node-input="${e(name)}" ${selected.has(name) ? "checked" : ""}><span>${e(name)}</span></label>`).join("");
  }
  function renderDrawer() {
    disposeEditor(); const panel = $("#flow-drawer"); if (!panel) return;
    panel.hidden = !drawer; if (!drawer) return;
    const inspector = ["run-node", "run-all"].includes(drawer.type);
    panel.classList.toggle("run-inspector-shell", inspector);
    if (inspector) {
      panel.dataset.inspectorWidth = "true";
    } else if (panel.dataset.inspectorWidth) {
      delete panel.dataset.inspectorWidth;
      panel.style.width = "";
    }
    let title = "流程设置", body = "";
    if (drawer.type === "run-node") { title = graphWorkflow()?.nodes.find(node => node.id === drawer.id)?.name || drawer.id; body = `<div id="live-run-inspector">${runInspectorMarkup()}</div>`; }
    else if (drawer.type === "run-all") { title = "整轮运行记录"; body = `<div id="live-run-inspector">${runInspectorMarkup()}</div>`; }
    else if (drawer.type === "node") {
      const node = workflow.nodes.find(node => node.id === drawer.id); if (!node) { drawer = null; panel.hidden = true; return; }
      title = node.name;
      const contextOptions = `<div class="form-field" id="node-context-options">
        <label class="agent-context-option"><input id="node-read-shared-context" type="checkbox" ${node.readSharedContext === true ? "checked" : ""}>读取共享上下文</label>
        <label class="agent-context-option"><input id="node-retain-context" type="checkbox" ${node.contextKey ? "checked" : ""}>保留 Agent 会话</label>
      </div>`;
      body = `<div class="drawer-tabs"><button id="node-config-tab" class="${drawer.code ? "" : "selected"}">配置</button><button id="node-code-tab" class="${drawer.code ? "selected" : ""}">代码</button></div>${drawer.code ? `<div class="code-note">${node.type === "python" ? "编辑函数体，state 是当前共享数据；返回要更新的字段。" : "以下代码由节点配置生成，与实际执行一致。"}</div><div id="node-code-editor" class="python-editor"></div>` : `<div class="form-field"><label>节点名称</label><input id="node-name" value="${e(node.name)}"></div><div class="form-field"><label>节点类型</label><select id="node-type">${Object.entries(NODE_TYPES).map(([id, label]) => `<option value="${id}" ${node.type === id ? "selected" : ""}>${label}</option>`).join("")}</select></div>${node.type === "agent" ? `<div class="form-field"><label>Agent</label><select id="node-agent"><option value="">请选择已接入的 Agent</option>${agentOptions(node.agentId)}</select></div>${contextOptions}<div class="form-field"><label>提示词</label><textarea id="node-prompt" rows="7">${e(node.prompt || "")}</textarea><div class="help">用 {{字段名}} 引用 State，例如 {{input}}。</div></div><div class="form-field"><label>读取字段</label><div class="field-checks node-field-checks">${nodeInputChoices(node)}</div></div>` : ""}${["agent", "approval"].includes(node.type) ? `<div class="form-field"><label>结果写入</label><select id="node-output">${stateOptions(node.outputField)}</select></div>` : ""}${node.type === "python" ? '<p class="code-note">打开“代码”编辑本机执行的 Python 函数体。</p>' : ""}${node.type === "set" ? `<div class="form-field"><label>写入 State（JSON 对象）</label><textarea id="node-updates" rows="8">${e(node._updatesText ?? JSON.stringify(node.updates || {}, null, 2))}</textarea></div>` : ""}${node.type === "approval" ? `<div class="form-field"><label>确认问题</label><textarea id="node-question" rows="3">${e(node.question || "")}</textarea></div><div class="form-field"><label>选项，每行一个</label><textarea id="node-options" rows="4">${e((node.options || []).join("\n"))}</textarea></div>` : ""}${node.type === "condition" ? '<p class="code-note">点击连线设置判断条件，并保留一条“否则”连线。</p>' : ""}<button class="button danger" id="delete-node">删除节点</button>`}`;
    } else if (drawer.type === "edge") {
      const edge = drawer.edge; title = "连接步骤";
      const options = (current, source) => [source ? { id: "__start__", name: "开始" } : { id: "__end__", name: "结束" }, ...workflow.nodes].map(node => `<option value="${e(node.id)}" ${node.id === current ? "selected" : ""}>${e(node.name)}</option>`).join("");
      const sideOptions = current => '<option value="">自动</option>' + Object.entries(workflowPortSides)
        .map(([side, label]) => `<option value="${side}" ${side === current ? "selected" : ""}>${label}边</option>`).join("");
      const styleOptions = Object.entries(workflowLineStyles).map(([id, name]) =>
        `<option value="${id}" ${(edge.lineStyle || "curve") === id ? "selected" : ""}>${e(name)}</option>`).join("");
      body = `<div class="form-field"><label>从</label><select id="edge-source">${options(edge.source, true)}</select><select id="edge-source-side" aria-label="出线端口">${sideOptions(edge.sourceSide)}</select></div><div class="form-field"><label>到</label><select id="edge-target">${options(edge.target, false)}</select><select id="edge-target-side" aria-label="入线端口">${sideOptions(edge.targetSide)}</select></div><label class="checkbox-label"><input type="checkbox" id="edge-conditional" ${edge.condition ? "checked" : ""}>满足条件才走这条连线</label>${edge.condition ? `<div class="form-field"><label>判断字段</label><select id="edge-field">${stateOptions(edge.condition.field)}</select></div><div class="form-field"><label>比较方式</label><select id="edge-op">${Object.entries(OPERATORS).map(([id, name]) => `<option value="${id}" ${edge.condition.op === id ? "selected" : ""}>${name}</option>`).join("")}</select></div><div class="form-field"><label>比较值</label><input id="edge-value" value="${e(typeof edge.condition.value === "string" ? edge.condition.value : JSON.stringify(edge.condition.value))}" ${edge.condition.op === "truthy" ? "disabled" : ""}><div class="help">true / false 表示是或否，数字按数值比较。</div></div>` : '<p class="code-note">有其他条件连线时，这条表示“否则”；没有条件时直接执行下一步。</p>'}<button class="button danger" id="edge-action">删除连线</button><button class="button subtle" id="edge-reset-route">恢复自动走线</button>`;
      body = `<div class="form-field"><label for="edge-line-style">线条风格</label><select id="edge-line-style">${styleOptions}</select></div>${body}`;
    } else if (drawer.type === "source") { title = "LangGraph 代码"; body = '<p class="code-note">这份源码由流程生成，运行器直接编译执行。</p><div id="full-code-editor" class="python-editor full-code"></div>'; }
    else if (drawer.type === "run") {
      title = "运行测试";
      const execution = workflow.id === experimentExecutionId;
      const fields = workflow.fields.filter(field => field.input ?? field.name === "input").map(field => {
        if (execution && field.name === "plan_file") return `<div class="form-field"><label for="flow-run-plan">实验方案文件</label><div class="input-action"><input id="flow-run-plan" data-run-field="plan_file" placeholder="选择 Markdown 文件"><button class="button" id="flow-run-plan-picker">浏览</button></div></div>`;
        return `<div class="form-field"><label>${e(field.name)} <span class="small-note">${e(field.description || FIELD_TYPES[field.type])}</span></label><textarea data-run-field="${e(field.name)}" rows="4">${e(field.type === "string" ? field.default : JSON.stringify(field.default))}</textarea></div>`;
      }).join("");
      body = `<div class="form-field"><label>工作目录</label><div class="input-action"><input id="flow-run-cwd" value="${e(execution ? "" : workflow.cwd || "")}" placeholder="选择工作目录"><button class="button" id="flow-run-folder">浏览</button><button type="button" class="button workspace-picker-button" data-workspace-input="flow-run-cwd">选工作区</button></div></div>${fields}<button class="button primary" id="start-flow-run">开始测试</button><p class="code-note">${execution ? "先跑离线预实验。只有异常时调用 AI 复核。" : "测试当前草稿，不改变启用状态。Agent 节点使用本机模型额度。"}</p>`;
    }
    else if (drawer.type === "run-detail") { title = "执行详情"; body = `<div id="flow-run-detail">${runDetailMarkup()}</div>`; }
    else { title = "流程设置"; body = `<div class="form-field"><label>流程说明</label><textarea id="workflow-description" rows="5" placeholder="调度 Agent 会根据这段说明选择流程">${e(workflow.description || "")}</textarea></div><div class="form-field"><label>默认工作目录</label><div class="input-action"><input id="workflow-cwd" value="${e(workflow.cwd || "")}"><button class="button" id="workflow-folder">浏览</button><button type="button" class="button workspace-picker-button" data-workspace-input="workflow-cwd">选工作区</button></div></div><div class="form-field"><label>最大执行步数</label><input id="workflow-limit" type="number" min="1" max="500" value="${workflow.recursionLimit}"><div class="help">限制循环次数，避免流程无限运行。</div></div>`; }
    panel.innerHTML = `<div class="drawer-resizer" role="separator" aria-label="调整侧栏宽度"></div><div class="drawer-heading"><strong>${e(title)}</strong><button class="icon-button" id="close-flow-drawer" aria-label="关闭设置">×</button></div><div class="drawer-body ${inspector ? "run-inspector-body" : ""}">${body}</div>`;
    const workspacePicker = panel.querySelector("[data-workspace-input]");
    if (workspacePicker) workspacePicker.onclick = () => act(() => fillWorkspaceDirectory($(`#${workspacePicker.dataset.workspaceInput}`), call));
    if (inspector) {
      $("#run-inspector-meta")._markup = inspectorMetaMarkup();
      $("#run-inspector-rows")._markup = inspectorRowsMarkup();
      $("#run-inspector-live")._markup = inspectorLiveMarkup();
    }
    $("#close-flow-drawer").onclick = () => { if (inspector) panel.style.width = ""; drawer = null; selected = null; renderDrawer(); drawGraph(); };
    const resizer = panel.querySelector(".drawer-resizer"); resizer.onpointerdown = event => { resizer.setPointerCapture(event.pointerId); const start = event.clientX, width = panel.getBoundingClientRect().width; resizer.onpointermove = move => { const limit = .75; panel.style.width = `${Math.max(300, Math.min($("#content").clientWidth * limit, width + start - move.clientX))}px`; }; resizer.onpointerup = () => { resizer.onpointermove = null; }; };
    if (inspector) bindRunInspector();
    else if ($("#open-run-module")) $("#open-run-module").onclick = () => enterModule(drawer.id);
    panel.onclick = event => {
      const file = event.target.closest("[data-workflow-result]");
      const design = event.target.closest("[data-experiment-design]");
      const id = runDetail?.id;
      if (file && id) void act(() => call("openWorkflowResult", { id, name: file.dataset.workflowResult }));
      if (design && id && !workflowActionBusy) void act(async () => {
        workflowActionBusy = true;
        try {
          const result = await editExperimentDesign(call, id, e);
          if (result) {
            await nativeRefresh();
            toast("实验设计已排队，第 " + result.run + " 轮");
          }
        } finally { workflowActionBusy = false; }
      });
    };
    bindDrawer();
  }
  function makeEditor(parent, source, editable, onChange) {
    codeEditor = new EditorView({ parent, state: EditorState.create({ doc: source, extensions: [python(), history(), lineNumbers(), syntaxHighlighting(defaultHighlightStyle), keymap.of([...defaultKeymap, ...historyKeymap]), EditorState.readOnly.of(!editable), EditorView.editable.of(editable), EditorView.lineWrapping, EditorView.theme({ "&": { fontSize: "14px" }, ".cm-content": { fontFamily: 'Consolas, "Microsoft YaHei", monospace' } }), EditorView.updateListener.of(update => { if (update.docChanged) onChange?.(update.state.doc.toString()); })] }) });
  }
  function bindModulePorts() {
    const ports = workflow.modulePorts;
    const fields = moduleFields(workflow);
    const options = direction => fields.map(field => `<label class="checkbox-label"><input type="checkbox" data-module-port="${direction}" value="${e(field.name)}" ${ports[direction].includes(field.name) ? "checked" : ""}><span>${e(field.name)} · ${e(FIELD_TYPES[field.type])}</span></label>`).join("");
    $("#workflow-limit").parentElement.insertAdjacentHTML("afterend", `<div class="module-ports-settings">
      <label class="checkbox-label"><input id="workflow-module-ports" type="checkbox" ${ports ? "checked" : ""}><span>允许其他工作流调用</span></label>
      ${ports ? `<fieldset class="tool-assignment"><legend>模块输入</legend><div class="field-checks">${options("inputs")}</div></fieldset><fieldset class="tool-assignment"><legend>模块输出</legend><div class="field-checks">${options("outputs")}</div></fieldset>` : ""}
    </div>`);
    $("#workflow-module-ports").onchange = event => {
      if (event.target.checked) workflow.modulePorts = { inputs: fields.filter(field => field.name === "input").map(field => field.name), outputs: fields.filter(field => field.name === "output").map(field => field.name) };
      else delete workflow.modulePorts;
      change(); renderDrawer();
    };
    $("#flow-drawer").querySelectorAll("[data-module-port]").forEach(input => input.onchange = () => {
      const direction = input.dataset.modulePort;
      workflow.modulePorts[direction] = [...$("#flow-drawer").querySelectorAll(`[data-module-port="${direction}"]:checked`)].map(field => field.value);
      change();
    });
  }
  function bindModuleNode(node) {
    const candidates = data.workflows.filter(item => item.id !== workflow.id && item.published?.modulePorts && item.published.publishedAt);
    const folders = data.workflowFolders || [];
    const target = resolvedDraft().modules?.[node.id];
    const latest = candidates.find(item => item.id === node.moduleId)?.published;
    const options = candidates.map(item => {
      const name = [workflowFolderPath(folders, item.folderId), item.draft.name].filter(Boolean).join(" / ");
      return `<option value="${e(item.id)}" ${node.moduleId === item.id ? "selected" : ""}>${e(name)}</option>`;
    }).join("");
    const mappings = (direction, title) => {
      const ports = target?.modulePorts?.[direction];
      if (!ports) return "";
      const fields = ports.map(port => {
        const field = target.fields.find(field => field.name === port);
        const available = moduleFields(workflow).filter(option => option.type === field?.type);
        return `<div class="form-field"><label>${e(title)} · ${e(port)}</label><select data-module-map="${direction}" data-module-field="${e(port)}" aria-label="${e(title)} ${e(port)}"><option value="">请选择 State 字段</option>${available.map(option => `<option value="${e(option.name)}" ${node[direction]?.[port] === option.name ? "selected" : ""}>${e(option.name)}</option>`).join("")}</select></div>`;
      });
      for (const port of Object.keys(node[direction] || {}).filter(port => !ports.includes(port))) {
        fields.push(`<div class="form-field"><label>${e(title)} · ${e(port)}（已移除）</label><button type="button" class="button subtle" data-remove-module-map="${direction}" data-module-field="${e(port)}" aria-label="删除 ${e(title)} ${e(port)} 的映射">删除映射</button></div>`);
      }
      return fields.join("");
    };
    $("#node-type").parentElement.insertAdjacentHTML("afterend", `<div class="form-field"><label for="node-module">调用工作流</label>
      <select id="node-module"><option value="">请选择已发布的工作流</option>${options}</select>
      ${node.moduleId && !latest ? `<span class="small-note">${e(target ? `「${target.name}」未开放模块调用` : "引用的工作流暂不可用")}</span>` : ""}
    </div>
    ${node.moduleId ? '<div class="module-actions"><button type="button" class="button subtle" id="open-module-editor">打开源工作流</button></div>' : ""}
    ${mappings("inputs", "模块输入")}${mappings("outputs", "模块输出")}`);
    function selectModule(child) {
      if (!child) {
        delete node.moduleId; delete node.moduleVersion; delete node.inputs; delete node.outputs;
      } else {
        node.moduleId = child.id;
        node.moduleVersion = child.publishedAt;
        node.name = child.name;
        for (const direction of ["inputs", "outputs"]) {
          node[direction] = Object.fromEntries(child.modulePorts[direction].flatMap(port => {
            const type = child.fields.find(field => field.name === port)?.type;
            const parent = moduleFields(workflow).find(field => field.name === port && field.type === type);
            return parent ? [[port, parent.name]] : [];
          }));
        }
      }
      change(); renderDrawer();
    }
    $("#node-module").onchange = event => selectModule(candidates.find(item => item.id === event.target.value)?.published);
    if ($("#open-module-editor")) $("#open-module-editor").onclick = () => enterModule(node.id);
    $("#flow-drawer").querySelectorAll("[data-module-map]").forEach(input => input.onchange = () => {
      const direction = input.dataset.moduleMap;
      node[direction] = { ...node[direction], [input.dataset.moduleField]: input.value };
      change();
    });
    $("#flow-drawer").querySelectorAll("[data-remove-module-map]").forEach(button => button.onclick = () => {
      delete node[button.dataset.removeModuleMap][button.dataset.moduleField];
      change(); renderDrawer();
    });
  }
  function bindDrawer() {
    if (drawer.type === "node") {
      const node = workflow.nodes.find(node => node.id === drawer.id);
      $("#node-config-tab").onclick = () => { drawer.code = false; renderDrawer(); };
      $("#node-code-tab").onclick = () => { drawer.code = true; renderDrawer(); };
      if (drawer.code) { makeEditor($("#node-code-editor"), node.type === "python" ? node.code || "return {}" : node.type === "module" ? generateWorkflowCode(resolvedDraft()) : nodeCode(node), node.type === "python", code => { node.code = code; change(); }); return; }
      $("#node-name").oninput = () => { node.name = $("#node-name").value; change(); };
      if (node.type === "module") bindModuleNode(node);
      if (node.type === "agent") {
        const agentField = $("#node-agent").parentElement;
        const accessOptions = Object.entries({ read: "只读", ...workspaceAccessLabels }).map(([value, label]) =>
          `<option value="${value}" ${node.workspaceAccess === value ? "selected" : ""}>${label}</option>`).join("");
        agentField.insertAdjacentHTML("afterend", `<div class="form-field"><label for="node-workspace-access">工作区权限</label><select id="node-workspace-access"><option value="">沿用任务设置</option>${accessOptions}</select></div>`);
        $("#node-workspace-access").onchange = event => {
          if (event.target.value) node.workspaceAccess = event.target.value;
          else delete node.workspaceAccess;
          change();
        };
        $("#node-read-shared-context").onchange = event => {
          const field = workflow.fields.find(field => field.name === "messages");
          if (event.target.checked && field && (field.type !== "list" || field.reducer !== "append")) {
            event.target.checked = false;
            toast("请将 State 的 messages 字段设置为追加列表。", true);
            return;
          }
          node.readSharedContext = event.target.checked;
          if (node.readSharedContext && !field) workflow.fields.push(structuredClone(messagesField));
          change();
          if (!field && node.readSharedContext) renderDrawer();
        };
        $("#node-workspace-access").parentElement.insertAdjacentHTML("afterend", toolAssignment("可用工具", node.tools || [], "data-node-tool"));
        $("#flow-drawer").querySelectorAll("[data-node-tool]").forEach(input => input.oninput = () => {
          node.tools = checkedTools("data-node-tool");
          change();
        });
      }
      $("#node-type").oninput = () => { node.type = $("#node-type").value; node.code ||= 'return {"output": state.get("input", "")}'; node.updates ||= {}; node.options ||= ["继续", "取消"]; node.question ||= "是否继续？"; node.inputFields ||= []; node.outputField ||= workflow.fields[0]?.name; change(); renderDrawer(); };
      if ($("#node-agent")) $("#node-agent").oninput = () => { node.agentId = $("#node-agent").value; change(); };
      if ($("#node-retain-context")) $("#node-retain-context").oninput = event => {
        if (event.target.checked) node.contextKey = crypto.randomUUID();
        else delete node.contextKey;
        change();
      };
      if ($("#node-prompt")) $("#node-prompt").oninput = () => { node.prompt = $("#node-prompt").value; change(); };
      if ($("#node-output")) $("#node-output").oninput = () => { node.outputField = $("#node-output").value; change(); };
      const choices = $("#flow-drawer .node-field-checks");
      if (choices) choices.oninput = ({ target: input }) => {
        const name = input.dataset.nodeInput;
        const selected = new Set(node.inputFields || []);
        if (input.checked) selected.add(name); else selected.delete(name);
        node.inputFields = [...selected];
        change();
        choices.innerHTML = nodeInputChoices(node);
        choices.querySelector(`[data-node-input="${CSS.escape(name)}"]`)?.focus({ preventScroll: true });
      };
      if ($("#node-updates")) $("#node-updates").oninput = () => { node._updatesText = $("#node-updates").value; try { node.updates = JSON.parse(node._updatesText); delete node.updateError; } catch { node.updateError = true; } change(); };
      if ($("#node-question")) $("#node-question").oninput = () => { node.question = $("#node-question").value; change(); };
      if ($("#node-options")) $("#node-options").oninput = () => { node.options = $("#node-options").value.split("\n").filter(Boolean); change(); };
      $("#delete-node").onclick = () => { workflow.nodes = workflow.nodes.filter(item => item.id !== node.id); workflow.edges = workflow.edges.filter(edge => edge.source !== node.id && edge.target !== node.id); drawer = null; selected = null; selectedNodes.delete(node.id); change(); renderDrawer(); };
    } else if (drawer.type === "edge") {
      const edge = drawer.edge;
      const update = () => {
        const original = JSON.stringify([edge.source, edge.target, edge.condition]);
        const from = $("#edge-source").value, to = $("#edge-target").value;
        const sourceSide = $("#edge-source-side").value || undefined;
        const targetSide = $("#edge-target-side").value || undefined;
        if (edge.source !== from || edge.target !== to || edge.sourceSide !== sourceSide || edge.targetSide !== targetSide) clearEdgeBend(edge);
        edge.source = from; edge.target = to;
        if (sourceSide) edge.sourceSide = sourceSide; else delete edge.sourceSide;
        if (targetSide) edge.targetSide = targetSide; else delete edge.targetSide;
        if ($("#edge-conditional").checked) {
          let value = $("#edge-value")?.value ?? "true";
          try { value = JSON.parse(value); } catch {}
          edge.condition = { field: $("#edge-field")?.value || workflow.fields[0]?.name, op: $("#edge-op")?.value || "eq", value };
        } else delete edge.condition;
        if (JSON.stringify([edge.source, edge.target, edge.condition]) !== original) {
          delete edge.label; delete edge.feedback;
        }
        change();
      };
      $("#flow-drawer").querySelectorAll("input, select").forEach(input => input.oninput = () => { update(); if (["edge-conditional", "edge-op"].includes(input.id)) renderDrawer(); });
      $("#edge-line-style").oninput = event => {
        setLineStyle(edge, event.target.value);
        change();
        renderDrawer();
      };
      $("#edge-action").onclick = () => {
        workflow.edges = workflow.edges.filter(item => item.id !== edge.id);
        selectedEdges.delete(edge.id); drawer = null; change(); renderDrawer();
      };
      $("#edge-reset-route").onclick = () => {
        restoreAutoRoute(edge);
        change();
        renderDrawer();
      };
    } else if (drawer.type === "source") makeEditor($("#full-code-editor"), monitoring ? runDetail?.source || "" : generateWorkflowCode(resolvedDraft()), false);
    else if (drawer.type === "settings") {
      $("#workflow-description").oninput = () => { workflow.description = $("#workflow-description").value; change(); };
      $("#workflow-cwd").oninput = () => { workflow.cwd = $("#workflow-cwd").value; change(); };
      $("#workflow-limit").oninput = () => { workflow.recursionLimit = Number($("#workflow-limit").value); change(); };
      $("#workflow-folder").onclick = () => act(async () => { const folder = await call("pickFolder"); if (folder) { $("#workflow-cwd").value = workflow.cwd = folder; change(); } });
      bindModulePorts();
    } else if (drawer.type === "run") {
      $("#flow-run-folder").onclick = () => act(async () => { const folder = await call("pickFolder"); if (folder) $("#flow-run-cwd").value = folder; });
      if ($("#flow-run-plan-picker")) $("#flow-run-plan-picker").onclick = () => act(async () => {
        const file = await call("pickExperimentPlan");
        const field = $("#flow-run-plan");
        if (file && field) field.value = file;
      });
      $("#start-flow-run").onclick = () => act(async () => {
        const requestedId = selectedId, epoch = monitorEpoch;
        const initialState = {}; for (const input of $("#flow-drawer").querySelectorAll("[data-run-field]")) { const field = workflow.fields.find(field => field.name === input.dataset.runField); initialState[field.name] = field.type === "string" ? input.value : JSON.parse(input.value); }
        const cwd = $("#flow-run-cwd").value; await flush({ force: true });
        if (getView() !== "workflows" || selectedId !== requestedId || epoch !== monitorEpoch) return;
        const result = await call("runWorkflow", { id: selectedId, test: true, cwd, input: typeof initialState.input === "string" && initialState.input || "运行此工作流", initialState });
        if (getView() !== "workflows" || selectedId !== requestedId || epoch !== monitorEpoch) return;
        monitorEpoch++; drawer = null; activeRun = null; runDetail = null; runModulePath = []; checkpointData = { checkpoints: [] }; checkpointSelected = null; checkpointError = ""; awaitedNative = result.run; autoFollow = true; monitoring = true; tab = "graph"; renderWorkflow(); await nativeRefresh(); await syncRun(); toast(`测试已排队，第 ${result.run} 轮`);
      });
    }
  }
  function runDetailMarkup() {
    if (!runDetail) return '<p class="small-note">正在读取…</p>';
    const issue = runIssue(runDetail);
    const files = workflowResultFiles(runDetail, e);
    if (files) return `<div class="flow-run-state">${e(runName(runDetail))}</div>${files}`;
    return `<div class="flow-run-state">${e(runName(runDetail))}${issue ? `<p class="error">${e(issue)}</p>` : ""}</div>${stateMarkup(runDetail.state)}<h3>节点记录</h3>${(runDetail.events || []).filter(event => ["node_start", "node_end", "graph_error"].includes(event.type)).map(event => `<div class="flow-event"><span>${e(event.node || "流程")}</span><span>${event.type === "node_start" ? "开始" : event.type === "node_end" ? "完成" : e(event.error)}</span></div>`).join("")}`;
  }
  function renderRuns() {
    const runs = (data.runs || []).filter(run => run.workflowId === selectedId);
    const actions = $(".flow-tool-actions");
    if (!$("#clear-flow-history")) actions.insertAdjacentHTML("afterbegin", `<button class="button danger" id="clear-flow-history" ${data.online ? "" : "disabled"}>清空记录</button>`);
    $("#clear-flow-history").disabled = !data.online;
    $("#clear-flow-history").onclick = () => act(async () => {
      const result = await confirmHistoryCleanup(call, { clear: true, workflowId: selectedId }, "清空执行记录", "清空", $("#clear-flow-history"));
      if (result?.empty) toast("没有可清理的记录");
      else if (result) await removeRunHistory(result);
    });
    $("#flow-primary").innerHTML = `<div class="flow-runs">${runs.map(run => renderRunRow({
      workflow: true, id: run.id, name: run.name, summary: runIssue(run) || run.summary || runName(run),
      canDelete: run.canDelete, reference: `Autoloop #${run.autoloopRun || "—"}`, agent: "LangGraph", datetime: run.createdAt,
      time: new Date(run.createdAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }),
      statusLabel: runName(run),
      statusClass: ({ done: "completed", failed: "failed", cancelled: "stopped", waiting: "waiting", paused: "waiting", queued: "waiting" })[runStatus(run)] || "running",
    }, e, icon)).join("") || '<div class="empty"><h2>尚无执行记录</h2><p>点击右上角运行，观察节点进度和 State。</p></div>'}</div>`;
    $("#flow-primary").querySelectorAll("[data-delete-history]").forEach(button => button.onclick = () => act(async () => {
      const result = await confirmHistoryCleanup(call, { kind: "workflow", id: button.dataset.historyId, createdAt: button.dataset.historyCreatedAt }, "删除执行记录", "删除", button);
      if (result?.empty) toast("没有可清理的记录");
      else if (result) await removeRunHistory(result);
    }));
    $("#flow-primary").querySelectorAll("[data-flow-run]").forEach(button => button.onclick = () => act(async () => { await chooseRun(button.dataset.flowRun); drawer = { type: "run-detail" }; renderDrawer(); }));
  }
  async function removeRunHistory(result) {
    readEpoch++;
    const requestedId = selectedId;
    monitorEpoch++; activeRun = null; runDetail = null; runModulePath = []; drawer = null; monitoring = false; autoFollow = false; awaitedNative = null; checkpointData = { checkpoints: [] }; checkpointSelected = null; checkpointError = "";
    data = await call("getPlatform");
    if (getView() === "workflows" && selectedId === requestedId) renderWorkflow();
    await nativeRefresh();
    toast(historyCleanupMessage(result), Boolean(result.cleanup.failed));
  }
  async function poll() {
    if (getView() === "agents" && !loading) {
      if (pendingAgentToggle || $(".external-settings")?.contains(document.activeElement)) return;
      try {
        const next = await call("getPlatform");
        if (getView() !== "agents" || pendingAgentToggle || loading) return;
        if (JSON.stringify(next.agents) !== JSON.stringify(data?.agents)) { data = next; renderAgents(true); sidebar("agents"); }
      } catch {}
      return;
    }
    if (loading || deleting || getView() !== "workflows") return;
    if (!selectedId) {
      try { await syncWorkflowCatalog(); } catch {}
      return;
    }
    try {
      const epoch = readEpoch, requestedId = selectedId;
      const next = await call("getPlatform");
      if (epoch !== readEpoch || deleting || getView() !== "workflows" || selectedId !== requestedId) return;
      const previous = data;
      const changed = JSON.stringify(next.runs) !== JSON.stringify(previous?.runs);
      data = next;
      await syncRun();
      if (epoch !== readEpoch || deleting || getView() !== "workflows" || selectedId !== requestedId) return;
      if (changed && tab === "runs") renderRuns();
      if (!monitoring && workflow) {
        const revisionOf = (snapshot, id) => snapshot?.workflows.find(item => item.id === id)?.published?.publishedAt;
        const updatedModules = workflow.nodes.filter(node => node.type === "module" && revisionOf(previous, node.moduleId) !== revisionOf(next, node.moduleId));
        if (updatedModules.length || JSON.stringify(entry()?.moduleSyncErrors) !== JSON.stringify(previous?.workflows.find(item => item.id === selectedId)?.moduleSyncErrors)) {
          renderIssues();
          if (drawer?.type === "node" && !drawer.code && updatedModules.some(node => node.id === drawer.id)) renderDrawer();
        }
      }
      if (activeRun && drawer?.type === "run-detail" && $("#flow-run-detail")) updateMarkup($("#flow-run-detail"), runDetailMarkup());
      if (monitoring && tab === "graph") { drawGraph(); renderWatch(); }
      if (monitoring && tab === "state") updateMarkup($("#flow-primary"), `<div class="state-editor">${stateMarkup(runDetail?.state)}</div>`);
      if (["run-node", "run-all"].includes(drawer?.type) && $("#live-run-inspector")) refreshRunInspector();
      if (tab === "checkpoints") await loadCheckpoints();
    } catch { /* The connection banner is maintained by the main workspace poll. */ }
  }
  setInterval(poll, 1800);
  $("#add-workflow-folder").onclick = () => { if (data) act(() => editFolder("create")); };
  bindWorkflowSidebarDrag($("#item-list"), {
    enabled: () => getView() === "workflows" && Boolean(data) && !loading && !deleting && !workflowActionBusy && !sidebarRename,
    canDrop: canMoveLibraryItem,
    expand: ({ folderId, anchor }) => {
      if (!anchor && closedFolders.delete(folderId)) refreshFolders();
    },
    drop: (source, target) => act(() => moveLibraryItem(source, target)),
  });
  async function openRun(id, run) { loading = true; try { await load(); await selectWorkflow(id); if (run) await chooseRun(run); } finally { loading = false; sidebar("workflows"); } }
  return { mount, sidebar, flush, undo, preferencesChanged, openRun, add: () => act(addWorkflow), known: view => knownViews.includes(view), dispose: disposeEditor, search: () => sidebar(getView()) };
}

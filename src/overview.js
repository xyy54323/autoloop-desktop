import { overviewRows, overviewGraph, currentOverviewRows } from "../shared/overview.mjs";
import { createStateView } from "./state-view.js";
import { setPageContent } from "./page.js";
import { bindWheelZoom } from "./canvas-zoom.js";
import { workflowResultFiles } from "./workflow-results.js";
import { pausedScheduleLabel } from "../shared/run-visuals.mjs";

const statuses = { queued: "排队中", routing: "分配中", running: "运行中", waiting: "待确认", paused: "已暂停", done: "已完成", incomplete: "未完成", failed: "失败", cancelled: "已停止", unknown: "待核实", idle: "等待输出" };
export function createOverview({ escape: e, icon, call, openTask, openAgent, openWorkflow, openInbox, getView }) {
  const $ = selector => document.querySelector(selector);
  let db, rows = [], selected = null, chosenRun = "", epoch = 0, reading = false, zoom = 1, fitPending = true;
  const stateView = createStateView(e, id => db?.platform?.agents.find(agent => agent.id === id)?.name);
  const time = value => value ? new Date(value).toLocaleString("zh-CN", { timeZone: db?.timezone || "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }) : "";
  function mount(snapshot, nativeRuns) {
    selected = null; chosenRun = ""; epoch++; fitPending = true;
    $("#content").classList.add("overview-view");
    $("#toolbar-actions").innerHTML = ""; $("#document-title").textContent = "总览"; $("#status-left").textContent = "";
    setPageContent(`<section class="overview-workspace"><section class="overview-main"><header class="section-header"><h1>总览</h1><button class="button" id="overview-new-task">${icon("plus")}新建任务</button></header><div class="overview-graph-tools"><select id="overview-run" aria-label="查看执行链路"></select><span class="graph-zoom"><button class="icon-button" id="overview-zoom-out" aria-label="缩小总览">−</button><span id="overview-zoom"></span><button class="icon-button" id="overview-zoom-in" aria-label="放大总览">+</button><button class="button subtle" id="overview-fit">适应画布</button></span></div><div id="overview-traces" class="overview-canvas" tabindex="0" aria-label="总览流程图画布"><svg id="overview-graph" role="img" aria-label="任务、调度 Agent、工作流与输出流程图"></svg></div><div id="overview-empty" class="task-list-empty" hidden><h2>还没有运行记录</h2><p>运行任务后，这里会显示执行流程。</p></div></section><aside class="overview-output" aria-label="输出结果" hidden><header><strong>输出结果</strong><button class="icon-button" id="close-overview-output" aria-label="关闭输出结果">×</button></header><div id="overview-output-body"></div></aside></section>`);
    $("#overview-new-task").onclick = () => openTask();
    $("#close-overview-output").onclick = () => { epoch++; selected = null; $(".overview-output").hidden = true; };
    $("#overview-run").onchange = event => { chosenRun = event.target.value; fitPending = true; draw(); };
    const stepZoom = direction => {
      const next = Math.min(1.5, Math.max(.4, zoom + direction * .1));
      if (next === zoom) return;
      zoom = next;
      scale();
    };
    $("#overview-zoom-out").onclick = () => stepZoom(-1);
    $("#overview-zoom-in").onclick = () => stepZoom(1);
    $("#overview-fit").onclick = () => { fitPending = true; draw(); };
    const canvas = $("#overview-traces"); let pan = null;
    bindWheelZoom(canvas, { getZoom: () => zoom, stepZoom, isInteracting: () => pan });
    canvas.onpointerdown = event => {
      if (event.button !== 0 || event.target.closest("[data-overview-node]")) return;
      pan = { x: event.clientX, y: event.clientY, left: canvas.scrollLeft, top: canvas.scrollTop };
      canvas.setPointerCapture(event.pointerId); canvas.classList.add("panning"); event.preventDefault();
    };
    canvas.onpointermove = event => { if (pan) { canvas.scrollLeft = pan.left + pan.x - event.clientX; canvas.scrollTop = pan.top + pan.y - event.clientY; } };
    canvas.onpointerup = canvas.onpointercancel = () => { pan = null; canvas.classList.remove("panning"); };
    canvas.onkeydown = event => { if (event.key === "Escape") { pan = null; canvas.classList.remove("panning"); } };
    update(snapshot, nativeRuns);
  }
  function scale() {
    const svg = $("#overview-graph"); if (!svg) return;
    svg.style.width = `${Number(svg.dataset.width || 1210) * zoom}px`; svg.style.height = `${Number(svg.dataset.height || 420) * zoom}px`;
    $("#overview-zoom").textContent = `${Math.round(zoom * 100)}%`;
  }
  function draw() {
    const svg = $("#overview-graph"); if (!svg) return;
    const shown = chosenRun ? rows.filter(row => row.key === chosenRun) : currentOverviewRows(rows);
    const graph = overviewGraph(shown), byId = new Map(graph.nodes.map(node => [node.id, node]));
    const labelLines = text => {
      const lines = [""]; let length = 0;
      for (const char of String(text)) {
        const size = /[^\x00-\xff]/.test(char) ? 1 : .55;
        if (length + size > 10.5) { if (lines.length === 2) { lines[1] += "…"; break; } lines.push(""); length = 0; }
        lines[lines.length - 1] += char; length += size;
      }
      return lines;
    };
    const path = edge => { const source = byId.get(edge.source), target = byId.get(edge.target), x = source.x + source.width, y = source.y + 43, to = target.x, end = target.y + 43, delta = (to - x) / 2; return `M${x},${y} C${x + delta},${y} ${to - delta},${end} ${to},${end}`; };
    const html = `<defs><marker id="overview-arrow" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M1 1 L8 4.5 L1 8" fill="none" stroke="context-stroke" stroke-width="1.4"/></marker></defs>${graph.columns.map(({ label, x }) => `<text class="overview-column-label" x="${x}" y="30">${label}</text>`).join("")}${graph.edges.map(edge => `<path class="overview-edge ${edge.live ? "live" : ""}" d="${path(edge)}" marker-end="url(#overview-arrow)"/>`).join("")}${graph.nodes.map(node => {
      const row = node.rows.find(row => ["running","routing","waiting"].includes(row.status)) || node.rows[0];
      const enabled = node.type === "output" || node.type === "task" && db.tasks.some(task => task.name === row.task) || node.type === "workflow" && row.canOpenWorkflow || node.type === "dispatch" && ["agent","manual"].includes(row.dispatch.mode);
      const lines = labelLines(node.label), live = ["running","routing"].includes(node.status);
      const subtitle = live && row.schedulePaused ? pausedScheduleLabel : node.type === "event" ? node.source : node.type === "output" && ["done", "incomplete"].includes(row.status) ? String(row.summary).replace(/\s+/g," ").slice(0,13) + (row.summary.length > 13 ? "…" : "") : node.type === "task" ? time(row.createdAt) : node.type === "dispatch" && ["agent", "direct-agent"].includes(row.dispatch.mode) ? `${row.dispatch.mode === "agent" ? "调度" : "执行"} Agent · ${statuses[node.status] || ""}` : node.type === "workflow" && row.dispatch.mode === "direct-agent" ? "直接执行" : statuses[node.status] || "";
      return `<g data-overview-node="${e(node.id)}" data-trace-action="${node.type}" data-trace="${e(row.key)}" class="overview-node ${e(node.status)} ${live ? "live" : ""} ${enabled ? "interactive" : ""}" transform="translate(${node.x},${node.y})" ${enabled ? 'role="button" tabindex="0"' : 'role="group"'} aria-label="${e(node.label + '，' + subtitle)}"><title>${e(node.label + (node.type === "output" ? "：" + row.summary : ""))}</title><rect width="${node.width}" height="86" rx="9"/>${lines.map((line,index) => `<text class="overview-node-title" x="16" y="${lines.length > 1 ? 25 + index * 19 : 34}">${e(line)}</text>`).join("")}<text class="overview-node-note" x="16" y="${lines.length > 1 ? 67 : 62}">${e(subtitle)}</text></g>`;
    }).join("")}`;
    if (svg._markup !== html) {
      svg.innerHTML = html; svg._markup = html;
      svg.querySelectorAll('[data-overview-node][role="button"]').forEach(node => {
        const activate = () => {
          const row = rows.find(row => row.key === node.dataset.trace); if (!row) return;
          const action = node.dataset.traceAction;
          if (action === "output") { selected = row.key; epoch++; $(".overview-output").hidden = false; $("#overview-output-body").textContent = "正在读取…"; $("#overview-output-body")._markup = null; readOutput(); }
          else Promise.resolve(action === "task" ? openTask(row.task) : action === "workflow" ? openWorkflow(row.flow.workflowId, row.flow.id) : row.status === "waiting" && row.dispatch.mode === "manual" ? openInbox() : openAgent()).catch(error => { $("#status-left").textContent = error.message; });
        };
        node.onclick = activate;
        node.onkeydown = event => { if (["Enter"," "].includes(event.key)) { event.preventDefault(); activate(); } };
      });
    }
    svg.setAttribute("viewBox", `0 0 ${graph.width} ${graph.height}`); svg.dataset.width = graph.width; svg.dataset.height = graph.height;
    $("#overview-empty").hidden = Boolean(shown.length); $("#overview-traces").hidden = !shown.length;
    if (fitPending && shown.length) { zoom = Math.min(1, Math.max(.4, ($("#overview-traces").clientWidth - 30) / graph.width)); $("#overview-traces").scrollTop = $("#overview-traces").scrollLeft = 0; fitPending = false; }
    scale();
  }
  async function readOutput() {
    if (reading || !selected || getView() !== "overview") return;
    const row = rows.find(row => row.key === selected), requested = selected, generation = epoch;
    if (!row) return;
    reading = true;
    try {
      let output, run;
      if (row.flow) {
        run = await call("workflowRun", { id: row.flow.id }); output = run.state?.output;
        if (output === undefined || output === null || output === "") output = (["done", "incomplete"].includes(row.status) ? run.summary : run.display?.error ?? run.error) || statuses[row.status] || "等待输出";
      } else {
        const details = await call("runDetails", { id: row.native.id });
        output = details.attempts?.map(attempt => attempt.output).filter(Boolean).join("\n\n---\n\n") || row.summary;
      }
      if (requested !== selected || epoch !== generation || getView() !== "overview") return;
      const html = `<h2>${e(row.taskLabel || row.task)}</h2>${workflowResultFiles(run, e) || stateView({ output }, { title: "", key: "overview-output" })}`, target = $("#overview-output-body");
      if (target._markup !== html) { const open = target.querySelector(".state-raw")?.open; target.innerHTML = html; target._markup = html; if (open) target.querySelector(".state-raw").open = true; }
      target.onclick = event => {
        const file = event.target.closest("[data-workflow-result]");
        if (file && run) void call("openWorkflowResult", { id: run.id, name: file.dataset.workflowResult })
          .catch(error => { $("#status-left").textContent = error.message; });
      };
    } catch (error) {
      if (requested === selected && generation === epoch && getView() === "overview") { $("#overview-output-body").textContent = error.message; $("#overview-output-body")._markup = null; }
    } finally { reading = false; if (selected && (selected !== requested || epoch !== generation)) readOutput(); }
  }
  function update(snapshot, nativeRuns) {
    db = snapshot; rows = overviewRows(db, nativeRuns);
    const select = $("#overview-run");
    const options = '<option value="">最近执行</option>' + rows.map(row => `<option value="${e(row.key)}">${e(row.taskLabel || row.task)} · ${e(time(row.createdAt))} · ${e(statuses[row.status] || row.status)}</option>`).join("");
    if (select._markup !== options) { select.innerHTML = options; select._markup = options; if (!rows.some(row => row.key === chosenRun)) chosenRun = ""; select.value = chosenRun; }
    draw(); if (selected) readOutput();
  }
  return { mount, update };
}

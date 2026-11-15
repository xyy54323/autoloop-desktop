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
import { scheduleOf } from "../shared/schedule.mjs";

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
let view = "tasks";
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
let allowedClose = false;
const viewNames = {
  tasks: "任务",
  inbox: "待确认",
  history: "运行记录",
  agents: "智能体",
};
const active = (run) => ["claimed", "queued", "unknown"].includes(run.state);
const stateLabel = (run) =>
  ({
    claimed: "运行中",
    queued: run.attempts ? "等待重试" : "排队中",
    unknown: "状态待核实",
    done: "已完成",
    nothing: "无需处理",
    cancelled: "已停止",
  })[run.state] ?? run.state;
const stateClass = (run) => {
  if (run.state === "claimed") return "running";
  if (run.state === "queued" || run.state === "unknown") return "waiting";
  if (run.state === "cancelled") return "stopped";
  if (run.error) return "failed";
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
const allRuns = () =>
  [
    ...new Map(
      [...(db?.state?.runs ?? []), ...olderRuns].map((run) => [run.id, run]),
    ).values(),
  ].sort((a, b) => b.id - a.id);
const currentTask = () => db?.tasks.find((task) => task.name === selectedTask);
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

function setDirty(value = true) {
  dirty = value;
  $("#dirty-indicator").hidden = !value;
  if (view === "tasks" && editor)
    $("#status-left").textContent =
      `${editor.state.doc.length.toLocaleString("zh-CN")} 字${dirty ? " · 未保存" : ""}`;
}

async function leave() {
  if (!dirty) return true;
  return window.desk.call("confirm", { message: "更改尚未保存，放弃更改？" });
}

async function action(work) {
  if (busy) return;
  busy = true;
  const enabled = [
    ...document.querySelectorAll(
      "#toolbar-actions button:not(:disabled), .choice-buttons button:not(:disabled), .card-response button:not(:disabled)",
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
          `<button class="list-item ${selectedAgent === item.id ? "selected" : ""}" data-agent="${escape(item.id)}">${icon("agent")}<span class="item-title">${escape(item.name)}</span></button>`,
      );
  } else {
    $("#list-label").textContent = view === "tasks" ? "任务列表" : "工作区任务";
    $("#search").placeholder = "搜索任务";
    $("#add-item").hidden = false;
    $("#add-item").setAttribute("aria-label", "新建任务");
    items = (db?.tasks ?? [])
      .filter((task) => task.name.toLowerCase().includes(query))
      .map((task) => {
        const running = db?.state?.runs.some(
          (run) => run.rule === task.name && active(run),
        );
        return `<button class="list-item ${view === "tasks" && selectedTask === task.name ? "selected" : ""}" data-task="${escape(task.name)}">${icon("file")}<span class="item-title">${escape(task.name)}</span>${running ? '<span class="tiny-dot"></span>' : ""}</button>`;
      });
  }
  $("#item-list").innerHTML = items.length
    ? items.join("")
    : `<div class="list-placeholder">${query ? "没有匹配项" : view === "agents" ? "暂无智能体" : "尚未添加任务"}</div>`;
  $("#item-list")
    .querySelectorAll("[data-task]")
    .forEach(
      (button) => (button.onclick = () => openTask(button.dataset.task)),
    );
  $("#item-list")
    .querySelectorAll("[data-agent]")
    .forEach(
      (button) => (button.onclick = () => openAgent(button.dataset.agent)),
    );
  document
    .querySelectorAll(".nav-item")
    .forEach((button) =>
      button.classList.toggle("active", button.dataset.view === view),
    );
  $("#section-title").textContent = viewNames[view];
  $("#window-caption").textContent = viewNames[view];
}

async function openTask(name = null) {
  if (!(await leave())) return;
  view = "tasks";
  selectedTask = name;
  selectedRun = null;
  dirty = false;
  render();
}

async function openAgent(id = null) {
  if (!(await leave())) return;
  view = "agents";
  selectedAgent = id;
  dirty = false;
  render();
}

function renderTask() {
  const task = currentTask();
  if (selectedTask && !task) selectedTask = null;
  const schedule = scheduleOf(task);
  formRevision = db.revision;
  $("#document-title").textContent = task?.name || "新建任务";
  const line = currentLine();
  $("#toolbar-actions").innerHTML =
    `${task ? `<button class="icon-button" id="delete-task" title="删除任务" aria-label="删除任务">${icon("trash")}</button><button class="button" id="pause-task" ${db.state ? "" : "disabled"}>${icon(line?.paused ? "play" : "pause")}${line?.paused ? "恢复" : "暂停"}</button>` : ""}<button class="button" id="save-task">保存</button><button class="button primary" id="run-task" ${db.state ? "" : "disabled"}>${icon("play")}运行</button>`;
  $("#content").innerHTML = `<article class="document">
    <div class="eyebrow">${task ? "TASK" : "NEW TASK"}</div>
    <input class="document-title-input" id="task-name" aria-label="任务名称" placeholder="未命名任务" value="${escape(task?.name ?? "")}" maxlength="100" ${task ? "readonly" : ""}>
    <div class="metadata">
      <div class="meta-row"><span class="meta-label">${icon("agent")}智能体</span><div class="meta-control"><select id="task-agent" aria-label="执行智能体">${db.agents.map((agent) => `<option value="${escape(agent.id)}" ${agent.id === task?.to ? "selected" : ""}>${escape(agent.name)}</option>`).join("")}</select><span class="small-note" id="access-note"></span></div></div>
      <div class="meta-row"><span class="meta-label">${icon("folder")}工作目录</span><div class="meta-control"><input class="folder-input" id="task-cwd" aria-label="工作目录" placeholder="选择任务使用的文件夹" value="${escape(task?.cwd ?? "")}"><button class="icon-button" id="pick-folder" aria-label="选择文件夹" title="选择文件夹">${icon("folder")}</button></div></div>
      <div class="meta-row schedule-row"><span class="meta-label">${icon("clock")}执行时间</span><div class="meta-control schedule-controls"><select id="task-schedule" aria-label="执行周期"><option value="manual">手动运行</option><option value="daily">每天</option><option value="weekly">每周</option><option value="monthly">每月</option><option value="hourly">每小时</option></select><span id="custom-schedule-label" hidden>高级定时</span><select id="task-weekday" aria-label="星期" hidden>${[1, 2, 3, 4, 5, 6, 0].map((day, index) => `<option value="${day}">星期${["一", "二", "三", "四", "五", "六", "日"][index]}</option>`).join("")}</select><select id="task-monthday" aria-label="每月日期" hidden>${Array.from({ length: 31 }, (_, day) => `<option value="${day + 1}">${day + 1} 号</option>`).join("")}</select><input id="task-time" type="time" aria-label="执行时刻" value="${schedule.time}" hidden><select id="task-minute" aria-label="每小时的分钟" hidden>${Array.from({ length: 60 }, (_, minute) => `<option value="${minute}">${String(minute).padStart(2, "0")}</option>`).join("")}</select><span id="minute-unit" hidden>分</span><span class="small-note" id="timezone" hidden>${db.timezone === "Asia/Shanghai" ? "北京时间" : escape(db.timezone)}</span></div></div>
      <div class="schedule-help small-note" id="monthday-note" hidden>没有所选日期的月份会跳过。</div>
      <details class="schedule-advanced" id="schedule-advanced"><summary>高级设置</summary><label class="checkbox-label"><input type="checkbox" id="task-custom-cron" ${schedule.mode === "cron" ? "checked" : ""}>使用 Cron 表达式</label><div class="advanced-cron" id="task-cron-fields" hidden><input class="cron-input" id="task-cron" aria-label="Cron 表达式" placeholder="0 9 * * *" value="${escape(schedule.cron)}"><span class="small-note">用于复杂的执行周期</span></div></details>
    </div>
    <div class="section-label">任务内容</div>
    <div id="form-error" class="form-error" hidden></div>
    <div class="editor-wrap" id="task-editor"></div>
    <div class="editor-foot"><label class="checkbox-label"><input type="checkbox" id="task-resume" ${task?.resume ? "checked" : ""}>沿用上一次会话</label><span>Markdown · Ctrl+S 保存</span></div>
    <div id="task-activity" class="task-activity" ${task ? "" : "hidden"}></div>
  </article>`;
  $("#task-schedule").value =
    schedule.mode === "cron" ? "manual" : schedule.mode;
  $("#task-weekday").value = schedule.weekday;
  $("#task-monthday").value = schedule.monthday;
  $("#task-minute").value = schedule.minute;
  const updateSchedule = () => {
    const advanced = $("#task-custom-cron").checked;
    const mode = advanced ? "cron" : $("#task-schedule").value;
    $("#task-schedule").hidden = advanced;
    $("#custom-schedule-label").hidden = !advanced;
    $("#task-time").hidden = !["daily", "weekly", "monthly"].includes(mode);
    $("#task-weekday").hidden = mode !== "weekly";
    $("#task-monthday").hidden = mode !== "monthly";
    $("#task-minute").hidden = $("#minute-unit").hidden = mode !== "hourly";
    $("#timezone").hidden = mode === "manual";
    $("#monthday-note").hidden =
      mode !== "monthly" || Number($("#task-monthday").value) <= 28;
    $("#task-cron-fields").hidden = !advanced;
    $("#schedule-advanced summary").textContent = advanced
      ? "高级设置 · 自定义定时"
      : "高级设置";
  };
  const updateAccess = () => {
    const agent = db.agents.find((item) => item.id === $("#task-agent").value);
    $("#access-note").textContent =
      agent?.access === "read" ? "只读" : "工作目录可写";
  };
  updateSchedule();
  updateAccess();
  editor = new EditorView({
    parent: $("#task-editor"),
    state: EditorState.create({
      doc: task?.prompt ?? "",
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
  for (const input of $("#content").querySelectorAll("input, select"))
    input.addEventListener("input", () => {
      setDirty();
      updateSchedule();
      updateAccess();
    });
  $("#pick-folder").onclick = () =>
    action(async () => {
      const folder = await window.desk.call("pickFolder");
      if (folder) {
        $("#task-cwd").value = folder;
        setDirty();
      }
    });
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
  if ($("#delete-task"))
    $("#delete-task").onclick = () =>
      action(async () => {
        if (
          !(await window.desk.call("confirm", {
            message: `删除任务“${selectedTask}”？已有运行记录会保留。`,
          }))
        )
          return;
        db = await window.desk.call("deleteTask", {
          revision: formRevision,
          name: selectedTask,
        });
        dirty = false;
        selectedTask = db.tasks[0]?.name ?? null;
        render();
        toast("任务已删除");
      });
  renderTaskActivity();
  setDirty(dirty);
}

async function saveTask(notify = true) {
  const input = {
    revision: formRevision,
    originalName: currentTask()?.name,
    name: $("#task-name").value,
    agent: $("#task-agent").value,
    cwd: $("#task-cwd").value,
    prompt: editor.state.doc.toString(),
    schedule: $("#task-custom-cron").checked
      ? "cron"
      : $("#task-schedule").value,
    time: $("#task-time").value,
    weekday: $("#task-weekday").value,
    monthday: $("#task-monthday").value,
    minute: $("#task-minute").value,
    cron: $("#task-cron").value,
    resume: $("#task-resume").checked,
  };
  db = await window.desk.call("saveTask", input);
  selectedTask = input.name.trim();
  dirty = false;
  render();
  if (notify) toast("已保存");
}

function renderTaskActivity() {
  if (!$("#task-activity") || !selectedTask) return;
  const runs = allRuns()
    .filter((run) => run.rule === selectedTask)
    .slice(0, 4);
  const line = currentLine();
  $("#task-activity").innerHTML =
    `<div class="section-label">最近运行${line?.paused ? '<span class="small-note"> · 已暂停</span>' : line?.next ? `<span class="small-note"> · 下次 ${escape(date(line.next))}</span>` : ""}</div>${runs.length ? runs.map((run) => `<div class="activity-row"><span class="state-text ${stateClass(run)}">${escape(stateLabel(run))}</span><span class="result">${escape(run.summary || run.error || "等待执行结果")}</span><time>${escape(date(run.createdAt))}</time>${active(run) ? `<button class="icon-button" data-stop="${run.id}" aria-label="停止任务" title="停止">${icon("stop")}</button>` : `<button class="icon-button" data-run="${run.id}" aria-label="查看运行记录" title="查看记录">${icon("chevron")}</button>`}</div>`).join("") : '<div class="small-note">尚无运行记录</div>'}`;
  bindRunButtons($("#task-activity"));
}

function renderInbox() {
  const cards = db.state?.cards ?? [];
  $("#document-title").textContent = "待你决定";
  $("#toolbar-actions").innerHTML = "";
  $("#status-left").textContent = `${cards.length} 条待处理`;
  $("#content").innerHTML =
    `<article class="document"><div class="eyebrow">INBOX</div><div class="section-header"><h1>待确认</h1><span class="number">${String(cards.length).padStart(2, "0")}</span></div>${cards.length ? cards.map((card) => `<section class="card-document" data-card="${card.id}"><div class="card-meta"><span>${escape(card.rule || "工作区通知")}</span><span>${escape(date(card.createdAt))}</span><span>#${card.id}</span></div><h2>${escape(card.title)}</h2><div class="card-text">${escape(card.text)}</div><div class="choice-buttons">${card.options.map((option, index) => `<button class="button ${card.recommend === index ? "primary" : ""}" data-choice="${index}" ${db.state ? "" : "disabled"}>${escape(option)}</button>`).join("")}<button class="button subtle" data-resolve>结束此事项</button></div>${card.kind === "ask" ? '<form class="card-response"><input name="answer" placeholder="或输入其他回答…" aria-label="其他回答" maxlength="10000"><button class="button" type="submit">发送</button></form>' : ""}</section>`).join("") : `<div class="empty">${icon("check")}<h2>暂时没有需要确认的事</h2><p>智能体需要你决定时，会出现在这里。</p></div>`}</article>`;
  for (const section of $("#content").querySelectorAll("[data-card]")) {
    const id = Number(section.dataset.card);
    section.querySelectorAll("[data-choice]").forEach(
      (button) =>
        (button.onclick = () =>
          action(async () => {
            await window.desk.call("answer", {
              id,
              choice: Number(button.dataset.choice),
            });
            await refresh();
            render();
            toast("已回答，任务将继续执行");
          })),
    );
    section.querySelector("[data-resolve]").onclick = () =>
      action(async () => {
        if (
          !(await window.desk.call("confirm", {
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
      }),
  );
  root.querySelectorAll("[data-stop]").forEach(
    (button) =>
      (button.onclick = () =>
        action(async () => {
          if (
            !(await window.desk.call("confirm", { message: "停止这次执行？" }))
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
  const spending = db.state?.spending?.today;
  $("#document-title").textContent = "全部记录";
  $("#toolbar-actions").innerHTML = "";
  $("#status-left").textContent = `已加载 ${runs.length} 条记录`;
  $("#content").innerHTML =
    `<article class="document"><div class="eyebrow">ACTIVITY</div><div class="section-header"><h1>运行记录</h1><span class="number">${String(runs.length).padStart(2, "0")}</span></div><div class="history-summary"><span>今日完成 <strong>${spending?.rounds ?? 0}</strong>轮</span><span><strong>${number(spending?.tokens)}</strong>Token</span><span>${spending?.missingCost ? "费用未上报" : spending?.cost ? `$${spending.cost.toFixed(4)}` : ""}</span></div>${runs.length ? `<div class="history-cards">${runs.map((run) => `<button class="history-row" data-run="${run.id}"><span class="history-card-top"><span class="history-name">${escape(run.rule)}</span><span class="state-text ${stateClass(run)}">${escape(stateLabel(run))}</span></span><span class="history-result">${escape(run.summary || run.error || "等待执行结果")}</span><span class="history-card-meta"><span>#${run.id}</span><span>${icon("agent")}${escape(db.agents.find((agent) => agent.id === run.agent)?.name || run.agent)}</span><time datetime="${escape(run.createdAt)}">${icon("clock")}${escape(date(run.createdAt))}</time><span class="history-open">查看详情${icon("chevron")}</span></span></button>`).join("")}</div>` : `<div class="empty">${icon("clock")}<h2>还没有运行记录</h2><p>执行任务后，在这里查看结果。</p></div>`}${hasMore ? '<button class="button load-more" id="load-more">加载更早记录</button>' : ""}</article>`;
  bindRunButtons($("#content"));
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

async function renderRecord() {
  const id = selectedRun;
  const run = allRuns().find((item) => item.id === id);
  $("#document-title").textContent = `运行 #${id}`;
  $("#toolbar-actions").innerHTML =
    run && active(run)
      ? `<button class="button danger" data-stop="${id}">${icon("stop")}停止</button>`
      : "";
  bindRunButtons($("#toolbar-actions"));
  $("#content").innerHTML =
    `<article class="document"><button class="button subtle back-button" id="back-history">${icon("arrow")}运行记录</button><div class="eyebrow">RUN #${id}</div><h1 class="record-title">${escape(run?.rule || "运行详情")}</h1><div class="record-meta"><span>${escape(run ? stateLabel(run) : "")}</span><span>${escape(date(run?.createdAt))}</span><span>${escape(db.agents.find((agent) => agent.id === run?.agent)?.name || run?.agent || "")}</span></div><div id="record-output" class="markdown"><p class="muted">正在读取…</p></div><details class="details-toggle"><summary>执行详情</summary><pre id="record-timeline" class="timeline"></pre></details></article>`;
  $("#back-history").onclick = () => {
    selectedRun = null;
    render();
  };
  try {
    const result = await window.desk.call("runDetails", { id });
    if (view !== "history" || selectedRun !== id) return;
    const output =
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
  $("#content").innerHTML =
    `<article class="document"><div class="eyebrow">AGENTS</div><div class="section-header"><h1>智能体</h1><span class="number">${String(db.agents.length).padStart(2, "0")}</span></div>${db.agents
      .map((agent) => {
        const online = db.state?.agents.find(
          (item) => item.id === agent.id,
        )?.online;
        return `<div class="agent-row" data-agent="${escape(agent.id)}" role="button" tabindex="0"><div class="agent-monogram">d.</div><div class="agent-body"><h2>${escape(agent.name)}</h2><p>DeepSeek Harness · ${agent.access === "read" ? "只读" : agent.access === "full" ? "完整权限" : "工作目录可写"} · ${agent.timeout} 分钟</p></div><span class="agent-presence"><span class="connection-dot ${online ? "online" : ""}"></span>${online ? "在线" : "离线"}</span>${icon("chevron")}</div>`;
      })
      .join("")}</article>`;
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
  formRevision = db.revision;
  $("#document-title").textContent = agent?.name || "新建智能体";
  $("#toolbar-actions").innerHTML =
    `${agent && db.agents.length > 1 ? `<button class="icon-button" id="delete-agent" title="删除智能体" aria-label="删除智能体">${icon("trash")}</button>` : ""}<button class="button primary" id="save-agent">保存</button>`;
  $("#status-left").textContent = "智能体配置";
  $("#content").innerHTML =
    `<article class="document"><button class="button subtle back-button" id="back-agents">${icon("arrow")}全部智能体</button><div class="eyebrow">${agent ? "AGENT" : "NEW AGENT"}</div><h1>${agent ? "编辑智能体" : "添加智能体"}</h1><div class="agent-info">执行工具：DeepSeek Harness<br>复用本机安装与模型配置，每次任务独立执行。</div><div class="form-field"><label for="agent-name">名称</label><input id="agent-name" placeholder="例如：笔记助手" value="${escape(agent?.name || "")}" maxlength="100"></div><div class="form-field"><label for="agent-access">权限</label><select id="agent-access"><option value="read">只读</option><option value="edit">工作目录可写</option></select><div class="help">在任务内容中说明角色与工作要求。</div></div><div class="form-columns"><div class="form-field"><label for="agent-timeout">单次执行上限（分钟）</label><input type="number" id="agent-timeout" min="1" max="180" value="${agent?.timeout ?? 30}"></div><div class="form-field"><label for="agent-parallel">同时执行数量</label><input type="number" id="agent-parallel" min="1" max="8" value="${agent?.maxActive ?? 1}"></div></div><div id="form-error" class="form-error"></div></article>`;
  $("#agent-access").value = agent?.access === "edit" ? "edit" : "read";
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
        if (
          !(await window.desk.call("confirm", {
            message: `删除智能体“${agent.name}”？`,
          }))
        )
          return;
        db = await window.desk.call("deleteAgent", {
          id: agent.id,
          revision: formRevision,
        });
        dirty = false;
        selectedAgent = undefined;
        render();
        toast("已删除");
      });
}

async function saveAgent() {
  db = await window.desk.call("saveAgent", {
    id: selectedAgent,
    revision: formRevision,
    name: $("#agent-name").value,
    access: $("#agent-access").value,
    timeout: $("#agent-timeout").value,
    maxActive: $("#agent-parallel").value,
  });
  dirty = false;
  selectedAgent = undefined;
  render();
  toast("已保存");
}

function render() {
  if (!db) return;
  editor?.destroy();
  editor = null;
  renderSidebar();
  renderConnection();
  $("#dirty-indicator").hidden = !dirty;
  if (view === "tasks") renderTask();
  if (view === "inbox") renderInbox();
  if (view === "history") renderHistory();
  if (view === "agents") renderAgents();
}

async function refresh(initial = false) {
  if (refreshing) return;
  refreshing = true;
  try {
    const next = await window.desk.call("snapshot");
    const previousRunState = db?.state?.runs.find(
      (run) => run.id === selectedRun,
    )?.state;
    const revisionChanged = db && next.revision !== db.revision;
    const stateChanged =
      !db ||
      next.state?.seq !== db.state?.seq ||
      Boolean(next.state) !== Boolean(db.state);
    db = next;
    if (olderRuns.length === 0) {
      nextBefore = db.state?.nextBefore;
      hasMore = db.state?.hasMore ?? false;
    }
    if (initial) {
      selectedTask = db.tasks[0]?.name ?? null;
      render();
    } else {
      renderConnection();
      renderSidebar();
      if (revisionChanged && !dirty && !busy) render();
      else if (view === "tasks") renderTaskActivity();
      else if (
        stateChanged &&
        view === "inbox" &&
        !$("#content").contains(document.activeElement)
      )
        renderInbox();
      else if (stateChanged && view === "history" && !selectedRun)
        renderHistory();
      else if (
        view === "history" &&
        selectedRun &&
        previousRunState !==
          db.state?.runs.find((run) => run.id === selectedRun)?.state
      )
        renderRecord();
      else if (stateChanged && view === "agents" && selectedAgent === undefined)
        renderAgents();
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
$("#add-item").onclick = () => (view === "agents" ? openAgent() : openTask());
$("#search").addEventListener("input", renderSidebar);
$("#open-settings").onclick = () =>
  action(() => window.desk.call("openFolder"));
window.desk.onShortcut((type) => {
  if (type === "new-task") openTask();
  else if (type === "save" && view === "tasks") action(saveTask);
  else if (type === "save" && view === "agents" && selectedAgent !== undefined)
    action(saveAgent);
});
document.addEventListener("click", (event) => {
  if (event.target.closest("a")) event.preventDefault();
});
window.addEventListener("beforeunload", (event) => {
  if (!dirty || allowedClose) return;
  event.preventDefault();
  event.returnValue = false;
  window.desk
    .call("confirm", { message: "更改尚未保存，仍然关闭？" })
    .then((confirmed) => {
      if (confirmed) {
        allowedClose = true;
        window.close();
      }
    });
});
await refresh(true);
setInterval(() => refresh(), 2200);

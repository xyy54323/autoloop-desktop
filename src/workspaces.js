import { confirmAction } from "./dialog.js";
import { setPageContent } from "./page.js";

const referenceLabel = reference => `${reference.kind === "task" ? "任务" : "工作流"} · ${reference.name}`;

export async function chooseWorkspace(call) {
  const { workspaces } = await call("listWorkspaces");
  if (!workspaces.length) throw new Error("请先在左侧「工作区」登记一个目录。");
  const dialog = document.createElement("dialog");
  dialog.className = "app-confirm";
  dialog.setAttribute("aria-labelledby", "workspace-picker-heading");
  dialog.innerHTML = `<div class="confirm-heading"><h2 id="workspace-picker-heading">选择工作区</h2></div>
    <div class="form-field workspace-picker"><label for="workspace-choice">工作区</label><select id="workspace-choice"></select><span class="small-note"></span></div>
    <div class="confirm-actions"><button type="button" class="button" data-cancel>取消</button><button type="button" class="button primary" data-choose>选择</button></div>`;
  const select = dialog.querySelector("select");
  const preview = dialog.querySelector(".small-note");
  const previousFocus = document.activeElement;
  for (const [index, workspace] of workspaces.entries()) select.add(new Option(workspace.name, index));
  const showPath = () => { preview.textContent = workspaces[select.selectedIndex].cwd; };
  select.onchange = showPath;
  showPath();
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener("close", () => {
      const cwd = dialog.returnValue === "choose" ? workspaces[select.selectedIndex].cwd : null;
      dialog.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
      resolve(cwd);
    }, { once: true });
    dialog.querySelector("[data-cancel]").onclick = () => dialog.close();
    dialog.querySelector("[data-choose]").onclick = () => dialog.close("choose");
    dialog.showModal();
  });
}

export async function fillWorkspaceDirectory(input, call) {
  const cwd = await chooseWorkspace(call);
  if (cwd && input.isConnected) {
    input.value = cwd;
    input.dispatchEvent(new Event("input"));
  }
}

export function mountWorkspaces({ call, escape, toast }) {
  setPageContent(`<article class="document platform-document workspace-catalog">
    <header class="section-header"><div><h1>工作区</h1><div id="workspace-count" class="small-note" role="status">正在读取工作区…</div></div><button class="button primary" type="button" id="workspace-add" disabled>新增工作区</button></header>
    <form id="workspace-editor" class="workspace-editor" hidden>
      <h2 id="workspace-editor-title"></h2>
      <div class="form-field"><label for="workspace-name">名称</label><input id="workspace-name" maxlength="40" required></div>
      <div class="form-field"><label for="workspace-directory">工作目录</label><div class="input-action"><input id="workspace-directory" required><button type="button" class="button" id="workspace-browse">浏览</button></div></div>
      <div class="confirm-actions"><button type="button" class="button" id="workspace-cancel">取消</button><button class="button primary" type="submit">保存</button></div>
    </form>
    <div class="workspace-rows" id="workspace-rows"></div>
    <section id="workspace-candidates" hidden><h2>可登记目录</h2><div class="workspace-rows"></div></section>
  </article>`);
  const page = document.querySelector(".workspace-catalog");
  const get = selector => page.querySelector(selector);
  const form = get("#workspace-editor"), name = get("#workspace-name"), directory = get("#workspace-directory");
  const rows = get("#workspace-rows"), candidates = get("#workspace-candidates");
  let data, editing, busy = false, read = 0;

  const details = entry => `<p class="workspace-directory">${escape(entry.cwd)}</p>
    ${entry.references.length ? `<div class="workspace-references">${entry.references.map(reference => `<span>${escape(referenceLabel(reference))}</span>`).join("")}</div>` : ""}`;
  function show(next) {
    if (!page.isConnected || JSON.stringify(next) === JSON.stringify(data)) return;
    data = next;
    get("#workspace-add").disabled = false;
    get("#workspace-count").textContent = `${data.workspaces.length} 个已登记工作区`;
    rows.innerHTML = data.workspaces.map((entry, index) => `<div class="workspace-row">
      <div class="workspace-row-details"><strong>${escape(entry.name)}</strong><span class="workspace-source">${entry.feishu ? "已登记到飞书" : "本机"}</span>${details(entry)}</div>
      <div class="workspace-row-actions">
        <button type="button" class="button subtle" data-workspace-action="open" data-workspace-index="${index}">打开目录</button>
        <button type="button" class="button subtle" data-workspace-action="edit" data-workspace-index="${index}">编辑</button>
        <button type="button" class="button subtle" data-workspace-action="remove" data-workspace-index="${index}">移除登记</button>
      </div></div>`).join("") || '<p class="small-note">还没有登记的工作区。</p>';
    candidates.hidden = data.candidates.length === 0;
    candidates.querySelector(".workspace-rows").innerHTML = data.candidates.map((entry, index) => `<div class="workspace-row">
      <div class="workspace-row-details">${details(entry)}</div><button type="button" class="button" data-workspace-candidate="${index}">登记</button>
    </div>`).join("");
  }
  async function refresh() {
    if (busy || !page.isConnected) return;
    const request = ++read;
    try {
      const next = await call("listWorkspaces");
      if (request === read && !busy) show(next);
    } catch (error) {
      if (!data && page.isConnected) get("#workspace-count").textContent = error.message;
    }
  }
  function edit(entry, cwd = "") {
    editing = entry;
    get("#workspace-editor-title").textContent = entry ? "编辑工作区" : "新增工作区";
    name.value = entry?.name || cwd.split(/[\\/]/).filter(Boolean).at(-1) || "";
    directory.value = entry?.cwd || cwd;
    form.hidden = false;
    name.focus();
    name.select();
  }
  async function action(work) {
    if (busy) return;
    busy = true;
    read++;
    try { await work(); }
    catch (error) { if (page.isConnected) toast(error.message, true); }
    finally { busy = false; void refresh(); }
  }
  function impact(entry, remove) {
    const parts = [remove ? `移除「${entry.name}」的工作区登记？` : `更改「${entry.name}」的登记目录？`];
    if (entry.references.length) parts.push(...entry.references.map(referenceLabel), "如需改用其他目录，请在上述设置中重新选择。");
    if (entry.feishu) parts.push(remove ? "此工作区将从飞书任务发布选项中移除。" : "飞书任务发布将使用新的登记目录。");
    return confirmAction({ title: remove ? "移除工作区登记" : "更改工作目录", message: parts.join("\n"), confirmLabel: remove ? "移除登记" : "更改目录", danger: remove });
  }
  get("#workspace-add").onclick = () => { if (!busy) edit(); };
  get("#workspace-cancel").onclick = () => { if (!busy) form.hidden = true; };
  get("#workspace-browse").onclick = () => action(async () => {
    const cwd = await call("pickFolder");
    if (cwd) directory.value = cwd;
  });
  form.onsubmit = event => {
    event.preventDefault();
    const next = { name: name.value.trim(), cwd: directory.value.trim() };
    void action(async () => {
      const current = await call("listWorkspaces");
      const entry = editing && current.workspaces.find(item => item.id === editing.id && item.feishu === editing.feishu);
      if (editing && (!entry || entry.name !== editing.name || entry.cwd !== editing.cwd))
        throw new Error("工作区已变化，请重新打开编辑。");
      const input = { ...next, id: entry?.id, revision: current.revision };
      if (entry && entry.cwd !== input.cwd && !await impact(entry, false)) return;
      if (entry?.feishu) await call("feishuSaveWorkspace", { ...input, expected: entry });
      else await call("saveLocalWorkspace", input);
      form.hidden = true;
      toast("工作区已保存");
    });
  };
  rows.onclick = event => {
    const button = event.target.closest("[data-workspace-action]");
    if (!button || busy) return;
    const entry = data.workspaces[Number(button.dataset.workspaceIndex)];
    const kind = button.dataset.workspaceAction;
    if (kind === "edit") { edit(entry); return; }
    void action(async () => {
      if (kind === "open") { await call("openWorkspaceFolder", { id: entry.id, feishu: entry.feishu }); return; }
      const current = await call("listWorkspaces");
      const target = current.workspaces.find(item => item.id === entry.id && item.feishu === entry.feishu);
      if (!target) throw new Error("工作区已移除，请刷新。");
      if (!await impact(target, true)) return;
      if (target.feishu) await call("feishuDeleteWorkspace", { id: target.id, expected: target });
      else await call("removeLocalWorkspace", { id: target.id, revision: current.revision });
      if (editing?.id === target.id) form.hidden = true;
      toast("已移除工作区登记");
    });
  };
  candidates.onclick = event => {
    const button = event.target.closest("[data-workspace-candidate]");
    if (button && !busy) edit(null, data.candidates[Number(button.dataset.workspaceCandidate)].cwd);
  };
  return refresh;
}

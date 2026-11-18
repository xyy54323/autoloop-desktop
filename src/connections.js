import { setPageContent } from "./page.js";
import { confirmAction } from "./dialog.js";

const phases = { disconnected: "未连接", connecting: "连接中", connected: "已连接", failed: "连接失败" };

export function mountConnections({ call, icon, toast, refresh }) {
  setPageContent(`<article class="document platform-document">
    <h1>消息接入</h1>
    <div class="external-list message-connections">
      <section class="external-item" aria-label="飞书">
        <div class="external-row">
          <button class="external-expand" type="button" aria-expanded="false" aria-controls="feishu-settings">
            <span class="external-mark feishu">${icon("messages")}</span>
            <span class="external-copy">
              <span class="external-name">飞书</span>
              <span class="external-status"><span class="connection-dot"></span><span data-connection-status role="status">正在读取…</span></span>
            </span>
            ${icon("chevron")}
          </button>
          <button class="connection-switch" type="button" id="feishu-switch" role="switch" aria-label="启用飞书接入" aria-checked="false" disabled><span aria-hidden="true"></span></button>
        </div>
        <div class="external-settings" id="feishu-settings" hidden>
          <form id="feishu-form">
            <div class="form-columns">
              <div class="form-field"><label for="feishu-app-id">App ID</label><input id="feishu-app-id" required autocomplete="off" spellcheck="false" maxlength="84" placeholder="cli_…"></div>
              <div class="form-field">
                <label for="feishu-app-secret">App Secret</label>
                <div class="feishu-secret-field">
                  <input id="feishu-app-secret" type="password" autocomplete="off" spellcheck="false" maxlength="200">
                  <button class="icon-button" type="button" id="feishu-secret-visibility" aria-label="显示 App Secret" title="显示 App Secret">${icon("eye")}</button>
                </div>
              </div>
            </div>
            <button class="button primary" type="submit">保存并连接</button>
          </form>
          <section class="feishu-workspaces" id="feishu-workspaces" hidden>
            <h2>任务卡片工作区</h2>
            <p class="small-note">在机器人私聊发送「发任务」，再选择工作区。</p>
            <ul id="feishu-workspace-list"></ul>
            <form id="feishu-workspace-form">
              <div class="form-columns">
                <div class="form-field"><label for="feishu-workspace-name">名称</label><input id="feishu-workspace-name" maxlength="40" required placeholder="例如 笔记"></div>
                <div class="form-field"><label for="feishu-workspace-cwd">本机目录</label><div class="feishu-workspace-path"><input id="feishu-workspace-cwd" required placeholder="选择本机工作目录"><button type="button" class="button" id="feishu-workspace-pick">浏览</button></div></div>
              </div>
              <div class="message-connection-actions"><button class="button" type="submit" id="feishu-workspace-save">添加工作区</button><button class="button subtle" type="button" id="feishu-workspace-cancel" hidden>取消编辑</button></div>
            </form>
          </section>
          <p class="small-note" id="feishu-pending" hidden></p>
          <p class="error" id="feishu-problem" role="alert" hidden></p>
        </div>
      </section>
    </div>
  </article>`);
  const row = document.querySelector(".message-connections .external-item");
  const form = document.querySelector("#feishu-form");
  const get = selector => row.querySelector(selector);
  const expand = get(".external-expand"), toggle = get("#feishu-switch"), settings = get("#feishu-settings");
  const appId = get("#feishu-app-id"), secret = get("#feishu-app-secret");
  const secretVisibility = get("#feishu-secret-visibility"), problem = get("#feishu-problem");
  const status = get("[data-connection-status]");
  const workspaceList = get("#feishu-workspace-list"), workspaceForm = get("#feishu-workspace-form");
  const workspaceName = get("#feishu-workspace-name"), workspaceCwd = get("#feishu-workspace-cwd");
  const workspaceSave = get("#feishu-workspace-save"), workspaceCancel = get("#feishu-workspace-cancel");
  let busy = false, current, statusEpoch = 0, actionError = "";
  let editingWorkspace, workspaceSnapshot;

  function editWorkspace(item) {
    editingWorkspace = item?.id;
    workspaceName.value = item?.name || "";
    workspaceCwd.value = item?.cwd || "";
    workspaceSave.textContent = item ? "保存工作区" : "添加工作区";
    workspaceCancel.hidden = !item;
    if (item) workspaceName.focus();
  }

  function showWorkspaces(items) {
    const snapshot = JSON.stringify(items);
    if (workspaceSnapshot === snapshot) return;
    workspaceSnapshot = snapshot;
    workspaceList.replaceChildren(...items.map(item => {
      const entry = document.createElement("li");
      const copy = document.createElement("div");
      const name = document.createElement("strong");
      const cwd = document.createElement("span");
      name.textContent = item.name;
      cwd.textContent = item.cwd;
      cwd.className = "small-note";
      copy.append(name, cwd);
      const edit = document.createElement("button");
      edit.className = "button subtle";
      edit.textContent = "编辑";
      edit.onclick = () => editWorkspace(item);
      const remove = document.createElement("button");
      remove.className = "icon-button danger";
      remove.innerHTML = icon("trash");
      remove.setAttribute("aria-label", `删除工作区 ${item.name}`);
      remove.onclick = async () => {
        if (!await confirmAction({ title: "删除工作区", message: `从飞书任务卡片移除「${item.name}」？`, confirmLabel: "删除", danger: true })) return;
        if (await action("feishuDeleteWorkspace", { id: item.id }) && editingWorkspace === item.id) editWorkspace();
      };
      entry.append(copy, edit, remove);
      return entry;
    }));
  }

  function showSecret(visible) {
    secret.type = visible ? "text" : "password";
    const label = visible ? "隐藏 App Secret" : "显示 App Secret";
    secretVisibility.setAttribute("aria-label", label);
    secretVisibility.title = label;
    secretVisibility.innerHTML = icon(visible ? "eyeOff" : "eye");
  }
  secretVisibility.onclick = () => showSecret(secret.type === "password");

  function showProblem() {
    const message = actionError || current?.problem || "";
    problem.hidden = !message;
    problem.textContent = message;
  }

  function setExpanded(expanded) {
    settings.hidden = !expanded;
    row.classList.toggle("expanded", expanded);
    expand.setAttribute("aria-expanded", String(expanded));
    if (!expanded) showSecret(false);
  }
  expand.onclick = () => setExpanded(settings.hidden);

  function show(state) {
    if (!form.isConnected) return;
    if (!current && !appId.value) appId.value = state.appId;
    current = state;
    toggle.setAttribute("aria-checked", String(state.enabled));
    toggle.disabled = busy;
    toggle.title = state.enabled ? "断开飞书" : "连接飞书";
    secret.placeholder = state.hasSecret ? "已保存，留空沿用" : "输入飞书应用密钥";
    secret.required = !state.hasSecret;
    const connected = state.phase === "connected";
    const needsSetup = connected && !state.bound && !state.privateAccess;
    status.textContent = needsSetup ? "待完成接入" : phases[state.phase] || "未连接";
    form.querySelector('[type="submit"]').textContent = needsSetup ? "完成接入" : "保存并连接";
    get(".connection-dot").classList.toggle("online", connected);
    get("#feishu-workspaces").hidden = !state.enabled;
    showWorkspaces(state.workspaces || []);
    const pending = get("#feishu-pending");
    pending.hidden = !state.pending;
    pending.textContent = `${state.pending} 条消息待回复`;
    showProblem();
  }
  async function action(method, input) {
    if (busy) return;
    busy = true;
    statusEpoch++;
    actionError = "";
    showProblem();
    const buttons = [toggle, ...settings.querySelectorAll("button")];
    buttons.forEach(button => { button.disabled = true; });
    toggle.setAttribute("aria-busy", "true");
    if (method === "feishuConnect" || method === "feishuDisconnect")
      toggle.setAttribute("aria-checked", String(method === "feishuConnect"));
    try {
      show(await call(method, input));
      if (method === "feishuConnect") {
        secret.value = "";
        showSecret(false);
        await refresh();
      }
      return true;
    } catch (error) {
      actionError = error.message;
      if (current) show(current);
      else showProblem();
      if (method === "feishuConnect") setExpanded(true);
      toast(actionError, true);
    } finally {
      busy = false;
      buttons.forEach(button => { button.disabled = false; });
      toggle.removeAttribute("aria-busy");
    }
  }
  async function connect(input) {
    if (!current || busy) return;
    if (input.appId.trim() !== current.appId || !(current.bound || current.privateAccess)) {
      if (!await confirmAction({
        title: "连接个人飞书应用",
        message: "请确认应用的可用成员只有你，且已关闭外部用户单聊。连接后，在手机私聊机器人发送「发任务」即可打开卡片。",
        confirmLabel: "连接",
      }) || !form.isConnected) return;
      input.personalApp = true;
    }
    return action("feishuConnect", input);
  }
  form.onsubmit = event => {
    event.preventDefault();
    connect({ appId: appId.value, appSecret: secret.value });
  };
  toggle.onclick = () => {
    if (!current || busy) return;
    if (current.enabled) return action("feishuDisconnect");
    if (current.hasSecret) return connect({ appId: current.appId });
    setExpanded(true);
    (appId.value ? secret : appId).focus();
  };
  workspaceCancel.onclick = () => editWorkspace();
  get("#feishu-workspace-pick").onclick = async () => {
    try {
      const folder = await call("pickFolder");
      if (folder && workspaceCwd.isConnected) workspaceCwd.value = folder;
    } catch (error) { toast(error.message, true); }
  };
  workspaceForm.onsubmit = async event => {
    event.preventDefault();
    if (await action("feishuSaveWorkspace", { id: editingWorkspace, name: workspaceName.value, cwd: workspaceCwd.value }))
      editWorkspace();
  };
  return async () => {
    if (!form.isConnected || busy) return;
    const epoch = statusEpoch;
    try { const state = await call("feishuStatus"); if (!busy && epoch === statusEpoch) show(state); }
    catch (error) { if (form.isConnected) toast(error.message, true); }
  };
}

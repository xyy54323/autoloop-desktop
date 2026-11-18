import { setPageContent } from "./page.js";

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
              <span class="external-status"><span class="connection-dot"></span><span data-connection-status role="status">正在读取…</span><span data-connection-binding hidden></span></span>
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
            <p class="small-note">首次连接会在本机创建飞书专用事件来源。</p>
          </form>
          <div class="message-pairing" id="feishu-pairing" hidden>
            <div class="message-connection-actions"><span id="feishu-binding"></span><button class="button" id="feishu-pair">生成配对码</button></div>
            <div id="feishu-pair-instructions" hidden><p>把这行文字发给飞书机器人，配对码 5 分钟内有效。</p><code id="feishu-code"></code></div>
          </div>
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
  const pair = get("#feishu-pair");
  const status = get("[data-connection-status]"), binding = get("[data-connection-binding]");
  let busy = false, current, statusEpoch = 0, actionError = "";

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
    status.textContent = phases[state.phase] || "未连接";
    get(".connection-dot").classList.toggle("online", connected);
    binding.hidden = !connected;
    binding.textContent = state.bound ? " · 已绑定私聊" : " · 待绑定私聊";
    get("#feishu-pairing").hidden = !connected;
    get("#feishu-binding").textContent = state.bound ? "已绑定私聊" : "等待绑定私聊";
    pair.textContent = state.bound ? "重新绑定" : "生成配对码";
    get("#feishu-code").textContent = state.code;
    get("#feishu-pair-instructions").hidden = !state.code;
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
  form.onsubmit = event => {
    event.preventDefault();
    action("feishuConnect", { appId: appId.value, appSecret: secret.value });
  };
  toggle.onclick = () => {
    if (!current || busy) return;
    if (current.enabled) return action("feishuDisconnect");
    if (current.hasSecret) return action("feishuConnect", { appId: current.appId });
    setExpanded(true);
    (appId.value ? secret : appId).focus();
  };
  pair.onclick = () => action("feishuPair");
  return async () => {
    if (!form.isConnected || busy) return;
    const epoch = statusEpoch;
    try { const state = await call("feishuStatus"); if (!busy && epoch === statusEpoch) show(state); }
    catch (error) { if (form.isConnected) toast(error.message, true); }
  };
}

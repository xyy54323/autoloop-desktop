import { setPageContent } from "./page.js";
import { confirmAction } from "./dialog.js";

const phases = { disconnected: "未连接", connecting: "连接中", connected: "已连接", failed: "连接失败" };
const registrationPhases = { requesting: "正在获取二维码…", scan: "等待扫码确认", connecting: "正在连接新应用…" };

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
          <div class="feishu-registration" id="feishu-registration" hidden>
            <img id="feishu-qr" width="220" height="220" alt="飞书接入二维码" hidden>
            <p id="feishu-registration-hint"></p>
            <div id="feishu-bot" hidden>
              <button class="button" type="button" id="feishu-open-bot">打开飞书机器人</button>
              <div id="feishu-verification" hidden>
                <p id="feishu-verification-hint"></p>
                <button class="button" type="button" id="feishu-verify-owner">获取验证文字</button>
              </div>
            </div>
          </div>
          <details id="feishu-manual">
          <summary>使用已有飞书应用</summary>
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
          </details>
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
  const registration = get("#feishu-registration"), qr = get("#feishu-qr"), hint = get("#feishu-registration-hint");
  const bot = get("#feishu-bot"), verification = get("#feishu-verification"), verificationHint = get("#feishu-verification-hint");
  const manual = get("#feishu-manual"), manualSummary = manual.querySelector("summary");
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
    if (appId.value === (current?.appId ?? "")) appId.value = state.appId;
    if (!current && (state.registration || state.needsQrVerification && state.phase === "connected")) setExpanded(true);
    const manualConfigured = state.hasSecret && !state.registeredByQr;
    if (manualConfigured) manual.open = true;
    manualSummary.hidden = manualConfigured;
    current = state;
    const scanning = Boolean(state.registration);
    toggle.setAttribute("aria-checked", String(state.enabled || scanning));
    toggle.disabled = busy || state.registration?.phase === "connecting";
    toggle.title = scanning ? "取消扫码接入" : state.enabled ? "断开飞书" : "连接飞书";
    secret.placeholder = state.hasSecret ? "已保存，留空沿用" : "输入飞书应用密钥";
    secret.required = !state.hasSecret;
    const connected = state.phase === "connected";
    const needsSetup = connected && !state.registeredByQr && !state.bound && !state.privateAccess;
    status.textContent = scanning ? registrationPhases[state.registration.phase] :
      connected && state.needsQrVerification ? "待验证私聊" : needsSetup ? "待完成接入" : phases[state.phase] || "未连接";
    form.querySelector('[type="submit"]').textContent = needsSetup ? "完成接入" : "保存并连接";
    get(".connection-dot").classList.toggle("online", connected);
    registration.hidden = state.hasSecret && !state.registeredByQr && !scanning;
    const image = state.registration?.image;
    qr.hidden = !image;
    if (image && qr.getAttribute("src") !== image) qr.src = image;
    if (!image) qr.removeAttribute("src");
    hint.textContent = image ? "用手机飞书扫一扫，在飞书内确认创建应用。" :
      scanning ? registrationPhases[state.registration.phase] :
      state.registeredByQr ? (connected && !state.bound ? "在手机飞书里打开刚创建的机器人，发条消息即可开始。" : "") :
      "打开开关，用手机飞书扫码接入。";
    hint.hidden = !hint.textContent;
    bot.hidden = !connected || !state.registeredByQr || state.bound;
    verification.hidden = !state.needsQrVerification;
    verificationHint.textContent = state.code ? `请向机器人发送「${state.code}」。` :
      "飞书没有返回扫码人的身份。请验证一次私聊账号。";
    manual.hidden = scanning;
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
      if (current) show(current);
      toggle.removeAttribute("aria-busy");
    }
  }
  async function connect(input) {
    if (!current || busy) return;
    if (input.appId.trim() !== current.appId || !(current.bound || current.privateAccess || current.registeredByQr)) {
      if (!await confirmAction({
        title: "连接个人飞书应用",
        message: "请确认应用的可用成员只有你，且已关闭外部用户单聊。连接后，可在飞书私聊机器人发消息。",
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
  get("#feishu-open-bot").onclick = () => {
    void call("feishuOpenRegisteredBot").catch(error => toast(error.message, true));
  };
  get("#feishu-verify-owner").onclick = () => action("feishuPair");
  toggle.onclick = () => {
    if (!current || busy) return;
    if (current.enabled || current.registration) return action("feishuDisconnect");
    if (current.hasSecret) return connect({ appId: current.appId });
    setExpanded(true);
    return action("feishuStartRegistration");
  };
  return async () => {
    if (!form.isConnected || busy) return;
    const epoch = statusEpoch;
    try { const state = await call("feishuStatus"); if (!busy && epoch === statusEpoch) show(state); }
    catch (error) { if (form.isConnected) toast(error.message, true); }
  };
}

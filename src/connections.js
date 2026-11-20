import { setPageContent } from "./page.js";

const phases = { disconnected: "未连接", connecting: "连接中", connected: "已连接", failed: "连接失败" };
const registrationPhases = { requesting: "正在获取二维码…", scan: "等待扫码确认", connecting: "正在配置菜单并连接…" };

export function mountConnections({ call, icon, toast, refresh }) {
  setPageContent(`<article class="document platform-document">
    <h1>消息接入</h1>
    <div class="external-list message-connections">
      <section class="external-item" aria-label="飞书">
        <div class="external-row">
          <button class="external-expand" type="button" aria-expanded="false" aria-controls="feishu-settings" disabled>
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
          <div class="feishu-registration" hidden>
            <img id="feishu-qr" width="220" height="220" alt="飞书接入二维码" hidden>
            <p id="feishu-registration-hint" hidden></p>
            <button class="button" type="button" id="feishu-open-bot" hidden>打开飞书机器人</button>
            <div id="feishu-verification" hidden>
              <p id="feishu-verification-hint"></p>
              <button class="button" type="button" id="feishu-verify-owner">获取验证文字</button>
            </div>
          </div>
          <p class="error" id="feishu-problem" role="alert" hidden></p>
        </div>
      </section>
    </div>
  </article>`);
  const row = document.querySelector(".message-connections .external-item");
  const get = selector => row.querySelector(selector);
  const expand = get(".external-expand"), toggle = get("#feishu-switch"), settings = get("#feishu-settings");
  const status = get("[data-connection-status]"), problem = get("#feishu-problem");
  const registration = get(".feishu-registration"), qr = get("#feishu-qr"), hint = get("#feishu-registration-hint");
  const bot = get("#feishu-open-bot"), verification = get("#feishu-verification"), verificationHint = get("#feishu-verification-hint");
  let busy = false, current, statusEpoch = 0, actionError = "";

  function setExpanded(expanded) {
    settings.hidden = !expanded;
    row.classList.toggle("expanded", expanded);
    expand.setAttribute("aria-expanded", String(expanded));
  }
  expand.onclick = () => setExpanded(settings.hidden);

  function showProblem() {
    const message = actionError || current?.problem || "";
    problem.hidden = !message;
    problem.textContent = message;
    expand.disabled = registration.hidden && problem.hidden;
    if (expand.disabled) setExpanded(false);
  }

  function show(state) {
    if (!row.isConnected) return;
    const first = !current;
    current = state;
    const scanning = Boolean(state.registration);
    toggle.setAttribute("aria-checked", String(state.enabled || scanning));
    toggle.disabled = busy || state.registration?.phase === "connecting";
    toggle.title = scanning ? "取消扫码接入" : state.enabled ? "断开飞书" : "连接飞书";
    const connected = state.phase === "connected";
    const needsVerification = connected && (state.needsQrVerification ||
      (!state.registeredByQr && !state.bound && !state.privateAccess));
    const openBot = connected && state.registeredByQr && !state.bound;
    status.textContent = scanning ? registrationPhases[state.registration.phase] :
      needsVerification ? "待验证私聊" : phases[state.phase] || "未连接";
    get(".connection-dot").classList.toggle("online", connected);
    const image = state.registration?.image;
    qr.hidden = !image;
    if (image && qr.getAttribute("src") !== image) qr.src = image;
    if (!image) qr.removeAttribute("src");
    hint.textContent = image ? "用手机飞书扫一扫，在飞书内确认创建应用。" :
      scanning ? registrationPhases[state.registration.phase] :
      openBot ? "在手机飞书里打开刚创建的机器人，发条消息即可开始。" :
      !state.hasSecret ? "打开开关，用手机飞书扫码接入。" : "";
    hint.hidden = !hint.textContent;
    bot.hidden = !openBot;
    verification.hidden = !needsVerification;
    verificationHint.textContent = state.code ? `请向机器人发送「${state.code}」。` : "请验证一次飞书私聊账号。";
    registration.hidden = hint.hidden && bot.hidden && verification.hidden;
    showProblem();
    if (first && (scanning || needsVerification || state.phase === "failed")) setExpanded(true);
  }

  async function action(method) {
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
      show(await call(method));
      if (method === "feishuConnect") await refresh();
    } catch (error) {
      actionError = error.message;
      if (current) show(current);
      else showProblem();
      setExpanded(true);
      toast(actionError, true);
    } finally {
      busy = false;
      buttons.forEach(button => { button.disabled = false; });
      if (current) show(current);
      toggle.removeAttribute("aria-busy");
    }
  }

  bot.onclick = () => {
    void call("feishuOpenRegisteredBot").catch(error => toast(error.message, true));
  };
  get("#feishu-verify-owner").onclick = () => action("feishuPair");
  toggle.onclick = () => {
    if (!current || busy) return;
    if (current.enabled || current.registration) return action("feishuDisconnect");
    if (current.hasSecret) return action("feishuConnect");
    setExpanded(true);
    return action("feishuStartRegistration");
  };
  return async () => {
    if (!row.isConnected || busy) return;
    const epoch = statusEpoch;
    try { const state = await call("feishuStatus"); if (!busy && epoch === statusEpoch) show(state); }
    catch (error) { if (row.isConnected) toast(error.message, true); }
  };
}

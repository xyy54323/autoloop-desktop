import { setPageContent } from "./page.js";

const phases = { disconnected: "未连接", connecting: "连接中", connected: "已连接", failed: "连接失败" };

export function mountConnections({ call, toast, refresh }) {
  setPageContent(`<article class="document platform-document">
    <h1>消息接入</h1>
    <section class="message-connection" aria-label="飞书">
      <header><h2>飞书</h2><span data-connection-status role="status">正在读取…</span></header>
      <form id="feishu-form">
        <div class="form-field"><label for="feishu-app-id">App ID</label><input id="feishu-app-id" required autocomplete="off" spellcheck="false" maxlength="84" placeholder="cli_…"></div>
        <div class="form-field"><label for="feishu-app-secret">App Secret</label><input id="feishu-app-secret" type="password" autocomplete="off" maxlength="200"></div>
        <div class="message-connection-actions"><button class="button primary" type="submit">保存并连接</button><button class="button" type="button" id="feishu-disconnect" hidden>断开</button></div>
        <p class="small-note">首次连接会在本机创建飞书专用事件来源。</p>
      </form>
      <div class="message-pairing" id="feishu-pairing" hidden>
        <div class="message-connection-actions"><span id="feishu-binding"></span><button class="button" id="feishu-pair">生成配对码</button></div>
        <div id="feishu-pair-instructions" hidden><p>把这行文字发给飞书机器人，配对码 5 分钟内有效。</p><code id="feishu-code"></code></div>
      </div>
      <p class="small-note" id="feishu-pending" hidden></p>
      <p class="error" id="feishu-problem" role="alert" hidden></p>
    </section>
  </article>`);
  const form = document.querySelector("#feishu-form");
  const get = selector => form.parentElement?.querySelector(selector);
  const appId = get("#feishu-app-id"), secret = get("#feishu-app-secret");
  const disconnect = get("#feishu-disconnect"), pair = get("#feishu-pair");
  let busy = false, initialized = false;
  function show(state) {
    if (!form.isConnected) return;
    if (!initialized) { appId.value = state.appId; initialized = true; }
    secret.placeholder = state.hasSecret ? "已保存，留空沿用" : "输入飞书应用密钥";
    secret.required = !state.hasSecret;
    const status = get("[data-connection-status]");
    status.textContent = phases[state.phase] || "未连接";
    status.classList.toggle("connected", state.phase === "connected");
    disconnect.hidden = state.phase === "disconnected";
    get("#feishu-pairing").hidden = state.phase !== "connected";
    get("#feishu-binding").textContent = state.bound ? "已绑定私聊" : "等待绑定私聊";
    pair.textContent = state.bound ? "重新绑定" : "生成配对码";
    get("#feishu-code").textContent = state.code;
    get("#feishu-pair-instructions").hidden = !state.code;
    const pending = get("#feishu-pending");
    pending.hidden = !state.pending;
    pending.textContent = `${state.pending} 条消息待回复`;
    const problem = get("#feishu-problem");
    problem.hidden = !state.problem;
    problem.textContent = state.problem;
  }
  async function action(method, input) {
    if (busy) return;
    busy = true;
    const buttons = [...form.parentElement.querySelectorAll("button")];
    buttons.forEach(button => { button.disabled = true; });
    try {
      show(await call(method, input));
      if (method === "feishuConnect") { secret.value = ""; await refresh(); }
    } catch (error) { toast(error.message, true); }
    finally { busy = false; buttons.forEach(button => { button.disabled = false; }); }
  }
  form.onsubmit = event => {
    event.preventDefault();
    action("feishuConnect", { appId: appId.value, appSecret: secret.value });
  };
  disconnect.onclick = () => action("feishuDisconnect");
  pair.onclick = () => action("feishuPair");
  return async () => {
    if (!form.isConnected || busy) return;
    try { const state = await call("feishuStatus"); if (!busy) show(state); }
    catch (error) { if (form.isConnected) toast(error.message, true); }
  };
}

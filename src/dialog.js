let activeDialog = null;

export function confirmAction({ title = "确认操作", message, confirmLabel = "确认", danger = false }) {
  if (activeDialog) return Promise.resolve(false);
  const previousFocus = document.activeElement;
  const dialog = document.createElement("dialog");
  dialog.className = "app-confirm";
  dialog.setAttribute("aria-labelledby", "app-confirm-title");
  dialog.setAttribute("aria-describedby", "app-confirm-message");
  dialog.innerHTML = `<div class="confirm-heading"><h2 id="app-confirm-title"></h2><button class="icon-button confirm-close" aria-label="关闭">×</button></div><p id="app-confirm-message"></p><div class="confirm-actions"><button class="button" data-confirm-cancel autofocus>取消</button><button class="button" data-confirm-accept></button></div>`;
  dialog.querySelector("h2").textContent = title;
  dialog.querySelector("p").textContent = message;
  const accept = dialog.querySelector("[data-confirm-accept]");
  accept.textContent = confirmLabel;
  accept.classList.add(danger ? "danger" : "primary");
  document.body.append(dialog);
  activeDialog = dialog;
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      dialog.close();
      dialog.remove();
      activeDialog = null;
      resolve(value);
      setTimeout(() => {
        if (!activeDialog && previousFocus?.isConnected && !previousFocus.disabled) previousFocus.focus();
      }, 0);
    };
    dialog.querySelector("[data-confirm-cancel]").onclick = () => finish(false);
    dialog.querySelector(".confirm-close").onclick = () => finish(false);
    accept.onclick = () => finish(true);
    dialog.addEventListener("cancel", event => { event.preventDefault(); finish(false); });
    dialog.addEventListener("close", () => finish(false));
    const outside = event => {
      const bounds = dialog.getBoundingClientRect();
      return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", event => { pressedOutside = outside(event); });
    dialog.addEventListener("click", event => { if (pressedOutside && outside(event)) finish(false); });
    dialog.showModal();
    dialog.querySelector("[data-confirm-cancel]").focus();
  });
}

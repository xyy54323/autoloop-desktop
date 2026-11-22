let activeMenu;

export function closeContextMenu(restoreFocus = false) {
  activeMenu?.close(restoreFocus);
}

export function openContextMenu({ items, anchor, point, onError, label = "工作流操作" }) {
  closeContextMenu();
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", label);
  const controller = new AbortController(), { signal } = controller;
  const trigger = anchor();
  trigger?.setAttribute("aria-expanded", "true");
  const close = restoreFocus => {
    controller.abort();
    menu.remove();
    anchor()?.setAttribute("aria-expanded", "false");
    if (activeMenu?.menu === menu) activeMenu = null;
    if (restoreFocus) anchor()?.focus();
  };
  activeMenu = { menu, close };
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", item.checked === undefined ? "menuitem" : "menuitemradio");
    if (item.checked !== undefined) button.setAttribute("aria-checked", String(item.checked));
    button.dataset.menuAction = item.id;
    button.textContent = item.label;
    if (item.danger) button.className = "danger";
    button.addEventListener("click", () => {
      close(false);
      Promise.resolve().then(item.action).catch(onError);
    }, { signal });
    menu.append(button);
  }
  document.body.append(menu);
  const bounds = trigger?.getBoundingClientRect();
  const left = point?.x ?? bounds?.right ?? 8, top = point?.y ?? bounds?.bottom ?? 8;
  menu.style.left = `${Math.max(8, Math.min(left, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(top, window.innerHeight - menu.offsetHeight - 8))}px`;
  const buttons = [...menu.querySelectorAll("button")];
  menu.addEventListener("keydown", event => {
    const index = buttons.indexOf(document.activeElement);
    let next;
    if (event.key === "ArrowDown") next = (index + 1) % buttons.length;
    if (event.key === "ArrowUp") next = (index - 1 + buttons.length) % buttons.length;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = buttons.length - 1;
    if (next !== undefined) { event.preventDefault(); buttons[next].focus(); }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
    if (event.key === "Tab") { event.preventDefault(); close(true); }
  }, { signal });
  document.addEventListener("pointerdown", event => { if (!menu.contains(event.target) && !anchor()?.contains(event.target)) close(false); }, { capture: true, signal });
  window.addEventListener("resize", () => close(false), { signal });
  document.addEventListener("scroll", event => { if (!menu.contains(event.target)) close(false); }, { capture: true, signal });
  buttons[0]?.focus({ preventScroll: true });
}

export function bindWorkflowSidebarDrag(list, { enabled, canDrop, expand, drop }) {
  const scroller = list.closest(".sidebar-list-region");
  const tools = scroller.querySelector(".sidebar-list-tools");
  let gesture, targetRow, frame;
  let suppressClick = false;

  function clearTarget() {
    targetRow?.classList.remove("folder-drop-target");
    targetRow = null;
  }

  function targetAt(x, y) {
    const row = document.elementFromPoint(x, y)?.closest("[data-drop-folder]");
    if (!row || !list.contains(row)) return null;
    const target = { row, folderId: row.dataset.dropFolder, group: row.dataset.dropGroup };
    return canDrop(gesture.source, target) ? target : null;
  }

  function finish() {
    const ended = gesture;
    gesture = null;
    if (!ended) return;
    ended.events.abort();
    ended.preview?.remove();
    cancelAnimationFrame(frame);
    clearTarget();
    scroller.classList.remove("workflow-dragging");
    if (list.hasPointerCapture(ended.pointerId)) list.releasePointerCapture(ended.pointerId);
  }

  function showPreview() {
    const preview = document.createElement("div");
    preview.className = "workflow-drag-preview";
    preview.setAttribute("aria-hidden", "true");
    for (const child of [gesture.item.querySelector("svg:last-of-type"), gesture.item.querySelector(".item-title")]) {
      if (child) preview.append(child.cloneNode(true));
    }
    preview.style.width = `${gesture.item.getBoundingClientRect().width}px`;
    document.body.append(preview);
    gesture.preview = preview;
  }

  function positionPreview() {
    const { x, y, preview } = gesture;
    const left = Math.min(x + 12, window.innerWidth - preview.offsetWidth - 8);
    const top = Math.min(y + 12, window.innerHeight - preview.offsetHeight - 8);
    preview.style.transform = `translate(${left}px, ${top}px)`;
  }

  function scrollAt(x, y) {
    const box = scroller.getBoundingClientRect();
    const top = Math.max(box.top, tools.getBoundingClientRect().bottom);
    if (x < box.left || x >= box.right || y < top || y >= box.bottom) return;
    const edge = Math.min(32, (box.bottom - top) / 3);
    if (y < top + edge) scroller.scrollTop -= 12;
    else if (y >= box.bottom - edge) scroller.scrollTop += 12;
  }

  function update(now) {
    if (!gesture || !enabled()) return finish();
    const { x, y } = gesture;
    scrollAt(x, y);
    const target = targetAt(x, y);
    if ((target?.row || null) !== targetRow) {
      clearTarget();
      if (target) {
        targetRow = target.row;
        targetRow.classList.add("folder-drop-target");
        gesture.expandAt = now + 500;
      }
    }
    if (target && now >= gesture.expandAt) {
      gesture.expandAt = Infinity;
      expand(target);
    }
    frame = requestAnimationFrame(update);
  }

  function move(event) {
    if (event.pointerId !== gesture?.pointerId) return;
    gesture.x = event.clientX;
    gesture.y = event.clientY;
    if (gesture.active) return positionPreview();
    if (Math.hypot(gesture.x - gesture.startX, gesture.y - gesture.startY) < 6) return;
    if (!enabled()) return finish();
    gesture.active = true;
    suppressClick = true;
    list.setPointerCapture(event.pointerId);
    scroller.classList.add("workflow-dragging");
    showPreview();
    positionPreview();
    frame = requestAnimationFrame(update);
  }

  function release(event) {
    if (event.pointerId !== gesture?.pointerId) return;
    const { active, source } = gesture;
    const target = active && enabled() && targetAt(event.clientX, event.clientY);
    finish();
    if (target) drop(source, target);
  }

  list.addEventListener("pointerdown", event => {
    if (gesture) return;
    suppressClick = false;
    const item = event.target.closest("[data-workflow-drag]");
    if (!item || event.button !== 0 || !event.isPrimary || !enabled()) return;
    const events = new AbortController();
    gesture = {
      source: { kind: item.dataset.workflowDrag, id: item.dataset.flow || item.dataset.folderToggle },
      item, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, events,
    };
    const options = { signal: events.signal };
    window.addEventListener("pointermove", move, options);
    window.addEventListener("pointerup", release, options);
    window.addEventListener("pointercancel", event => {
      if (event.pointerId === gesture?.pointerId) finish();
    }, options);
    window.addEventListener("blur", finish, options);
    window.addEventListener("keydown", event => {
      if (event.key === "Escape") finish();
    }, options);
  });
  list.addEventListener("lostpointercapture", event => {
    if (event.target === list && event.pointerId === gesture?.pointerId) finish();
  });
  list.addEventListener("click", event => {
    if (suppressClick && event.detail > 0) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
}

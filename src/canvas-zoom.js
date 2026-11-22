export function bindWheelZoom(canvas, { getZoom, stepZoom, isInteracting, anchorToPointer = true }) {
  canvas.addEventListener("wheel", event => {
    if (!event.ctrlKey || !event.deltaY) return;
    event.preventDefault();
    if (isInteracting()) return;
    const direction = event.deltaY < 0 ? 1 : -1;
    if (!anchorToPointer) { stepZoom(direction); return; }

    const bounds = canvas.getBoundingClientRect();
    const x = event.clientX - bounds.left - canvas.clientLeft;
    const y = event.clientY - bounds.top - canvas.clientTop;
    const scrollLeft = canvas.scrollLeft;
    const scrollTop = canvas.scrollTop;
    const before = getZoom();
    stepZoom(direction);
    const ratio = getZoom() / before;
    if (ratio === 1) return;

    canvas.scrollLeft = (scrollLeft + x) * ratio - x;
    canvas.scrollTop = (scrollTop + y) * ratio - y;
  }, { passive: false });
}

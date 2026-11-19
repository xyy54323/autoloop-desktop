export function bindWheelZoom(canvas, { getZoom, stepZoom, isInteracting }) {
  canvas.addEventListener("wheel", event => {
    if (!event.ctrlKey || !event.deltaY) return;
    event.preventDefault();
    if (isInteracting()) return;

    const bounds = canvas.getBoundingClientRect();
    const x = event.clientX - bounds.left - canvas.clientLeft;
    const y = event.clientY - bounds.top - canvas.clientTop;
    const scrollLeft = canvas.scrollLeft;
    const scrollTop = canvas.scrollTop;
    const before = getZoom();
    stepZoom(event.deltaY < 0 ? 1 : -1);
    const ratio = getZoom() / before;
    if (ratio === 1) return;

    canvas.scrollLeft = (scrollLeft + x) * ratio - x;
    canvas.scrollTop = (scrollTop + y) * ratio - y;
  }, { passive: false });
}

export function viewportCenter(canvas) {
  const svg = canvas?.querySelector("svg");
  if (!svg?._zoom || !canvas.clientWidth || !canvas.clientHeight) return null;
  const { x, y } = svg.viewBox.baseVal;
  return {
    x: x + (canvas.scrollLeft + canvas.clientWidth / 2) / svg._zoom,
    y: y + (canvas.scrollTop + canvas.clientHeight / 2) / svg._zoom,
  };
}

export function positionViewport(canvas, svg, bounds, zoom, center) {
  const axis = (min, max, middle, visible) => {
    const scroll = Math.max(0, Math.ceil((middle - min) * zoom - visible / 2));
    const origin = middle - (scroll + visible / 2) / zoom;
    const pixels = Math.max(scroll + visible, Math.ceil((max - origin) * zoom));
    return { scroll, origin, pixels };
  };
  // Scrollbars can change the visible area. Measure once more if either appears.
  for (let pass = 0; pass < 3; pass++) {
    const { clientWidth, clientHeight } = canvas;
    const x = axis(bounds.left, bounds.right, center.x, clientWidth);
    const y = axis(bounds.top, bounds.bottom, center.y, clientHeight);
    svg.style.width = `${x.pixels}px`;
    svg.style.height = `${y.pixels}px`;
    svg.setAttribute("viewBox", `${x.origin} ${y.origin} ${x.pixels / zoom} ${y.pixels / zoom}`);
    canvas.scrollLeft = x.scroll;
    canvas.scrollTop = y.scroll;
    if (clientWidth === canvas.clientWidth && clientHeight === canvas.clientHeight) break;
  }
  svg._zoom = zoom;
}

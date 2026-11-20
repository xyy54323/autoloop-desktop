import { OPERATORS } from "./workflows.mjs";

const clearance = 12;
const elbow = 24;

export function workflowEdgeLabel(edge, conditional) {
  const { condition } = edge;
  return edge.label || (condition
    ? [condition.field, OPERATORS[condition.op], condition.op === "truthy" ? "" : JSON.stringify(condition.value)].filter(Boolean).join(" ")
    : conditional ? "否则" : "");
}

function rectangle(node) {
  return {
    left: node.x - clearance, right: node.x + node.width + clearance,
    top: node.y - clearance, bottom: node.y + node.height + clearance,
  };
}

function intersects(box, a, b) {
  return Math.max(a.x, b.x) > box.left && Math.min(a.x, b.x) < box.right &&
    Math.max(a.y, b.y) > box.top && Math.min(a.y, b.y) < box.bottom;
}

function geometry(d, points, bend, center, labelGap = 10) {
  const labelAnchor = { x: bend.x, y: bend.y - labelGap };
  return { d, points, bend, center, labelAnchor, labelX: labelAnchor.x, labelY: labelAnchor.y,
    left: Math.min(...points.map(point => point.x)),
    right: Math.max(...points.map(point => point.x)),
    top: Math.min(...points.map(point => point.y)),
    bottom: Math.max(...points.map(point => point.y)) };
}

function polyline(points, bend, center) {
  const d = points.map(({ x, y }, index) => `${index ? "L" : "M"}${x},${y}`).join(" ");
  return geometry(d, points, bend, center);
}

const validOffset = point => Number.isFinite(point?.x) && Number.isFinite(point?.y);
const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

function placeLabels(routes, edges, boxes) {
  const occupied = [...boxes];
  const graphTop = Math.min(...routes.map(route => route.top), ...boxes.map(box => box.top));
  const clear = bounds => !occupied.some(box => overlaps(box, bounds)) && !routes.some(
    route => overlaps(route, bounds) && route.points.some((point, index) => index && intersects(bounds, route.points[index - 1], point)),
  );
  function place(route, x, y, width) {
    const bounds = { left: x - width / 2, right: x + width / 2, top: y - 15, bottom: y + 5 };
    route.labelBounds = bounds;
    Object.assign(route, { labelX: x, labelY: y });
    occupied.push(bounds);
  }
  for (const manual of [true, false]) {
    edges.forEach(({ label, labelOffset }, index) => {
      if (!label || validOffset(labelOffset) !== manual) return;
      const route = routes[index], { x, y } = route.labelAnchor;
      const width = [...String(label)].reduce((sum, char) => sum + (char.codePointAt(0) > 127 ? 14 : 9), 12);
      if (manual) { place(route, x + labelOffset.x, y + labelOffset.y, width); return; }
      for (const dy of [0, -22, 22, -44, 44, -66, 66]) {
        for (const dx of [0, -25, 25, -50, 50, -75, 75]) {
          const center = x + dx, baseline = y + dy;
          const bounds = { left: center - width / 2, right: center + width / 2, top: baseline - 15, bottom: baseline + 5 };
          if (clear(bounds)) { place(route, center, baseline, width); return; }
        }
      }
      let baseline = graphTop - 12;
      while (occupied.some(box => overlaps(box, { left: x - width / 2, right: x + width / 2, top: baseline - 15, bottom: baseline + 5 }))) baseline -= 22;
      place(route, x, baseline, width);
    });
  }
  for (const route of routes) {
    const box = route.labelBounds;
    if (!box) continue;
    route.left = Math.min(route.left, box.left);
    route.right = Math.max(route.right, box.right);
    route.top = Math.min(route.top, box.top);
    route.bottom = Math.max(route.bottom, box.bottom);
  }
}

export function routeWorkflowEdges(nodes, edges) {
  const boxes = nodes.map(rectangle);
  const top = Math.min(...boxes.map(box => box.top)) - 16;
  const bottom = Math.max(...boxes.map(box => box.bottom)) + 16;
  const lanes = [...new Set(boxes.flatMap(box => [box.top - 2, box.bottom + 2]))];
  let above = 0, below = 0;

  const routes = edges.map(({ source, target, feedback, bendOffset }) => {
    const from = { x: source.x + source.width, y: source.y + source.height / 2 };
    const to = { x: target.x, y: target.y + target.height / 2 };
    const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    const dx = to.x - from.x;
    const obstacles = boxes.filter((_, index) => nodes[index] !== source && nodes[index] !== target);
    const clear = points => points.every((point, index) =>
      index === 0 || !obstacles.some(box => intersects(box, points[index - 1], point)));
    const outward = lane => [from, { x: from.x + elbow, y: from.y }, { x: from.x + elbow, y: lane },
      { x: to.x - elbow, y: lane }, { x: to.x - elbow, y: to.y }, to];

    if (validOffset(bendOffset)) {
      const bend = { x: mid.x + bendOffset.x, y: mid.y + bendOffset.y };
      const lead = Math.min(elbow, Math.max(8, Math.abs(dx) / 3));
      return polyline([from, { x: from.x + lead, y: from.y }, bend, { x: to.x - lead, y: to.y }, to], bend, mid);
    }
    if (!feedback && dx >= 0) {
      if (!obstacles.some(box => intersects(box, from, to))) {
        const d = `M${from.x},${from.y} C${mid.x},${from.y} ${mid.x},${to.y} ${to.x},${to.y}`;
        const points = Array.from({ length: 13 }, (_, index) => {
          const t = index / 12, s = 1 - t;
          return { x: from.x * s ** 3 + 3 * mid.x * s * t + to.x * t ** 3,
            y: from.y + (to.y - from.y) * t * t * (3 - 2 * t) };
        });
        return geometry(d, points, mid, mid, 13);
      }
      if (dx > elbow * 2) {
        for (const x of [mid.x, from.x + elbow, to.x - elbow]) {
          const points = [from, { x, y: from.y }, { x, y: to.y }, to];
          if (clear(points)) {
            const label = Math.abs(to.y - from.y) >= 44 ? { x, y: mid.y }
              : x >= mid.x ? { x: (from.x + x) / 2, y: from.y } : { x: (x + to.x) / 2, y: to.y };
            return polyline(points, label, mid);
          }
        }
        const nearest = lanes.toSorted((a, b) =>
          Math.abs(a - from.y) + Math.abs(a - to.y) - Math.abs(b - from.y) - Math.abs(b - to.y));
        for (const lane of nearest) {
          const points = outward(lane);
          if (clear(points)) return polyline(points, { x: mid.x, y: lane }, mid);
        }
      }
    }

    const goesAbove = from.y < to.y;
    const lane = goesAbove ? top - above++ * 26 : bottom + below++ * 26;
    return polyline(outward(lane), { x: mid.x, y: lane }, mid);
  });
  placeLabels(routes, edges, boxes);
  return routes;
}

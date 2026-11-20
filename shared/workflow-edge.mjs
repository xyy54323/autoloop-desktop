import { OPERATORS } from "./workflows.mjs";
import { markSharedPortBoundaries, restoreWorkflowLine, sectionEndsFor, straightSegment } from "./workflow-edge-edit.mjs";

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
  const segments = points.slice(1).map((to, index) => straightSegment(points[index], to));
  return { ...geometry(d, points, bend, center), segments, sectionEnds: sectionEndsFor(segments) };
}

function bezier(from, segments, bend, center, labelGap = 10) {
  const coordinates = point => `${point.x},${point.y}`;
  const d = `M${coordinates(from)} ${segments.map(segment => `C${segment.map(coordinates).join(" ")}`).join(" ")}`;
  const points = [from];
  let start = from;
  for (const [first, second, end] of segments) {
    for (let index = 1; index < 12; index++) {
      const t = index / 12, s = 1 - t;
      const at = axis => start[axis] * s ** 3 + 3 * first[axis] * s ** 2 * t +
        3 * second[axis] * s * t ** 2 + end[axis] * t ** 3;
      points.push({ x: at("x"), y: at("y") });
    }
    points.push(end);
    start = end;
  }
  return { ...geometry(d, points, bend, center, labelGap), segments, sectionEnds: sectionEndsFor(segments) };
}

function horizontalCurve(from, to, direction = 1) {
  const reach = Math.min(40, Math.max(8, Math.abs(to.x - from.x) / 2)) * direction;
  return [{ x: from.x + reach, y: from.y }, { x: to.x - reach, y: to.y }, to];
}

function returnCurve(from, to, bend, center, source, target) {
  const right = Math.max(from.x, to.x, bend.x) + 2 * elbow;
  const left = Math.min(from.x, to.x, bend.x) - 2 * elbow;
  const lane = from.y < to.y
    ? Math.min(bend.y, source.y - elbow, target.y - elbow)
    : Math.max(bend.y, source.y + source.height + elbow, target.y + target.height + elbow);
  const exit = { x: right - elbow, y: lane };
  const entrance = { x: left + elbow, y: lane };
  const route = bezier(from, [
    [{ x: right, y: from.y }, { x: right, y: lane }, exit],
    horizontalCurve(exit, bend, -1),
    horizontalCurve(bend, entrance, -1),
    [{ x: left, y: lane }, { x: left, y: to.y }, to],
  ], bend, center);
  return { ...route, sectionEnds: [1, 3, 4] };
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
      if (feedback || dx < 0) return returnCurve(from, to, bend, mid, source, target);
      return bezier(from, [horizontalCurve(from, bend), horizontalCurve(bend, to)], bend, mid);
    }
    if (!feedback && dx >= 0) {
      if (!obstacles.some(box => intersects(box, from, to))) {
        return bezier(from, [[{ x: mid.x, y: from.y }, { x: mid.x, y: to.y }, to]], mid, mid, 13);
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
  edges.forEach(({ manualCurve }, index) => {
    if (!manualCurve) return;
    const route = routes[index], from = route.points[0], to = route.points.at(-1);
    const saved = restoreWorkflowLine(from, to, manualCurve);
    if (saved) routes[index] = {
      ...bezier(from, saved.segments, route.bend, route.center, route.bend.y - route.labelAnchor.y),
      sectionEnds: saved.sectionEnds,
    };
  });
  markSharedPortBoundaries(routes, edges);
  placeLabels(routes, edges, boxes);
  return routes;
}

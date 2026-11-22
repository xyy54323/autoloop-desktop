import { OPERATORS } from "./workflows.mjs";
import { restoreWorkflowLine, restoreWorkflowPolyline, straightSegment } from "./workflow-edge-edit.mjs";
import { workflowRouter, roundWorkflowCorners } from "./workflow-x6-routing.mjs";
import { directions as normals, workflowPort, routeOrthogonalWorkflow } from "./workflow-orthogonal.mjs";
export { workflowPort };

const clearance = 12;
const elbow = 24;
export const workflowPortSides = { top: "上", right: "右", bottom: "下", left: "左" };
export const workflowLineStyles = { orthogonal: "直角", curve: "曲线" };
const opposite = { top: "bottom", right: "left", bottom: "top", left: "right" };


function portsFor({ source, target, sourceSide, targetSide, feedback, manualCurve, bendOffset }) {
  const dx = target.x + target.width / 2 - source.x - source.width / 2;
  const dy = target.y + target.height / 2 - source.y - source.height / 2;
  const xGap = Math.abs(dx) - (source.width + target.width) / 2;
  const yGap = Math.abs(dy) - (source.height + target.height) / 2;
  const vertical = xGap < 0 && yGap >= 0 || (xGap >= 0) === (yGap >= 0) && Math.abs(dy) > Math.abs(dx);
  const preferred = feedback || manualCurve || validOffset(bendOffset) ? "right" :
    vertical ? (dy > 0 ? "bottom" : "top") : (dx >= 0 ? "right" : "left");
  return {
    sourceSide: Object.hasOwn(normals, sourceSide) ? sourceSide : preferred,
    targetSide: Object.hasOwn(normals, targetSide) ? targetSide : opposite[preferred],
  };
}

export function workflowEdgeLabel(edge, conditional) {
  const { condition } = edge;
  return edge.label || (condition
    ? [condition.field, OPERATORS[condition.op], condition.op === "truthy" ? "" : JSON.stringify(condition.value)].filter(Boolean).join(" ")
    : conditional ? "否则" : "");
}

function rectangle(node, padding = clearance) {
  return {
    left: node.x - padding, right: node.x + node.width + padding,
    top: node.y - padding, bottom: node.y + node.height + padding,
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
  return { ...geometry(d, points, bend, center), segments };
}

function bezier(from, segments, bend, center, labelGap = 10) {
  const coordinates = point => `${point.x},${point.y}`;
  const d = `M${coordinates(from)} ${segments.map(segment => `C${segment.map(coordinates).join(" ")}`).join(" ")}`;
  return { ...geometry(d, sampledLine(from, segments), bend, center, labelGap), segments };
}

function sampledLine(from, segments) {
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
  return points;
}

function roundedRoute(points, bend, center, radius = 8) {
  const from = points[0], pieces = roundWorkflowCorners(points, radius);
  let previous = from;
  const segments = pieces.map(piece => {
    const segment = piece.length === 1 ? straightSegment(previous, piece[0]) : piece;
    previous = segment[2];
    return segment;
  });
  const coordinates = ({ x, y }) => `${x},${y}`;
  const d = `M${coordinates(from)} ${pieces.map(piece => (piece.length === 1 ? "L" : "C") +
    piece.map(coordinates).join(" ")).join(" ")}`;
  return { ...geometry(d, sampledLine(from, segments), bend, center), segments };
}

// A segment touches a rectangle only when it enters its interior.
function crosses(box, from, to) {
  let first = 0, last = 1;
  for (const [axis, min, max] of [["x", box.left, box.right], ["y", box.top, box.bottom]]) {
    const delta = to[axis] - from[axis];
    if (Math.abs(delta) < 1e-7) {
      if (from[axis] <= min || from[axis] >= max) return false;
      continue;
    }
    const before = (min - from[axis]) / delta, after = (max - from[axis]) / delta;
    first = Math.max(first, Math.min(before, after));
    last = Math.min(last, Math.max(before, after));
    if (first >= last) return false;
  }
  return last - first > 1e-6;
}

function clears(points, boxes) {
  return points.every((point, index) => !index || !boxes.some(box => crosses(box, points[index - 1], point)));
}

export function workflowLineCanBePlaced(nodes, from, to, curve) {
  const segments = restoreWorkflowLine(from, to, curve);
  return Boolean(segments && clears(sampledLine(from, segments), nodes.map(node => rectangle(node, -0.01))));
}

export function workflowPolylineCanBePlaced(nodes, points, sourceSide, targetSide) {
  if (!points || points.length < 2) return false;
  const facesOut = (from, next, side) => {
    const [dx, dy] = normals[side];
    return (next.x - from.x) * dx + (next.y - from.y) * dy > 0;
  };
  return facesOut(points[0], points[1], sourceSide) && facesOut(points.at(-1), points.at(-2), targetSide) &&
    clears(points, nodes.map(node => rectangle(node, -0.01)));
}

export function workflowPortLocks(edge) {
  const saved = edge.manualPolyline || edge.manualCurve;
  const keys = ["sourceSide", "targetSide"];
  if (saved) return Array.isArray(saved.lockedPorts) ? keys.filter(key => saved.lockedPorts.includes(key)) : [];
  return keys.filter(key => Object.hasOwn(normals, edge[key]));
}

export function resetWorkflowLineShape(edge) {
  const locked = workflowPortLocks(edge);
  for (const key of ["sourceSide", "targetSide"]) if (!locked.includes(key)) delete edge[key];
  delete edge.manualCurve;
  delete edge.manualPolyline;
  delete edge.bendOffset;
  edge.autoRoute = true;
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
  return bezier(from, [
    [{ x: right, y: from.y }, { x: right, y: lane }, exit],
    horizontalCurve(exit, bend, -1),
    horizontalCurve(bend, entrance, -1),
    [{ x: left, y: lane }, { x: left, y: to.y }, to],
  ], bend, center);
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
      if (route.legs) {
        const legs = [...route.legs].sort((a, b) => (b.hi - b.lo) - (a.hi - a.lo));
        for (const leg of legs) for (const t of [.5, .35, .65, .2, .8]) {
          const at = leg.lo + t * (leg.hi - leg.lo);
          const anchors = leg.horizontal ? [[at, leg.axis - 7], [at, leg.axis + 18]]
            : [[leg.axis + width / 2 + 4, at + 5], [leg.axis - width / 2 - 4, at + 5]];
          for (const [cx, cy] of anchors) {
            if (clear({ left: cx - width / 2, right: cx + width / 2, top: cy - 15, bottom: cy + 5 })) {
              place(route, cx, cy, width);
              return;
            }
          }
        }
      }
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

export function routeWorkflowEdges(nodes, edges, planned) {
  const boxes = nodes.map(node => rectangle(node));
  const innerBoxes = nodes.map(node => rectangle(node, -0.01));
  const adjusted = new Map();
  const recovered = new Set();
  const resolved = edges.map(edge => {
    if (!edge.manualCurve && !edge.manualPolyline) return edge;
    const sides = portsFor(edge);
    const from = workflowPort(edge.source, sides.sourceSide), to = workflowPort(edge.target, sides.targetSide);
    const waypoints = restoreWorkflowPolyline(from, to, edge.manualPolyline);
    const segments = !edge.manualPolyline && edge.lineStyle !== "orthogonal" && restoreWorkflowLine(from, to, edge.manualCurve);
    if (workflowPolylineCanBePlaced(nodes, waypoints, sides.sourceSide, sides.targetSide) ||
        segments && clears(sampledLine(from, segments), innerBoxes)) {
      adjusted.set(edge, { ...sides, from, to, waypoints, segments });
      return edge;
    }
    const fresh = { ...edge };
    resetWorkflowLineShape(fresh);
    recovered.add(fresh);
    return fresh;
  });
  const automatic = resolved.filter(edge => (edge.autoRoute || edge.lineStyle) && !adjusted.has(edge) && !validOffset(edge.bendOffset));
  const automaticSet = new Set(automatic);
  const orthogonal = planned || (automatic.length && routeOrthogonalWorkflow(nodes, automatic,
    resolved.filter(edge => !automaticSet.has(edge)).map(edge => ({ ...edge, ...portsFor(edge) }))));
  const top = Math.min(...boxes.map(box => box.top)) - 16;
  const bottom = Math.max(...boxes.map(box => box.bottom)) + 16;
  const left = Math.min(...boxes.map(box => box.left)) - elbow;
  const right = Math.max(...boxes.map(box => box.right)) + elbow;
  const routeX6 = workflowRouter(nodes);
  let above = 0, below = 0;

  function styled(edge, points, bend, center) {
    const straight = points.length === 2;
    if (edge.lineStyle === "orthogonal" || straight) return { ...polyline(points, bend, center), waypoints: points };
    if (edge.lineStyle === "curve") {
      const rounded = roundedRoute(points, bend, center, 32);
      if (clears(rounded.points, innerBoxes)) return rounded;
    }
    const rounded = roundedRoute(points, bend, center);
    return clears(rounded.points, innerBoxes) ? rounded : polyline(points, bend, center);
  }

  function route(edge, sourceSide, targetSide) {
    const { source, target, feedback, bendOffset } = edge;
    const from = workflowPort(source, sourceSide), to = workflowPort(target, targetSide);
    const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    const obstacles = boxes.filter((_, index) => nodes[index] !== source && nodes[index] !== target);
    const horizontal = normals[sourceSide][0] !== 0;
    const direction = horizontal ? normals[sourceSide][0] : normals[sourceSide][1];
    const facing = opposite[sourceSide] === targetSide &&
      direction * (horizontal ? to.x - from.x : to.y - from.y) > 0;
    const legacyPorts = sourceSide === "right" && targetSide === "left";
    const sourceLead = workflowPort(source, sourceSide, elbow), targetLead = workflowPort(target, targetSide, elbow);

    if (validOffset(bendOffset) && legacyPorts && !edge.lineStyle) {
      const bend = { x: mid.x + bendOffset.x, y: mid.y + bendOffset.y };
      if (feedback || !facing) return returnCurve(from, to, bend, mid, source, target);
      return bezier(from, [horizontalCurve(from, bend), horizontalCurve(bend, to)], bend, mid);
    }
    const cross = horizontal ? "y" : "x";
    if (!feedback && facing && Math.abs(from[cross] - to[cross]) <= 2.5 &&
        workflowPolylineCanBePlaced(nodes, [from, to], sourceSide, targetSide)) return styled(edge, [from, to], mid, mid);
    if (!feedback && facing && !edge.lineStyle) {
      const curve = horizontal
        ? [{ x: mid.x, y: from.y }, { x: mid.x, y: to.y }, to]
        : [{ x: from.x, y: mid.y }, { x: to.x, y: mid.y }, to];
      const direct = bezier(from, [curve], mid, mid, 13);
      if (clears(direct.points, obstacles)) return direct;
    }

    let waypoints = [];
    if (feedback) {
      const lane = from.y < to.y ? top - above++ * 26 : bottom + below++ * 26;
      waypoints = [{ x: sourceLead.x, y: lane }, { x: targetLead.x, y: lane }];
      const outside = [from, sourceLead, ...waypoints, targetLead, to];
      if (clears(outside, nodes.map(node => rectangle(node, -0.01)))) {
        const bend = { x: mid.x, y: lane };
        return edge.lineStyle ? styled(edge, outside, bend, mid) : polyline(outside, bend, mid);
      }
    }

    const routed = routeX6(source, target, from, to, sourceSide, targetSide, waypoints);
    if (routed) {
      const points = routed.filter((point, index) => !index || Math.hypot(point.x - routed[index - 1].x, point.y - routed[index - 1].y) > 0.001);
      if (points.length > 2) {
        const index = points.slice(1).reduce((longest, point, i) =>
          Math.hypot(point.x - points[i].x, point.y - points[i].y) > Math.hypot(
            points[longest + 1].x - points[longest].x, points[longest + 1].y - points[longest].y) ? i : longest, 0);
        const a = points[index], b = points[index + 1];
        return styled(edge, points, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, mid);
      }
      if (points.length === 2) return styled(edge, points, mid, mid);
    }

    const sideLanes = [top, bottom].map(y => [{ x: sourceLead.x, y }, { x: targetLead.x, y }]);
    const verticalLanes = [left, right].map(x => [{ x, y: sourceLead.y }, { x, y: targetLead.y }]);
    const backups = [...sideLanes, ...verticalLanes].map(lane => [from, sourceLead, ...lane, targetLead, to]);
    const backup = backups.find(points => clears(points, innerBoxes)) ?? [from, sourceLead, targetLead, to];
    return edge.lineStyle ? styled(edge, backup, mid, mid) : polyline(backup, mid, mid);
  }

  const routes = resolved.map(edge => {
    const manual = adjusted.get(edge);
    if (manual) {
      const { from, to, waypoints, segments, sourceSide, targetSide } = manual;
      const center = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
      const base = waypoints ? null : route(edge, sourceSide, targetSide);
      const display = waypoints ? styled(edge, waypoints, center, center) :
        bezier(from, segments, base.bend, base.center, base.bend.y - base.labelAnchor.y);
      return { ...display, sourceSide, targetSide };
    }
    const path = orthogonal?.routes?.get(edge);
    if (path) {
      const points = path.points, first = points[0], last = points.at(-1);
      const center = { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
      const { sourceSide, targetSide } = path;
      const cross = normals[sourceSide][0] ? "y" : "x";
      const length = path.segments.reduce((total, leg) => total + leg.hi - leg.lo, 0);
      if (targetSide === opposite[sourceSide] && Math.abs(first[cross] - last[cross]) <= 2.5 &&
          length <= Math.hypot(last.x - first.x, last.y - first.y) + 5 &&
          workflowPolylineCanBePlaced(nodes, [first, last], sourceSide, targetSide)) {
        return { ...styled(edge, [first, last], center, center), legs: path.segments, sourceSide, targetSide, recovered: recovered.has(edge) };
      }
      let longest = 0;
      for (let i = 1; i < path.segments.length; i++)
        if (path.segments[i].hi - path.segments[i].lo > path.segments[longest].hi - path.segments[longest].lo) longest = i;
      const a = points[longest], b = points[longest + 1];
      const bend = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      return { ...styled(edge, points, bend, center), legs: path.segments, sourceSide, targetSide, recovered: recovered.has(edge) };
    }
    const sides = portsFor(edge);
    return { ...route(edge, sides.sourceSide, sides.targetSide), ...sides, recovered: recovered.has(edge) };
  });
  placeLabels(routes, edges, automatic.length ? nodes.map(node => rectangle(node, 2)) : boxes);
  return routes;
}

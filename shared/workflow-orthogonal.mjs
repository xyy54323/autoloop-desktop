import { workflowRouter } from "./workflow-x6-routing.mjs";

export const directions = { top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0] };

export function workflowPort(node, side, offset = 0) {
  const [dx, dy] = directions[side];
  return { x: node.x + node.width / 2 + dx * (node.width / 2 + offset),
    y: node.y + node.height / 2 + dy * (node.height / 2 + offset) };
}

function simplify(points) {
  const result = [];
  for (const p of points) {
    const b = result.at(-1), a = result.at(-2);
    if (b && b.x === p.x && b.y === p.y) continue;
    if (a && ((a.x === b.x && b.x === p.x) || (a.y === b.y && b.y === p.y))) {
      // Backtracking would run through a port or draw the same segment twice.
      if ((p.x - b.x) * (b.x - a.x) + (p.y - b.y) * (b.y - a.y) < 0) return null;
      result.pop();
    }
    result.push(p);
  }
  return result;
}

function segment(a, b) {
  const horizontal = a.y === b.y;
  return { horizontal, axis: horizontal ? a.y : a.x,
    lo: horizontal ? Math.min(a.x, b.x) : Math.min(a.y, b.y),
    hi: horizontal ? Math.max(a.x, b.x) : Math.max(a.y, b.y) };
}

function hitsNode(s, node) {
  const lo = s.horizontal ? node.x : node.y;
  const cross = s.horizontal ? node.y : node.x;
  return s.lo < lo + (s.horizontal ? node.width : node.height) - 0.001 && s.hi > lo + 0.001 &&
    s.axis >= cross && s.axis <= cross + (s.horizontal ? node.height : node.width);
}

function intersects(a, b) {
  if (a.horizontal === b.horizontal)
    return a.axis === b.axis && Math.min(a.hi, b.hi) > Math.max(a.lo, b.lo);
  return a.axis >= b.lo && a.axis <= b.hi && b.axis >= a.lo && b.axis <= a.hi;
}

const portKey = (node, side) => node.id + "/" + side;
const rank = (a, b) => a.crossings - b.crossings || a.shared - b.shared || a.cost - b.cost;

export function routeOrthogonalWorkflow(nodes, edges, fixed = []) {
  const primary = planConnections(nodes, edges, fixed, true);
  if (!primary.crossings && !primary.shared && primary.routes.size === edges.length) return primary;
  const byDistance = planConnections(nodes, edges, fixed, false);
  if (primary.routes.size !== byDistance.routes.size)
    return primary.routes.size > byDistance.routes.size ? primary : byDistance;
  return rank(primary, byDistance) <= 0 ? primary : byDistance;
}

function planConnections(nodes, edges, fixed, straightFirst) {
  const routes = new Map(), occupied = new Map(), drawn = [];
  const totals = { crossings: 0, shared: 0, cost: 0 };
  const distance = ({ source, target }) => Math.abs(source.x - target.x) + Math.abs(source.y - target.y);
  const reserved = new Map();
  const use = (map, key) => map.set(key, (map.get(key) || 0) + 1);
  for (const edge of fixed) {
    use(occupied, portKey(edge.source, edge.sourceSide));
    use(occupied, portKey(edge.target, edge.targetSide));
  }
  for (const edge of edges) {
    if (Object.hasOwn(directions, edge.sourceSide)) use(reserved, portKey(edge.source, edge.sourceSide));
    if (Object.hasOwn(directions, edge.targetSide)) use(reserved, portKey(edge.target, edge.targetSide));
  }
  const straight = new Set();
  for (const edge of edges) {
    const { source, target } = edge;
    const dx = target.x + target.width / 2 - source.x - source.width / 2;
    const dy = target.y + target.height / 2 - source.y - source.height / 2;
    if (source === target || dx && dy) continue;
    const [exit, entry] = dx ? (dx > 0 ? ["right", "left"] : ["left", "right"])
      : (dy > 0 ? ["bottom", "top"] : ["top", "bottom"]);
    if ((edge.sourceSide && edge.sourceSide !== exit) || (edge.targetSide && edge.targetSide !== entry)) continue;
    const direct = segment(workflowPort(source, exit), workflowPort(target, entry));
    if (!nodes.some(n => hitsNode(direct, n))) straight.add(edge);
  }
  let detour;
  const priority = edge => Number(straightFirst && straight.has(edge));
  for (const edge of [...edges].sort((a, b) => priority(b) - priority(a) || distance(a) - distance(b))) {
    const { source, target } = edge;
    const sides = side => Object.hasOwn(directions, side) ? [side] : Object.keys(directions);
    const pairs = [];
    let best;
    for (const sourceSide of sides(edge.sourceSide)) for (const targetSide of sides(edge.targetSide)) {
      if (source === target && sourceSide === targetSide && !(edge.sourceSide && edge.targetSide)) continue;
      const from = workflowPort(source, sourceSide), to = workflowPort(target, targetSide);
      const a = workflowPort(source, sourceSide, 14), b = workflowPort(target, targetSide, 14);
      const sourceKey = portKey(source, sourceSide), targetKey = portKey(target, targetSide);
      const reuse = (key, pinned) => (occupied.get(key) || 0) + (pinned ? 0 : (reserved.get(key) || 0));
      const shared = reuse(sourceKey, edge.sourceSide) + reuse(targetKey, edge.targetSide);
      const consider = raw => {
        const points = simplify(raw);
        if (!points || points.length < 2) return;
        if (points.some((p, i) => i && p.x !== points[i - 1].x && p.y !== points[i - 1].y)) return;
        const facesOut = (port, next, side) =>
          (next.x - port.x) * directions[side][0] + (next.y - port.y) * directions[side][1] > 0;
        if (!facesOut(from, points[1], sourceSide) || !facesOut(to, points.at(-2), targetSide)) return;
        const segments = points.slice(1).map((p, i) => segment(points[i], p));
        const cost = segments.reduce((n, s) => n + s.hi - s.lo, 0) + (segments.length - 1) * 28;
        if (best?.crossings === 0 && (shared > best.shared || shared === best.shared && cost >= best.cost)) return;
        if (segments.some(s => nodes.some(node => hitsNode(s, node)))) return;
        let crossings = 0;
        for (const s of segments) for (const prior of drawn) if (intersects(s, prior)) crossings++;
        const candidate = { points, segments, sourceSide, targetSide, crossings, shared, cost };
        if (!best || rank(candidate, best) < 0) best = candidate;
      };
      pairs.push({ sourceSide, targetSide, from, to, consider, shared });
      const test = via => consider([from, a, ...via, b, to]);
      if (a.x === b.x || a.y === b.y) test([]);
      test([{ x: a.x, y: b.y }]);
      test([{ x: b.x, y: a.y }]);
      for (const x of [(a.x + b.x) / 2, Math.min(source.x, target.x) - 18,
        Math.max(source.x + source.width, target.x + target.width) + 18])
        test([{ x, y: a.y }, { x, y: b.y }]);
      for (const y of [(a.y + b.y) / 2, Math.min(source.y, target.y) - 18,
        Math.max(source.y + source.height, target.y + target.height) + 18])
        test([{ x: a.x, y }, { x: b.x, y }]);
    }
    if (!best) {
      detour ??= workflowRouter(nodes);
      for (const { sourceSide, targetSide, from, to, consider, shared } of pairs) {
        if (best?.crossings === 0 && shared >= best.shared) continue;
        const points = detour(source, target, from, to, sourceSide, targetSide);
        if (points) consider(points);
      }
    }
    if (!best) continue; // Overlapping draft nodes can have no clear orthogonal route.
    routes.set(edge, best);
    use(occupied, portKey(source, best.sourceSide));
    use(occupied, portKey(target, best.targetSide));
    drawn.push(...best.segments);
    for (const key of Object.keys(totals)) totals[key] += best[key];
  }
  return { routes, ...totals };
}

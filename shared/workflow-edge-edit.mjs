function between(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

export function straightSegment(from, to) {
  return [between(from, to, 1 / 3), between(from, to, 2 / 3), to];
}

export function splitSegment(from, [first, second, to], t) {
  const a = between(from, first, t);
  const b = between(first, second, t);
  const c = between(second, to, t);
  const before = between(a, b, t);
  const after = between(b, c, t);
  const hit = between(before, after, t);
  return [[a, before, hit], [after, c, to]];
}

export function lineHit(route, point) {
  if (!route?.segments?.length) return null;
  let closest;
  let from = route.points[0];
  for (const [index, segment] of route.segments.entries()) {
    let previous = from;
    let hit;
    for (let sample = 1; sample <= 12; sample++) {
      const next = splitSegment(from, segment, sample / 12)[0][2];
      const dx = next.x - previous.x, dy = next.y - previous.y;
      const squared = dx * dx + dy * dy;
      if (squared) {
        const fraction = Math.min(1, Math.max(0, ((point.x - previous.x) * dx + (point.y - previous.y) * dy) / squared));
        const distance = Math.hypot(point.x - previous.x - dx * fraction, point.y - previous.y - dy * fraction);
        if (!hit || distance < hit.distance) hit = { t: (sample - 1 + fraction) / 12, distance };
      }
      previous = next;
    }
    if (hit && (!closest || hit.distance < closest.distance)) closest = { ...hit, index };
    from = segment[2];
  }
  return closest;
}

function segmentLength(from, segment) {
  let length = 0, previous = from;
  for (let sample = 1; sample <= 12; sample++) {
    const next = splitSegment(from, segment, sample / 12)[0][2];
    length += Math.hypot(next.x - previous.x, next.y - previous.y);
    previous = next;
  }
  return length;
}

export function workflowEndpointHit(route, hit, zoom) {
  let start = route.points[0], length = 0, distanceFromSource = 0;
  for (const [index, segment] of route.segments.entries()) {
    if (index === hit.index)
      distanceFromSource = length + segmentLength(start, splitSegment(start, segment, hit.t)[0]);
    length += segmentLength(start, segment);
    start = segment[2];
  }
  if (!length) return null;
  const zone = Math.min(18 / zoom, length * .3);
  if (distanceFromSource <= zone) return "source";
  if (length - distanceFromSource <= zone) return "target";
  return null;
}

export function beginLineAdjustment(route, { index, t }) {
  const from = route.points[0];
  const segments = [...route.segments];
  let knot;
  if (t <= .001 && index > 0) knot = index;
  else if (t >= .999 && index + 1 < segments.length) knot = index + 1;
  else {
    const segmentStart = segments[index - 1]?.[2] ?? from;
    segments.splice(index, 1, ...splitSegment(segmentStart, segments[index], Math.min(.999, Math.max(.001, t))));
    knot = index + 1;
  }
  let previous = from;
  const distances = [0];
  for (const segment of segments) {
    distances.push(distances.at(-1) + Math.max(1e-8, segmentLength(previous, segment)));
    previous = segment[2];
  }
  return { from, to: route.points.at(-1), segments, distances, knot };
}

// A smooth cubic weight pulls the grabbed point and tapers to zero at both ports.
function weight(position, peak, end) {
  const span = position <= peak ? peak : end - peak;
  const fraction = position <= peak ? position / span : (end - position) / span;
  const sign = position <= peak ? 1 : -1;
  return { value: fraction * fraction * (3 - 2 * fraction), slope: sign * 6 * fraction * (1 - fraction) / span };
}

function direction(from, to) {
  const x = to.x - from.x, y = to.y - from.y;
  const length = Math.hypot(x, y);
  return length > 1e-7 ? { x: x / length, y: y / length, length } : null;
}

function smoothTurns(from, segments) {
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index], next = segments[index + 1];
    const start = segments[index - 1]?.[2] ?? from, corner = segment[2], end = next[2];
    const incoming = direction(segment[1], corner) ?? direction(start, corner);
    const outgoing = direction(corner, next[0]) ?? direction(corner, end);
    if (!incoming || !outgoing || Math.hypot(incoming.x - outgoing.x, incoming.y - outgoing.y) < 1e-5) continue;

    const tangent = direction({ x: 0, y: 0 }, { x: incoming.x + outgoing.x, y: incoming.y + outgoing.y })
      ?? direction(start, end) ?? { x: -incoming.y, y: incoming.x };
    const length = Math.min(direction(start, corner)?.length ?? incoming.length,
      direction(corner, end)?.length ?? outgoing.length) / 3;
    segment[1] = { x: corner.x - tangent.x * length, y: corner.y - tangent.y * length };
    next[0] = { x: corner.x + tangent.x * length, y: corner.y + tangent.y * length };
  }
}

export function moveWorkflowLine({ from, to, segments, distances, knot }, pointer) {
  const grabbed = segments[knot - 1][2];
  const dx = pointer.x - grabbed.x, dy = pointer.y - grabbed.y;
  const move = (point, amount) => ({ x: point.x + dx * amount, y: point.y + dy * amount });
  const weights = distances.map(position => weight(position, distances[knot], distances.at(-1)));
  const curve = segments.map(([first, second, end], index) => {
    const span = (distances[index + 1] - distances[index]) / 3;
    const a = weights[index], b = weights[index + 1];
    return [move(first, a.value + a.slope * span), move(second, b.value - b.slope * span), move(end, b.value)];
  });
  smoothTurns(from, curve);
  return { segments: curve.map((segment, index) => segment.flatMap((point, control) => {
    const reference = between(from, to, (index + (control + 1) / 3) / curve.length);
    return [point.x - reference.x, point.y - reference.y];
  })) };
}

export function restoreWorkflowLine(from, to, curve) {
  const offsets = Array.isArray(curve) ? curve : curve?.segments;
  if (!Array.isArray(offsets) || !offsets.length ||
      offsets.some(item => !Array.isArray(item) || item.length !== 6 || !item.every(Number.isFinite))) return null;
  return offsets.map((offset, index) => [0, 1, 2].map(control => {
    if (index === offsets.length - 1 && control === 2) return to;
    const reference = between(from, to, (index + (control + 1) / 3) / offsets.length);
    return { x: reference.x + offset[control * 2], y: reference.y + offset[control * 2 + 1] };
  }));
}

const crossAxis = axis => axis === "x" ? "y" : "x";
const along = (from, to) => Math.abs(to.x - from.x) >= Math.abs(to.y - from.y) ? "x" : "y";

export function moveWorkflowSegment(points, index, start, pointer) {
  const from = points[index], to = points[index + 1];
  const axis = along(from, to), cross = crossAxis(axis);
  const normal = from[cross] + pointer[cross] - start[cross];
  const sign = Math.sign(to[axis] - from[axis]);
  const lead = sign * Math.min(24, Math.abs(to[axis] - from[axis]) / 3);
  const first = index === 0, last = index === points.length - 2;
  const entry = { ...from, [axis]: from[axis] + (first ? lead : 0) };
  const exit = { ...to, [axis]: to[axis] - (last ? lead : 0) };
  const result = [
    ...points.slice(0, index),
    ...(first ? [from, entry] : []),
    { ...entry, [cross]: normal }, { ...exit, [cross]: normal },
    ...(last ? [exit, to] : []),
    ...points.slice(index + 2),
  ];
  const simplified = [];
  for (const point of result) {
    const before = simplified.at(-1);
    if (before?.x === point.x && before.y === point.y) continue;
    const prior = simplified.at(-2);
    if (prior && along(prior, before) === along(before, point)) simplified.pop();
    simplified.push(point);
  }
  const count = simplified.length - 1;
  const axes = simplified.slice(0, -1).map((p, i) => along(p, simplified[i + 1]));
  const offsets = axes.map((axis, i) => {
    const key = crossAxis(axis);
    return i === 0 || i === count - 1 ? 0 :
      simplified[i][key] - between(simplified[0], simplified.at(-1), i / (count - 1))[key];
  });
  return { axes, offsets };
}

export function restoreWorkflowPolyline(from, to, shape) {
  const { axes, offsets } = shape ?? {};
  if (!Array.isArray(axes) || !axes.length || !Array.isArray(offsets) || axes.length !== offsets.length ||
      offsets[0] !== 0 || offsets.at(-1) !== 0 || !offsets.every(Number.isFinite) ||
      axes.some((axis, i) => !["x", "y"].includes(axis) || (i && axis === axes[i - 1]))) return null;
  if (axes.length === 1) return along(from, to) === axes[0] && from[crossAxis(axes[0])] === to[crossAxis(axes[0])] ? [from, to] : null;
  const fixed = axes.map((axis, i) => between(from, to, i / (axes.length - 1))[crossAxis(axis)] + offsets[i]);
  return [from, ...axes.slice(0, -1).map((axis, i) => ({
    [crossAxis(axis)]: fixed[i],
    [axis]: fixed[i + 1],
  })), to];
}

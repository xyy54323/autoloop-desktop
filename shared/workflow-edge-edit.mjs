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

export function sectionEndsFor(segments) {
  const ends = [];
  for (let index = 0; index < segments.length - 1; index++) {
    const [, arriving, corner] = segments[index], [departing] = segments[index + 1];
    const ax = corner.x - arriving.x, ay = corner.y - arriving.y;
    const bx = departing.x - corner.x, by = departing.y - corner.y;
    const lengths = Math.hypot(ax, ay) * Math.hypot(bx, by);
    if (lengths > 1e-8 && (ax * bx + ay * by) / lengths < .999) ends.push(index + 1);
  }
  return [...ends, segments.length];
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

export function lineSection(route, index) {
  const section = route.sectionEnds.findIndex(end => index < end);
  return { start: route.sectionEnds[section - 1] ?? 0, end: route.sectionEnds[section] };
}

const samePoint = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) < 1e-5;
const sectionStart = (route, start) => route.segments[start - 1]?.[2] ?? route.points[0];

function straightSection(route, { start, end }) {
  const from = sectionStart(route, start), to = route.segments[end - 1][2];
  const dx = to.x - from.x, dy = to.y - from.y, length = Math.hypot(dx, dy);
  if (length < 1e-5) return null;
  const along = point => ((point.x - from.x) * dx + (point.y - from.y) * dy) / length;
  let previous = 0;
  for (const point of route.segments.slice(start, end).flat()) {
    const offset = along(point);
    const cross = ((point.x - from.x) * dy - (point.y - from.y) * dx) / length;
    if (Math.abs(cross) > 1e-5 || offset < previous - 1e-5) return null;
    previous = offset;
  }
  return { from, to, length, unitX: dx / length, unitY: dy / length };
}

function addBoundary(route, point) {
  const hit = lineHit(route, point);
  if (!hit || hit.distance > 1e-5) return;
  const { index } = hit;
  const from = sectionStart(route, index), segment = route.segments[index], to = segment[2];
  let boundary = index + 1;
  if (samePoint(point, from)) boundary = index;
  else if (!samePoint(point, to)) {
    if (!straightSection(route, { start: index, end: index + 1 })) return;
    const along = p => (p.x - from.x) * (to.x - from.x) + (p.y - from.y) * (to.y - from.y);
    const target = along(point);
    let low = 0, high = 1;
    for (let sample = 0; sample < 40; sample++) {
      const mid = (high + low) / 2;
      if (along(splitSegment(from, segment, mid)[0][2]) < target) low = mid;
      else high = mid;
    }
    route.segments.splice(index, 1, ...splitSegment(from, segment, (high + low) / 2));
    route.sectionEnds = route.sectionEnds.map(end => end > index ? end + 1 : end);
  }
  if (boundary && !route.sectionEnds.includes(boundary))
    route.sectionEnds = [...route.sectionEnds, boundary].toSorted((a, b) => a - b);
}

export function markSharedPortBoundaries(routes, edges) {
  for (const port of ["source", "target"]) {
    const byPort = new Map();
    edges.forEach((edge, index) => {
      const id = edge[port].id;
      if (id === undefined) return;
      const route = routes[index];
      const key = port === "source" ? 0 : route.segments.length - 1;
      const span = straightSection(route, lineSection(route, key));
      if (!span) return;
      if (!byPort.has(id)) byPort.set(id, []);
      byPort.get(id).push({ route, ...span, point: port === "source" ? span.to : span.from });
    });
    for (const spans of byPort.values()) {
      for (const span of spans) {
        for (const other of spans) {
          if (other.length < span.length - 1e-5 && Math.abs(span.unitX - other.unitX) < 1e-5 &&
              Math.abs(span.unitY - other.unitY) < 1e-5) addBoundary(span.route, other.point);
        }
      }
    }
  }
}

export function sameLineSection(a, aSection, b, bSection) {
  if (!samePoint(sectionStart(a, aSection.start), sectionStart(b, bSection.start)) ||
      !samePoint(a.segments[aSection.end - 1][2], b.segments[bSection.end - 1][2])) return false;
  if (straightSection(a, aSection) && straightSection(b, bSection)) return true;
  const first = a.segments.slice(aSection.start, aSection.end);
  const second = b.segments.slice(bSection.start, bSection.end);
  return first.length === second.length &&
    first.every((segment, index) => segment.every((point, control) => samePoint(point, second[index][control])));
}

export function beginLineAdjustment(route, { index, t }) {
  const { start, end } = lineSection(route, index);
  const from = route.points[0];
  const section = route.segments.slice(start, end);
  const relative = index - start;
  let knot;
  if (t <= .001 && index > start) knot = relative;
  else if (t >= .999 && index + 1 < end) knot = relative + 1;
  else {
    const segmentStart = route.segments[index - 1]?.[2] ?? from;
    section.splice(relative, 1, ...splitSegment(segmentStart, section[relative], Math.min(.999, Math.max(.001, t))));
    knot = relative + 1;
  }
  let previous = route.segments[start - 1]?.[2] ?? from;
  const distances = [0];
  for (const segment of section) {
    distances.push(distances.at(-1) + Math.max(1e-8, segmentLength(previous, segment)));
    previous = segment[2];
  }
  return { route, start, end, section, distances, knot };
}

// A smooth cubic weight pulls the grabbed point and tapers to zero at both section ends.
function weight(position, peak, end) {
  const span = position <= peak ? peak : end - peak;
  const fraction = position <= peak ? position / span : (end - position) / span;
  const sign = position <= peak ? 1 : -1;
  return { value: fraction * fraction * (3 - 2 * fraction), slope: sign * 6 * fraction * (1 - fraction) / span };
}

export function movedLineSection({ section, distances, knot }, pointer) {
  const grabbed = section[knot - 1][2];
  const dx = pointer.x - grabbed.x, dy = pointer.y - grabbed.y;
  const move = (point, amount) => ({ x: point.x + dx * amount, y: point.y + dy * amount });
  const weights = distances.map(position => weight(position, distances[knot], distances.at(-1)));
  return section.map(([first, second, to], index) => {
    const span = (distances[index + 1] - distances[index]) / 3;
    const a = weights[index], b = weights[index + 1];
    return [move(first, a.value + a.slope * span), move(second, b.value - b.slope * span), move(to, b.value)];
  });
}

export function saveWorkflowLine(route, { start, end }, replacement) {
  const from = route.points[0], to = route.points.at(-1);
  const segments = [...route.segments.slice(0, start), ...replacement, ...route.segments.slice(end)];
  const offsets = segments.map((segment, index) => segment.flatMap((point, control) => {
    const reference = between(from, to, (index + (control + 1) / 3) / segments.length);
    return [point.x - reference.x, point.y - reference.y];
  }));
  const added = replacement.length - (end - start);
  return { segments: offsets, sectionEnds: route.sectionEnds.map(boundary => boundary >= end ? boundary + added : boundary) };
}

export function restoreWorkflowLine(from, to, curve) {
  const offsets = Array.isArray(curve) ? curve : curve?.segments;
  if (!Array.isArray(offsets) || !offsets.length ||
      offsets.some(item => !Array.isArray(item) || item.length !== 6 || !item.every(Number.isFinite))) return null;
  const segments = offsets.map((offset, index) => [0, 1, 2].map(control => {
    if (index === offsets.length - 1 && control === 2) return to;
    const reference = between(from, to, (index + (control + 1) / 3) / offsets.length);
    return { x: reference.x + offset[control * 2], y: reference.y + offset[control * 2 + 1] };
  }));
  const ends = curve.sectionEnds;
  const validEnds = Array.isArray(ends) && ends.at(-1) === segments.length &&
    ends.every((end, index) => Number.isInteger(end) && end > (ends[index - 1] ?? 0));
  return { segments, sectionEnds: validEnds ? ends : sectionEndsFor(segments) };
}

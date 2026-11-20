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

export function sectionEndsFor(from, segments) {
  const ends = [];
  for (let index = 0; index < segments.length - 1; index++) {
    const [first, second, corner] = segments[index], next = segments[index + 1];
    const start = segments[index - 1]?.[2] ?? from;
    const arriving = [second, first, start].find(point => !samePoint(point, corner));
    const departing = next.find(point => !samePoint(point, corner));
    if (!arriving || !departing) continue;
    const ax = corner.x - arriving.x, ay = corner.y - arriving.y;
    const bx = departing.x - corner.x, by = departing.y - corner.y;
    const lengths = Math.hypot(ax, ay) * Math.hypot(bx, by);
    const cosine = Math.min(1, (ax * bx + ay * by) / lengths);
    const extent = Math.min(24, Math.max(...[start, first, second].map(point => Math.hypot(point.x - corner.x, point.y - corner.y))),
      Math.max(...next.map(point => Math.hypot(point.x - corner.x, point.y - corner.y))));
    if (extent * Math.sqrt(2 * (1 - cosine)) > 3) ends.push(index + 1);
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

function straightSpan(from, segment) {
  const to = segment[2];
  const dx = to.x - from.x, dy = to.y - from.y, length = Math.hypot(dx, dy);
  if (length < 1e-5) return null;
  const along = point => ((point.x - from.x) * dx + (point.y - from.y) * dy) / length;
  let previous = 0;
  for (const point of segment) {
    const offset = along(point);
    const cross = ((point.x - from.x) * dy - (point.y - from.y) * dx) / length;
    if (Math.abs(cross) > 1e-5 || offset < previous - 1e-5) return null;
    previous = offset;
  }
  return { length, along, unitX: dx / length, unitY: dy / length };
}

const sameSegment = (a, b) => a.every((point, index) => samePoint(point, b[index]));

function straightCut(from, segment, span, length) {
  if (Math.abs(span.length - length) < 1e-5) return 1;
  let low = 0, high = 1;
  for (let sample = 0; sample < 36; sample++) {
    const mid = (high + low) / 2;
    if (span.along(splitSegment(from, segment, mid)[0][2]) < length) low = mid;
    else high = mid;
  }
  return (high + low) / 2;
}

function curveCut(from, prefix, full) {
  // For a subdivided cubic, the first nonzero control vector scales by t, t² or t³.
  const control = full.findIndex(point => !samePoint(point, from));
  if (control < 0) return null;
  const dx = full[control].x - from.x, dy = full[control].y - from.y;
  const scale = ((prefix[control].x - from.x) * dx + (prefix[control].y - from.y) * dy) / (dx * dx + dy * dy);
  if (!(scale > 0 && scale < 1)) return null;
  const t = scale ** (1 / (control + 1));
  return sameSegment(prefix, splitSegment(from, full, t)[0]) ? t : null;
}

function matchingSpan(from, first, second) {
  if (sameSegment(first, second)) return [1, 1];
  const a = straightSpan(from, first), b = straightSpan(from, second);
  if (a && b && Math.abs(a.unitX - b.unitX) < 1e-5 && Math.abs(a.unitY - b.unitY) < 1e-5) {
    const length = Math.min(a.length, b.length);
    return [straightCut(from, first, a, length), straightCut(from, second, b, length)];
  }
  const secondCut = curveCut(from, first, second);
  if (secondCut !== null) return [1, secondCut];
  const firstCut = curveCut(from, second, first);
  return firstCut === null ? null : [firstCut, 1];
}

function commonPrefix(from, first, second) {
  const a = { index: 0, consumed: 0, segment: first[0], segments: first };
  const b = { index: 0, consumed: 0, segment: second[0], segments: second };
  let common;
  function advance(part, fraction) {
    const location = { index: part.index, t: part.consumed + (1 - part.consumed) * fraction };
    if (fraction === 1) {
      part.index++;
      part.segment = part.segments[part.index];
      part.consumed = 0;
    } else {
      part.segment = splitSegment(from, part.segment, fraction)[1];
      part.consumed = location.t;
    }
    return location;
  }
  while (a.segment && b.segment) {
    const fractions = matchingSpan(from, a.segment, b.segment);
    if (!fractions) break;
    const [firstFraction, secondFraction] = fractions;
    const to = firstFraction === 1 ? a.segment[2] : b.segment[2];
    common = [advance(a, firstFraction), advance(b, secondFraction)];
    from = to;
  }
  return common;
}

function reverseSegments(route) {
  return route.segments.toReversed().map(([first, second], index) =>
    [second, first, sectionStart(route, route.segments.length - index - 1)]);
}

function addBoundaries(route, cuts) {
  const bySegment = Map.groupBy(cuts, cut => cut.index);
  const originalEnds = new Set(route.sectionEnds);
  const segments = [], ends = new Set();
  let from = route.points[0];
  route.segments.forEach((segment, index) => {
    let t = 0, rest = segment, start = from;
    let boundaryAtEnd = originalEnds.has(index + 1);
    const positions = bySegment.get(index)?.map(cut => cut.t).sort((a, b) => a - b) ?? [];
    for (const position of positions) {
      if (position <= 1e-7) { if (segments.length) ends.add(segments.length); continue; }
      if (position >= 1 - 1e-7) { boundaryAtEnd = true; continue; }
      if (position - t <= 1e-7) continue;
      const [before, after] = splitSegment(start, rest, (position - t) / (1 - t));
      segments.push(before);
      ends.add(segments.length);
      start = before[2]; rest = after; t = position;
    }
    segments.push(rest);
    if (boundaryAtEnd) ends.add(segments.length);
    from = segment[2];
  });
  route.segments = segments;
  route.sectionEnds = [...ends];
}

export function markSharedPortBoundaries(routes, edges) {
  const cuts = routes.map(() => []);
  for (const port of ["source", "target"]) {
    const indices = edges.map((_, index) => index).filter(index => edges[index][port].id !== undefined);
    for (const group of Map.groupBy(indices, index => edges[index][port].id).values()) {
      if (group.length < 2) continue;
      const input = port === "target";
      const paths = group.map(index => input ? reverseSegments(routes[index]) : routes[index].segments);
      const origin = input ? routes[group[0]].points.at(-1) : routes[group[0]].points[0];
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const pair = commonPrefix(origin, paths[i], paths[j]);
          pair?.forEach(({ index, t }, side) => {
            const routeIndex = group[side === 0 ? i : j];
            cuts[routeIndex].push(input ? { index: routes[routeIndex].segments.length - 1 - index, t: 1 - t } : { index, t });
          });
        }
      }
    }
  }
  routes.forEach((route, index) => { if (cuts[index].length) addBoundaries(route, cuts[index]); });
}

export function sameLineSection(a, aSection, b, bSection) {
  const from = sectionStart(a, aSection.start);
  if (!samePoint(from, sectionStart(b, bSection.start)) ||
      !samePoint(a.segments[aSection.end - 1][2], b.segments[bSection.end - 1][2])) return false;
  const first = a.segments.slice(aSection.start, aSection.end);
  const second = b.segments.slice(bSection.start, bSection.end);
  const common = commonPrefix(from, first, second);
  return Boolean(common && common[0].index === first.length - 1 && common[0].t === 1 &&
    common[1].index === second.length - 1 && common[1].t === 1);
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
  return { segments: offsets };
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

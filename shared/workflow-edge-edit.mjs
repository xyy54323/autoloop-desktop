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
    let length = 0;
    let hit;
    for (let sample = 1; sample <= 12; sample++) {
      const next = splitSegment(from, segment, sample / 12)[0][2];
      const dx = next.x - previous.x, dy = next.y - previous.y;
      const squared = dx * dx + dy * dy;
      if (squared) {
        const fraction = Math.min(1, Math.max(0, ((point.x - previous.x) * dx + (point.y - previous.y) * dy) / squared));
        const distance = Math.hypot(point.x - previous.x - dx * fraction, point.y - previous.y - dy * fraction);
        if (!hit || distance < hit.distance) hit = { t: (sample - 1 + fraction) / 12, distance };
        length += Math.sqrt(squared);
      }
      previous = next;
    }
    if (hit && (!closest || hit.distance < closest.distance)) closest = { ...hit, index, from, length };
    from = segment[2];
  }
  return closest;
}

export function beginLineAdjustment(route, { index, t, from, length }) {
  const fraction = Math.min(.999, Math.max(.001, t));
  const radius = Math.min(.55, 65 / length);
  const left = Math.max(0, fraction - radius);
  const right = Math.min(1, fraction + radius);
  const before = route.segments.slice(0, index), after = route.segments.slice(index + 1);
  let portion = route.segments[index];
  if (left > 0) {
    const [remainingBefore, local] = splitSegment(from, portion, left);
    before.push(remainingBefore);
    from = remainingBefore[2]; portion = local;
  }
  if (right < 1) {
    const [local, remainingAfter] = splitSegment(from, portion, (right - left) / (1 - left));
    after.unshift(remainingAfter);
    portion = local;
  }
  const [approach, leave] = splitSegment(from, portion, (fraction - left) / (right - left));
  return { from: route.points[0], to: route.points.at(-1), before, after, approach, leave };
}

export function adjustWorkflowLine({ from, to, before, after, approach, leave }, pointer) {
  const dx = pointer.x - approach[2].x, dy = pointer.y - approach[2].y;
  const shifted = point => ({ x: point.x + dx, y: point.y + dy });
  const segments = [...before, [approach[0], shifted(approach[1]), pointer],
    [shifted(leave[0]), leave[1], leave[2]], ...after];
  return segments.map((segment, index) => segment.flatMap((point, control) => {
    const reference = between(from, to, (index + (control + 1) / 3) / segments.length);
    return [point.x - reference.x, point.y - reference.y];
  }));
}

export function restoreWorkflowLine(from, to, curve) {
  if (!Array.isArray(curve) || !curve.length ||
      curve.some(item => !Array.isArray(item) || item.length !== 6 || !item.every(Number.isFinite))) return null;
  return curve.map((offsets, index) => [0, 1, 2].map(control => {
    if (index === curve.length - 1 && control === 2) return to;
    const reference = between(from, to, (index + (control + 1) / 3) / curve.length);
    return { x: reference.x + offsets[control * 2], y: reference.y + offsets[control * 2 + 1] };
  }));
}

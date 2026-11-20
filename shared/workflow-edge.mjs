const clearance = 12;
const elbow = 24;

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

function polyline(points, label) {
  const d = points.map(({ x, y }, index) => `${index ? "L" : "M"}${x},${y}`).join(" ");
  return { d, labelX: label.x, labelY: label.y - 10,
    left: Math.min(...points.map(point => point.x)),
    right: Math.max(...points.map(point => point.x)),
    top: Math.min(label.y - 18, ...points.map(point => point.y)),
    bottom: Math.max(...points.map(point => point.y)) };
}

export function routeWorkflowEdges(nodes, edges) {
  const boxes = nodes.map(rectangle);
  const top = Math.min(...boxes.map(box => box.top)) - 16;
  const bottom = Math.max(...boxes.map(box => box.bottom)) + 16;
  const lanes = [...new Set(boxes.flatMap(box => [box.top - 2, box.bottom + 2]))];
  let above = 0, below = 0;

  return edges.map(({ source, target, feedback }) => {
    const from = { x: source.x + source.width, y: source.y + source.height / 2 };
    const to = { x: target.x, y: target.y + target.height / 2 };
    const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    const dx = to.x - from.x;
    const obstacles = boxes.filter((_, index) => nodes[index] !== source && nodes[index] !== target);
    const clear = points => points.every((point, index) =>
      index === 0 || !obstacles.some(box => intersects(box, points[index - 1], point)));
    const outward = lane => [from, { x: from.x + elbow, y: from.y }, { x: from.x + elbow, y: lane },
      { x: to.x - elbow, y: lane }, { x: to.x - elbow, y: to.y }, to];

    if (!feedback && dx >= 0) {
      if (!obstacles.some(box => intersects(box, from, to))) {
        const d = `M${from.x},${from.y} C${mid.x},${from.y} ${mid.x},${to.y} ${to.x},${to.y}`;
        return { d, labelX: mid.x, labelY: mid.y - 13,
          left: from.x, right: to.x, top: Math.min(from.y, to.y) - 22, bottom: Math.max(from.y, to.y) };
      }
      if (dx > elbow * 2) {
        for (const x of [mid.x, from.x + elbow, to.x - elbow]) {
          const points = [from, { x, y: from.y }, { x, y: to.y }, to];
          if (clear(points)) {
            const label = x >= mid.x ? { x: (from.x + x) / 2, y: from.y } : { x: (x + to.x) / 2, y: to.y };
            return polyline(points, label);
          }
        }
        const nearest = lanes.toSorted((a, b) =>
          Math.abs(a - from.y) + Math.abs(a - to.y) - Math.abs(b - from.y) - Math.abs(b - to.y));
        for (const lane of nearest) {
          const points = outward(lane);
          if (clear(points)) return polyline(points, { x: mid.x, y: lane });
        }
      }
    }

    const goesAbove = from.y < to.y;
    const lane = goesAbove ? top - above++ * 26 : bottom + below++ * 26;
    return polyline(outward(lane), { x: mid.x, y: lane });
  });
}

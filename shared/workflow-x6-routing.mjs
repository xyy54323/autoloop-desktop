import { Point, Rectangle } from "@antv/x6-geometry";
import { manhattan } from "@antv/x6/lib/registry/router/manhattan/index.js";
import { rounded } from "@antv/x6/lib/registry/connector/rounded.js";

// X6's router reads geometry from a view; this adapter also runs in the Node renderer.
export function workflowRouter(nodes) {
  const obstacles = nodes.map(({ id, x, y, width, height }) => ({
    id,
    isVisible: () => true,
    getBBox: () => new Rectangle(x, y, width, height),
    getAncestors: () => [],
  }));
  const byId = new Map(obstacles.map(node => [node.id, node]));
  const graph = { model: { getNodes: () => obstacles, getCell: id => byId.get(id) } };

  return function route(source, target, from, to, sourceSide, targetSide, waypoints = []) {
    const cell = {
      source: { cell: source.id },
      target: { cell: target.id },
      getSourceCellId: () => source.id,
      getTargetCellId: () => target.id,
    };
    const view = {
      graph, cell,
      sourceBBox: byId.get(source.id).getBBox(),
      targetBBox: byId.get(target.id).getBBox(),
      sourceAnchor: new Point(from.x, from.y),
      targetAnchor: new Point(to.x, to.y),
    };
    const vertices = manhattan.call(view, waypoints, {
      step: 10,
      padding: 13,
      precision: 3,
      snapToGrid: false,
      startDirections: [sourceSide],
      endDirections: [targetSide],
      fallbackRouter: () => null,
    }, view);
    if (!vertices) return null;
    return [from, ...vertices.map(({ x, y }) => ({ x, y })), to];
  };
}

export function roundWorkflowCorners([start, ...tail], radius = 8) {
  const path = rounded(new Point(start.x, start.y), new Point(tail.at(-1).x, tail.at(-1).y),
    tail.slice(0, -1).map(({ x, y }) => new Point(x, y)), { radius, raw: true });
  const plain = ({ x, y }) => ({ x, y });
  return path.segments.slice(1).map(segment => segment.type === "C"
    ? [plain(segment.controlPoint1), plain(segment.controlPoint2), plain(segment.end)]
    : [plain(segment.end)]);
}
